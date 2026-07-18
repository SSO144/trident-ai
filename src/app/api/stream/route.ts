import { NextRequest, NextResponse } from 'next/server'
import { getProgressEvents } from '@/lib/progress-store'

/**
 * GET /api/stream?requestId=...&afterIndex=0
 *
 * v16.2: Simple progress polling endpoint. The frontend calls this while
 * the main chat request (via sendChatGroq → /api/queue/join) is in flight.
 * The pipeline writes progress events to the in-memory store, and this
 * endpoint reads them back.
 *
 * This is a GET poll (not SSE) — simpler, more reliable, and works even
 * when SSE connections are dropped by proxies or CDNs. The frontend polls
 * every 500ms.
 *
 * Returns: { events: ProgressEvent[], completed: boolean }
 * Or null if the requestId is not found (pipeline hasn't started yet).
 */
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url)
  const requestId = searchParams.get('requestId')
  const afterIndex = parseInt(searchParams.get('afterIndex') || '0', 10)

  if (!requestId) {
    return NextResponse.json({ error: 'Missing requestId' }, { status: 400 })
  }

  const result = getProgressEvents(requestId, afterIndex)

  if (!result) {
    // No entry yet — pipeline hasn't created it. Return empty, not completed.
    return NextResponse.json({ events: [], completed: false })
  }

  return NextResponse.json({
    events: result.events,
    completed: result.completed,
  })
}
