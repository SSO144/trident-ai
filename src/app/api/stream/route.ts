import { NextRequest } from 'next/server'
import { getProgressEvents } from '@/lib/progress-store'

/**
 * POST /api/stream
 *
 * SSE streaming endpoint that provides live progress updates while the AI
 * pipeline is running. Reads real progress events from the in-memory
 * progress store, which the /api/trident-chat route writes to.
 *
 * Events emitted:
 *   - { type: 'connecting' }                     — request received
 *   - { type: 'status', stage: string }          — pipeline stage updates
 *   - { type: 'progress', message: string }      — progress description
 *   - { type: 'search', query: string }          — web search started
 *   - { type: 'result', data: object }           — final result
 *   - { type: 'error', message: string }         — error occurred
 *   - { type: 'done' }                           — stream complete
 *
 * The stream does NOT expose raw chain-of-thought or internal reasoning.
 * Only safe, high-level progress descriptions are emitted.
 */
export async function POST(req: NextRequest) {
  const body = await req.json()
  const { requestId } = body as { requestId?: string }

  const encoder = new TextEncoder()

  if (!requestId) {
    // No request ID — return a simple connecting event and done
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

  let lastIndex = 0
  let abortRequested = false

  const stream = new ReadableStream({
    async start(controller) {
      const send = (data: Record<string, unknown>) => {
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`))
        } catch {
          // Stream closed
        }
      }

      send({ type: 'connecting' })

      // Poll the progress store for up to 55 seconds
      const startTime = Date.now()
      const MAX_POLL_MS = 55_000

      while (!abortRequested && Date.now() - startTime < MAX_POLL_MS) {
        const result = getProgressEvents(requestId, lastIndex)

        if (result) {
          for (const event of result.events) {
            send(event as unknown as Record<string, unknown>)
          }
          lastIndex += result.events.length

          if (result.completed) {
            break
          }
        }

        // Wait 500ms before polling again
        await new Promise(r => setTimeout(r, 500))
      }

      send({ type: 'done' })
      try { controller.close() } catch {}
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
