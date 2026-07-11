import { NextRequest, NextResponse } from 'next/server'
import { isQueueConfigured, cancelTicket } from '@/lib/queue'

export const maxDuration = 10

/**
 * POST /api/queue/leave?ticket=xxx
 *
 * Cancels a queued ticket (user left the queue).
 * Only works if the ticket is still in 'queued' state — can't cancel
 * a ticket that's already being processed.
 */
export async function POST(req: NextRequest) {
  if (!isQueueConfigured()) {
    return NextResponse.json({ error: 'Queue not configured' }, { status: 503 })
  }

  const ticketId = req.nextUrl.searchParams.get('ticket')
  if (!ticketId) {
    return NextResponse.json({ error: 'Missing ticket parameter' }, { status: 400 })
  }

  try {
    const cancelled = await cancelTicket(ticketId)
    if (!cancelled) {
      return NextResponse.json({ error: 'Ticket cannot be cancelled (already processing or not found)' }, { status: 409 })
    }
    return NextResponse.json({ cancelled: true })
  } catch (e: unknown) {
    const errMsg = e instanceof Error ? e.message : 'Unknown error'
    console.error('[Queue Leave] error:', errMsg)
    return NextResponse.json({ error: errMsg }, { status: 500 })
  }
}
