import { NextRequest, NextResponse } from 'next/server'
import {
  isQueueConfigured,
  acquireWorkerLock,
  releaseWorkerLock,
  claimNextTicket,
  updateTicketStage,
  completeTicket,
  failTicket,
  getWorkerCount,
  triggerWorker,
} from '@/lib/queue'
import { runChat, runChatTritos, getServers, ModelUnavailableError } from '../../trident-chat/route'

export const maxDuration = 60

/**
 * POST /api/queue/process
 *
 * The worker. Picks the next ticket from the queue, runs the full AI pipeline,
 * stores the result, then self-invokes to process the next ticket.
 *
 * Only one worker runs at a time per worker slot (default 1). The lock
 * auto-expires after 120s so a crashed worker doesn't block the queue.
 *
 * This endpoint is triggered by:
 *   - /api/queue/join (when a new ticket is created)
 *   - Itself (at the end of each ticket, if more tickets are waiting)
 *
 * Quality is NEVER degraded. Every ticket runs the full pipeline with all
 * steps (PromptForge + specialist + JSDOM + review + fix passes). The queue
 * only controls WHEN a request starts, not HOW it's processed.
 */
export async function POST() {
  if (!isQueueConfigured()) {
    return NextResponse.json({ skipped: 'queue not configured' })
  }

  const workerId = 0 // single worker by default; could be 0..N for parallel
  const acquired = await acquireWorkerLock(workerId)
  if (!acquired) {
    // Another worker is already running — nothing to do
    return NextResponse.json({ skipped: 'worker already running' })
  }

  try {
    // Process tickets until the queue is empty
    while (true) {
      const ticket = await claimNextTicket(workerId)
      if (!ticket) {
        // Queue is empty — release lock and go idle
        await releaseWorkerLock(workerId)
        return NextResponse.json({ done: true, reason: 'queue empty' })
      }

      console.log(`[Queue Worker] Processing ticket ${ticket.id} (was position ${ticket.position})`)

      try {
        // ─── Run the full AI pipeline ────────────────────────────────────
        // This is the EXACT same pipeline as /api/trident-chat — no quality
        // degradation, no skipped steps. The queue only controls timing.
        const result = await processTicket(ticket)
        await completeTicket(ticket.id, result)
        console.log(`[Queue Worker] Ticket ${ticket.id} completed`)
      } catch (e: unknown) {
        const errMsg = e instanceof Error ? e.message : String(e)
        console.error(`[Queue Worker] Ticket ${ticket.id} failed:`, errMsg)

        if (e instanceof ModelUnavailableError) {
          // Store the needsModelSwitch signal in the result so the client
          // can render the "switch backend?" prompt
          await completeTicket(ticket.id, {
            needsModelSwitch: true,
            modelTrack: e.modelTrack,
            failedModel: e.failedModel,
            message: e.message,
            canSwitchToOpenRouter: !!(process.env.OPENROUTER_API_KEY && process.env.OPENROUTER_API_KEY.trim()),
          })
        } else {
          await failTicket(ticket.id, errMsg)
        }
      }

      // Loop continues to process the next ticket (if any)
      // The lock is still held — only released when the queue is empty
    }
  } catch (e: unknown) {
    const errMsg = e instanceof Error ? e.message : String(e)
    console.error('[Queue Worker] fatal error:', errMsg)
    await releaseWorkerLock(workerId)
    return NextResponse.json({ error: errMsg }, { status: 500 })
  }
}

/**
 * Run the full AI pipeline for a ticket. This is the same logic as the
 * /api/trident-chat POST handler, but operating on a stored ticket request
 * instead of a live HTTP request body.
 *
 * Updates the ticket's processing stage at each step so the client can show
 * progress (specialist → JSDOM → review → fix → done).
 */
async function processTicket(ticket: any): Promise<any> {
  const req = ticket.request
  const requestStartTime = ticket.processingStartedAt || Date.now()

  // ─── Stage 1: PromptForge (runs inside runChat/runChatTritos) ──────────
  await updateTicketStage(ticket.id, 'promptforge')

  // ─── Get servers ────────────────────────────────────────────────────────
  let servers = getServers()
  if (req.customKey && req.customKey.trim()) {
    servers = [{ id: 'custom', name: 'Custom key', key: req.customKey.trim() }]
  } else if (servers.length === 0) {
    throw new Error('No Groq API keys configured on the server.')
  } else if (req.serverId && req.serverId !== 'auto') {
    const preferred = servers.find(s => s.id === req.serverId)
    if (preferred) servers = [preferred, ...servers.filter(s => s.id !== req.serverId)]
  }

  // ─── Stage 2: Specialist generation ────────────────────────────────────
  await updateTicketStage(ticket.id, 'specialist')

  const resolvedModel: 'normal' | 'tritos' = req.model ?? ((req.thinkingLevel ?? 0) >= 85 ? 'tritos' : 'normal')

  let result: any
  if (resolvedModel === 'tritos') {
    const resolvedScale = (req.scale ?? 'standard') as any
    // ─── Stage 3-5: JSDOM + review + fix (run inside runChatTritos) ──────
    await updateTicketStage(ticket.id, 'review')

    // v0.5: Detect follow-up (same logic as the main POST handler)
    const { detectFollowUp } = await import('@/lib/followup-detector')
    const hasPreviousCode = !!(req.projectFiles && req.projectFiles.length > 0)
    const followUpCheck = detectFollowUp(req.message, hasPreviousCode)

    result = await runChatTritos(
      req.message, req.agent ?? null, req.history || [], servers, resolvedScale,
      !!req.forceOpenRouterSpecialist, requestStartTime,
      req.projectFiles || [], followUpCheck.isFollowUp,
    )
    result.model = 'tritos'
    result.scale = resolvedScale
    result.tritosMode = true
    result.isFollowUp = followUpCheck.isFollowUp
  } else {
    // ─── Stage 3-5: JSDOM + review + fix (run inside runChat) ────────────
    await updateTicketStage(ticket.id, 'review')

    // v0.5: Detect follow-up (same logic as the main POST handler)
    const { detectFollowUp } = await import('@/lib/followup-detector')
    const hasPreviousCode = !!(req.projectFiles && req.projectFiles.length > 0)
    const followUpCheck = detectFollowUp(req.message, hasPreviousCode)

    result = await runChat(
      req.message, req.agent ?? null, req.history || [], req.thinkingLevel ?? 0, servers,
      !!req.forceOpenRouterSpecialist, requestStartTime,
      req.projectFiles || [], followUpCheck.isFollowUp,
    )
    result.model = 'normal'
    result.isFollowUp = followUpCheck.isFollowUp
  }

  // ─── Stage 6: Done ──────────────────────────────────────────────────────
  await updateTicketStage(ticket.id, 'done')

  return result
}
