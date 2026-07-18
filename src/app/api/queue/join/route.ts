import { NextRequest, NextResponse } from 'next/server'
import { isQueueConfigured, joinQueue, triggerWorker } from '@/lib/queue'
import { runChat, runChatTritos, getServers, ModelUnavailableError } from '../../trident-chat/route'
import { auth } from '@/auth'
import { getOrCreateUser } from '@/lib/auth-helpers'
import { createProgressEntry, addProgressEvent, markProgressComplete } from '@/lib/progress-store'

export const maxDuration = 60

/**
 * POST /api/queue/join
 *
 * Creates a ticket in the queue and returns the ticket ID + position.
 * The client then polls /api/queue/status until the ticket is "done".
 *
 * FALLBACK: If Vercel KV isn't configured, this endpoint runs the full AI
 * pipeline directly and returns the result immediately — same behavior as
 * the old /api/trident-chat endpoint. The queue is a pure enhancement.
 */
export async function POST(req: NextRequest) {
  const requestStartTime = Date.now()

  try {
    const body = await req.json()
    const { message, agent, history, thinkingLevel, model, scale, forceOpenRouterSpecialist, serverId, customKey, projectFiles, requestId } = body as {
      message: string
      agent: string | null
      history: { role: string; content: string }[]
      thinkingLevel?: number
      model?: 'normal' | 'tritos'
      scale?: string
      forceOpenRouterSpecialist?: boolean
      serverId?: string
      customKey?: string
      projectFiles?: any[]
      requestId?: string
    }

    if (!message || typeof message !== 'string') {
      return NextResponse.json({ error: 'Missing message' }, { status: 400 })
    }

    // v0.5: Track the authenticated user (creates user row on first request,
    // updates last_seen + increments total_requests on every request).
    try {
      const session = await auth()
      const user = await getOrCreateUser(session)
      if (user) {
        console.log(`[User] ${user.email} | ${model ?? 'normal'} | ${scale ?? ''} | ${message.slice(0, 80)}`)
      }
    } catch (e) {
      // Non-fatal
    }

    // ─── Fallback: no KV configured → run pipeline directly ────────────────
    if (!isQueueConfigured()) {
      return await runDirectPipeline(body, requestStartTime)
    }

    // ─── Queue path: create ticket ─────────────────────────────────────────
    // ─── Progress: create progress entry for queue path ────────────────────
    if (requestId) {
      createProgressEntry(requestId)
      addProgressEvent(requestId, { type: 'status', stage: 'connecting', message: 'Queuing request...', progress: 0 })
    }
    const queueRequest = {
      message,
      agent: agent ?? null,
      history: history || [],
      thinkingLevel: thinkingLevel ?? 0,
      model: model ?? 'normal',
      scale,
      forceOpenRouterSpecialist: forceOpenRouterSpecialist ?? false,
      serverId: serverId ?? 'auto',
      customKey,
      projectFiles: projectFiles || [],
    }

    const { ticketId, position, estWaitSec } = await joinQueue(queueRequest)

    // Trigger a worker to process the queue (if one isn't already running)
    await triggerWorker()

    return NextResponse.json({
      queued: true,
      ticketId,
      position,
      estWaitSec,
    })
  } catch (e: unknown) {
    const errMsg = e instanceof Error ? e.message : 'Unknown error'
    console.error('[Queue Join] error:', errMsg)
    return NextResponse.json({ error: errMsg }, { status: 500 })
  }
}

/**
 * Runs the full AI pipeline directly (no queue). Used as a fallback when
 * KV isn't configured, or when the queue is explicitly disabled.
 */
async function runDirectPipeline(body: any, requestStartTime: number): Promise<NextResponse> {
  const { message, agent, history, thinkingLevel, model, scale, forceOpenRouterSpecialist, serverId, customKey, projectFiles, requestId } = body

  // ─── Progress: create progress entry for direct pipeline ───────────────
  if (requestId) {
    createProgressEntry(requestId)
    addProgressEvent(requestId, { type: 'status', stage: 'connecting', message: 'Connecting to AI service...', progress: 0 })
  }

  let servers = getServers()
  if (customKey && customKey.trim()) {
    servers = [{ id: 'custom', name: 'Custom key', key: customKey.trim() }]
  } else if (servers.length === 0) {
    return NextResponse.json(
      { error: 'No Groq API keys configured on the server.' },
      { status: 500 },
    )
  } else if (serverId && serverId !== 'auto') {
    const preferred = servers.find(s => s.id === serverId)
    if (preferred) servers = [preferred, ...servers.filter(s => s.id !== serverId)]
  }

  const resolvedModel: 'normal' | 'tritos' = model ?? ((thinkingLevel ?? 0) >= 85 ? 'tritos' : 'normal')

  // v0.5: Detect follow-up (same logic as the main POST handler)
  const { detectFollowUp } = await import('@/lib/followup-detector')
  const hasPreviousCode = !!(projectFiles && projectFiles.length > 0)
  const followUpCheck = detectFollowUp(message, hasPreviousCode)

  try {
    if (resolvedModel === 'tritos') {
      const resolvedScale = (scale ?? 'standard') as any
      const result = await runChatTritos(
        message, agent ?? null, history || [], servers, resolvedScale,
        !!forceOpenRouterSpecialist, requestStartTime,
        projectFiles || [], followUpCheck.isFollowUp,
        requestId || '',
      )
      // ─── Progress: result ──────────────────────────────────────────────
      if (requestId) {
        addProgressEvent(requestId, { type: 'result', progress: 100 })
        markProgressComplete(requestId)
      }
      return NextResponse.json({ ...result, requestId, model: 'tritos', scale: resolvedScale, tritosMode: true, isFollowUp: followUpCheck.isFollowUp })
    } else {
      const result = await runChat(
        message, agent ?? null, history || [], thinkingLevel ?? 0, servers,
        !!forceOpenRouterSpecialist, requestStartTime,
        projectFiles || [], followUpCheck.isFollowUp,
        requestId || '',
      )
      // ─── Progress: result ──────────────────────────────────────────────
      if (requestId) {
        addProgressEvent(requestId, { type: 'result', progress: 100 })
        markProgressComplete(requestId)
      }
      return NextResponse.json({ ...result, requestId, model: 'normal', isFollowUp: followUpCheck.isFollowUp })
    }
  } catch (e: unknown) {
    if (e instanceof ModelUnavailableError) {
      // ─── Progress: error ──────────────────────────────────────────────
      if (requestId) {
        addProgressEvent(requestId, { type: 'error', message: e.message })
        markProgressComplete(requestId)
      }
      return NextResponse.json({
        needsModelSwitch: true,
        modelTrack: e.modelTrack,
        failedModel: e.failedModel,
        message: e.message,
        canSwitchToOpenRouter: !!(process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY.trim()),
      })
    }
    const errMsg = e instanceof Error ? e.message : 'Unknown error'
    // ─── Progress: error ──────────────────────────────────────────────
    if (requestId) {
      addProgressEvent(requestId, { type: 'error', message: errMsg })
      markProgressComplete(requestId)
    }
    return NextResponse.json({ error: errMsg }, { status: 500 })
  }
}
