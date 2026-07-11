import { NextRequest, NextResponse } from 'next/server'
import { isQueueConfigured, getTicketStatus, getActiveSessionCount } from '@/lib/queue'

export const maxDuration = 10

/**
 * GET /api/queue/status?ticket=xxx
 *
 * Returns the current state of a ticket:
 *   { state: 'queued', position: 3, estWaitSec: 90 }
 *   { state: 'processing', stage: 'specialist' }
 *   { state: 'done', result: {...} }
 *   { state: 'error', error: '...' }
 *   { state: 'cancelled' }
 *
 * Also returns activeSessionCount for the "N builders online" indicator.
 */
export async function GET(req: NextRequest) {
  if (!isQueueConfigured()) {
    return NextResponse.json({ error: 'Queue not configured' }, { status: 503 })
  }

  const ticketId = req.nextUrl.searchParams.get('ticket')
  if (!ticketId) {
    return NextResponse.json({ error: 'Missing ticket parameter' }, { status: 400 })
  }

  try {
    const ticket = await getTicketStatus(ticketId)
    if (!ticket) {
      return NextResponse.json({ error: 'Ticket not found (may have expired)' }, { status: 404 })
    }

    const activeSessionCount = await getActiveSessionCount()

    return NextResponse.json({
      state: ticket.state,
      stage: ticket.stage,
      position: ticket.position,
      estWaitSec: ticket.estWaitSec,
      result: ticket.result,
      error: ticket.error,
      activeSessionCount,
    })
  } catch (e: unknown) {
    const errMsg = e instanceof Error ? e.message : 'Unknown error'
    console.error('[Queue Status] error:', errMsg)
    return NextResponse.json({ error: errMsg }, { status: 500 })
  }
}
