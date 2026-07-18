import { NextRequest } from 'next/server'

/**
 * POST /api/stream
 *
 * SSE streaming endpoint that provides live progress updates while the AI
 * pipeline is running.
 *
 * v16.1: Instead of polling an in-memory store (which doesn't work across
 * serverless instances), this now proxies the chat pipeline as an SSE stream.
 * The frontend opens this stream, which internally calls the pipeline and
 * emits progress events + the final result in real-time.
 *
 * Events emitted:
 *   - { type: 'connecting' }                     — request received
 *   - { type: 'status', stage, message, progress } — pipeline stage updates
 *   - { type: 'search', query }                  — web search started
 *   - { type: 'result', data: object }           — final result (JSON)
 *   - { type: 'error', message: string }         — error occurred
 *   - { type: 'done' }                           — stream complete
 *
 * The stream does NOT expose raw chain-of-thought or internal reasoning.
 * Only safe, high-level progress descriptions are emitted.
 */
export async function POST(req: NextRequest) {
  const body = await req.json()
  const { requestId, chatBody } = body as {
    requestId?: string
    chatBody?: Record<string, unknown>
  }

  const encoder = new TextEncoder()

  if (!requestId || !chatBody) {
    // No request ID or chat body — return a simple connecting event and done
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'connecting' })}\n\n`))
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done' })}\n\n`))
        controller.close()
      },
    })
    return new Response(stream, {
      headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' },
    })
  }

  // Import the progress store and pipeline components
  const { createProgressEntry, addProgressEvent, markProgressComplete, getProgressEvents } = await import('@/lib/progress-store')
  const { runChat, runChatTritos, getServers, ModelUnavailableError } = await import('@/app/api/trident-chat/route')
  const { detectSimpleMessage, isConversationalMessage, CONVERSATIONAL_SPECIALIST_SYSTEM } = await import('@/lib/simple-router')
  const { detectFollowUp } = await import('@/lib/followup-detector')

  const requestStartTime = Date.now()

  // Create the progress entry
  createProgressEntry(requestId!)

  let abortRequested = false

  const stream = new ReadableStream({
    async start(controller) {
      const send = (data: Record<string, unknown>) => {
        if (abortRequested) return
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`))
        } catch {
          // Stream closed
        }
      }

      send({ type: 'connecting' })

      // Start polling for progress events in parallel while the pipeline runs
      let pollIndex = 0
      let pipelineDone = false

      const pollInterval = setInterval(() => {
        const result = getProgressEvents(requestId!, pollIndex)
        if (result) {
          for (const event of result.events) {
            send(event as unknown as Record<string, unknown>)
          }
          pollIndex += result.events.length
        }
      }, 200) // Poll every 200ms for fast updates

      try {
        // Run the pipeline by calling the queue/join route internally
        const joinRes = await fetch(`http://localhost:3000/api/queue/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(chatBody),
        })

        const contentType = joinRes.headers.get('content-type') || ''
        let finalData: Record<string, unknown> = {}

        if (contentType.includes('application/json')) {
          finalData = await joinRes.json()
        } else {
          const rawText = await joinRes.text().catch(() => '')
          finalData = { error: `Server returned unexpected response (status ${joinRes.status})` }
        }

        // Flush any remaining progress events
        clearInterval(pollInterval)
        const finalResult = getProgressEvents(requestId!, pollIndex)
        if (finalResult) {
          for (const event of finalResult.events) {
            send(event as unknown as Record<string, unknown>)
          }
        }

        // Send the final result
        if (finalData.error) {
          send({ type: 'error', message: String(finalData.error) })
        } else {
          send({ type: 'result', data: finalData })
        }
      } catch (e) {
        clearInterval(pollInterval)
        const errMsg = e instanceof Error ? e.message : 'Unknown error'
        send({ type: 'error', message: errMsg })
      } finally {
        pipelineDone = true
        markProgressComplete(requestId!)
        send({ type: 'done' })
        try { controller.close() } catch {}
      }
    },
    cancel() {
      abortRequested = true
    },
  })

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    },
  })
}
