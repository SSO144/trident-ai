// ─── Queue management (Vercel KV / Redis backed) ────────────────────────────
// Ticket-based queue for fair, capacity-aware request processing.
//
// WHY:
//   Vercel Hobby has a 60s function timeout. AI requests can take 20-50s each.
//   Without a queue, concurrent users get "rate limit" or "timeout" errors.
//   With a queue, users wait their turn and ALWAYS get full quality — no
//   degradation, no skipped steps.
//
// ARCHITECTURE:
//   /api/queue/join    → creates ticket in KV, returns ticket ID + position
//   /api/queue/status  → client polls this every 2.5s for position/stage/result
//   /api/queue/leave   → user cancels their ticket
//   /api/queue/process → worker: picks next ticket, runs full pipeline, repeats
//
//   The worker self-invokes at the end of each ticket (fire-and-forget fetch)
//   so it chains across function invocations without needing a cron job.
//   A lock in KV ensures only one worker runs at a time (configurable via
//   TRIDENT_QUEUE_WORKERS env var — but default 1 is safest for free tier).
//
// FALLBACK:
//   If KV isn't configured (KV_REST_API_URL / KV_REST_API_TOKEN missing),
//   isQueueConfigured() returns false. The /join endpoint then runs the
//   pipeline directly and returns the result immediately — same as the old
//   behavior. The queue is a pure enhancement, not a dependency.
//
// ENV VARS:
//   KV_REST_API_URL         (auto-set by Vercel KV integration)
//   KV_REST_API_TOKEN       (auto-set by Vercel KV integration)
//   TRIDENT_QUEUE_WORKERS   (optional, default 1 — number of parallel workers)
//   TRIDENT_QUEUE_DISABLED  (optional, set to 1 to force-disable the queue)

// We use a dynamic import for @vercel/kv so the app still builds/runs even
// if the package isn't installed. The isQueueConfigured() check gates all
// KV operations, so this is safe.

let _kv: any = null
let _kvImportAttempted = false

async function getKv(): Promise<any | null> {
  if (_kvImportAttempted) return _kv
  _kvImportAttempted = true
  try {
    const mod = await import('@vercel/kv')
    _kv = mod.kv
  } catch {
    _kv = null
  }
  return _kv
}

/** True if Vercel KV is configured and the queue can be used. */
export function isQueueConfigured(): boolean {
  if (process.env.TRIDENT_QUEUE_DISABLED === '1') return false
  return !!(process.env.KV_REST_API_URL && process.env.KV_REST_API_TOKEN)
}

// ─── Types ──────────────────────────────────────────────────────────────────

export type TicketState = 'queued' | 'processing' | 'done' | 'error' | 'cancelled'

export type ProcessingStage =
  | 'queued'
  | 'promptforge'      // Prompt upgrade running
  | 'specialist'       // Main code generation running
  | 'jsdom'            // JSDOM execution test running
  | 'review'           // LLM review/playtest running
  | 'fix'              // Fix pass running
  | 'done'

export interface QueueRequest {
  message: string
  agent: string | null
  history: { role: string; content: string }[]
  thinkingLevel: number
  model: 'normal' | 'tritos'
  scale?: string
  forceOpenRouterSpecialist?: boolean
  serverId?: string
  customKey?: string
}

export interface Ticket {
  id: string
  state: TicketState
  position: number           // 0-indexed position in queue (0 = next)
  createdAt: number
  processingStartedAt?: number
  completedAt?: number
  stage: ProcessingStage
  estWaitSec?: number        // estimated wait when queued
  // The request data — stored so the worker can process it
  request: QueueRequest
  // The result (when state === 'done')
  result?: any
  // Error message (when state === 'error')
  error?: string
}

// ─── KV key constants ───────────────────────────────────────────────────────

const QUEUE_KEY = 'trident:queue'                    // sorted set: score=position, member=ticketId
const POSITION_COUNTER = 'trident:queue:next_pos'    // incrementing counter for positions
const TICKET_PREFIX = 'trident:ticket:'              // ticket:TICKET_ID → Ticket JSON
const WORKER_LOCK_PREFIX = 'trident:worker_lock:'    // worker_lock:N → "1" with TTL
const ACTIVE_COUNT = 'trident:active_count'          // approximate active sessions counter

// Lock TTL: 120 seconds. If a worker crashes, the lock expires and a new
// worker can start. The AI pipeline takes max ~55s, so 120s is a safe margin.
const WORKER_LOCK_TTL_SEC = 120

// How many workers run in parallel. Default 1 (serial — safest for free tier).
function getWorkerCount(): number {
  const n = parseInt(process.env.TRIDENT_QUEUE_WORKERS || '1', 10)
  return Math.max(1, Math.min(10, n))
}

// ─── Estimated processing time per tier (seconds) ───────────────────────────
// Used to calculate estimated wait for users in the queue. Conservative estimates.
function getEstProcessingTime(request: QueueRequest): number {
  if (request.model === 'tritos') {
    if (request.scale === 'ultra') return 50
    if (request.scale === 'extended') return 30
    return 18   // standard
  }
  // Normal model
  const level = request.thinkingLevel
  if (level >= 85) return 45   // ultra
  if (level >= 50) return 25   // extended
  if (level >= 15) return 15   // standard
  return 8                     // draft
}

// ─── Queue operations ───────────────────────────────────────────────────────

/**
 * Create a new ticket and add it to the queue.
 * Returns the ticket ID and the user's position (0-indexed).
 */
export async function joinQueue(request: QueueRequest): Promise<{ ticketId: string; position: number; estWaitSec: number }> {
  const kv = await getKv()
  if (!kv) throw new Error('KV not configured')

  const ticketId = `t_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
  const position = await kv.incr(POSITION_COUNTER)

  // Calculate estimated wait based on position and this user's tier
  const myTime = getEstProcessingTime(request)
  const estWaitSec = position * myTime // rough estimate: each person ahead takes ~myTime

  const ticket: Ticket = {
    id: ticketId,
    state: 'queued',
    position,
    createdAt: Date.now(),
    stage: 'queued',
    estWaitSec,
    request,
  }

  // Store ticket data
  await kv.set(`${TICKET_PREFIX}${ticketId}`, JSON.stringify(ticket), { ex: 600 }) // 10 min TTL

  // Add to queue sorted set (score = position, member = ticketId)
  await kv.zadd(QUEUE_KEY, { score: position, member: ticketId })

  // Bump active sessions counter (for UI display)
  await kv.incr(ACTIVE_COUNT)

  return { ticketId, position, estWaitSec }
}

/**
 * Get the current state of a ticket. Also recomputes position if still queued.
 */
export async function getTicketStatus(ticketId: string): Promise<Ticket | null> {
  const kv = await getKv()
  if (!kv) return null

  const raw = await kv.get(`${TICKET_PREFIX}${ticketId}`)
  if (!raw) return null

  const ticket: Ticket = JSON.parse(raw)

  // If still queued, recompute live position (others may have been processed)
  if (ticket.state === 'queued') {
    const rank = await kv.zrank(QUEUE_KEY, ticketId)
    if (rank !== null && rank >= 0) {
      ticket.position = rank
      // Recompute estimated wait based on updated position
      ticket.estWaitSec = rank * getEstProcessingTime(ticket.request)
    } else {
      // Not in queue but state says queued — likely being picked up right now
      ticket.state = 'processing'
      ticket.stage = 'specialist'
    }
  }

  return ticket
}

/**
 * Cancel a ticket (user left the queue). Only works if still queued —
 * can't cancel a ticket that's already being processed.
 */
export async function cancelTicket(ticketId: string): Promise<boolean> {
  const kv = await getKv()
  if (!kv) return false

  const raw = await kv.get(`${TICKET_PREFIX}${ticketId}`)
  if (!raw) return false

  const ticket: Ticket = JSON.parse(raw)
  if (ticket.state !== 'queued') return false  // can only cancel queued tickets

  ticket.state = 'cancelled'
  ticket.completedAt = Date.now()
  await kv.set(`${TICKET_PREFIX}${ticketId}`, JSON.stringify(ticket), { ex: 60 })
  await kv.zrem(QUEUE_KEY, ticketId)
  await kv.decr(ACTIVE_COUNT)

  return true
}

/**
 * Try to acquire a worker lock. Returns true if this caller should run the worker.
 * The lock auto-expires after WORKER_LOCK_TTL_SEC so a crashed worker doesn't
 * block the queue forever.
 */
export async function acquireWorkerLock(workerId: number): Promise<boolean> {
  const kv = await getKv()
  if (!kv) return false

  const acquired = await kv.set(`${WORKER_LOCK_PREFIX}${workerId}`, '1', { nx: true, ex: WORKER_LOCK_TTL_SEC })
  return acquired === 'OK'
}

/**
 * Release the worker lock. Called when the queue is empty (worker going idle).
 */
export async function releaseWorkerLock(workerId: number): Promise<void> {
  const kv = await getKv()
  if (!kv) return
  await kv.del(`${WORKER_LOCK_PREFIX}${workerId}`)
}

/**
 * Pick the next ticket from the queue (lowest position first).
 * Removes it from the queue and marks it as processing.
 */
export async function claimNextTicket(workerId: number): Promise<Ticket | null> {
  const kv = await getKv()
  if (!kv) return null

  // Get the lowest-scored member
  const result = await kv.zrange(QUEUE_KEY, 0, 0)
  if (!result || result.length === 0) return null

  const ticketId = result[0]
  const raw = await kv.get(`${TICKET_PREFIX}${ticketId}`)
  if (!raw) {
    // Ticket data expired but entry remains in queue — clean up
    await kv.zrem(QUEUE_KEY, ticketId)
    return null
  }

  const ticket: Ticket = JSON.parse(raw)

  // Skip cancelled tickets
  if (ticket.state === 'cancelled') {
    await kv.zrem(QUEUE_KEY, ticketId)
    return null
  }

  // Remove from queue (we're processing it now)
  await kv.zrem(QUEUE_KEY, ticketId)

  // Update ticket state
  ticket.state = 'processing'
  ticket.stage = 'promptforge'
  ticket.processingStartedAt = Date.now()
  await kv.set(`${TICKET_PREFIX}${ticketId}`, JSON.stringify(ticket), { ex: 300 }) // 5 min TTL for processing

  return ticket
}

/**
 * Update the processing stage of a ticket (for UI progress display).
 */
export async function updateTicketStage(ticketId: string, stage: ProcessingStage): Promise<void> {
  const kv = await getKv()
  if (!kv) return

  const raw = await kv.get(`${TICKET_PREFIX}${ticketId}`)
  if (!raw) return

  const ticket: Ticket = JSON.parse(raw)
  ticket.stage = stage
  await kv.set(`${TICKET_PREFIX}${ticketId}`, JSON.stringify(ticket), { ex: 300 })
}

/**
 * Mark a ticket as done with the given result.
 */
export async function completeTicket(ticketId: string, result: any): Promise<void> {
  const kv = await getKv()
  if (!kv) return

  const raw = await kv.get(`${TICKET_PREFIX}${ticketId}`)
  if (!raw) return

  const ticket: Ticket = JSON.parse(raw)
  ticket.state = 'done'
  ticket.stage = 'done'
  ticket.result = result
  ticket.completedAt = Date.now()
  // Keep the ticket for 2 minutes so the client can poll the final result
  await kv.set(`${TICKET_PREFIX}${ticketId}`, JSON.stringify(ticket), { ex: 120 })
  await kv.decr(ACTIVE_COUNT)
}

/**
 * Mark a ticket as failed.
 */
export async function failTicket(ticketId: string, error: string): Promise<void> {
  const kv = await getKv()
  if (!kv) return

  const raw = await kv.get(`${TICKET_PREFIX}${ticketId}`)
  if (!raw) return

  const ticket: Ticket = JSON.parse(raw)
  ticket.state = 'error'
  ticket.error = error
  ticket.completedAt = Date.now()
  await kv.set(`${TICKET_PREFIX}${ticketId}`, JSON.stringify(ticket), { ex: 120 })
  await kv.decr(ACTIVE_COUNT)
}

/**
 * Get the approximate number of active sessions (queued + processing).
 * Used for the "N builders online" UI indicator.
 */
export async function getActiveSessionCount(): Promise<number> {
  const kv = await getKv()
  if (!kv) return 0
  const count = await kv.get(ACTIVE_COUNT)
  return count || 0
}

/**
 * Check if there are queued tickets that need a worker.
 * Called by /join to decide whether to trigger a worker.
 */
export async function hasQueuedTickets(): Promise<boolean> {
  const kv = await getKv()
  if (!kv) return false
  const count = await kv.zcard(QUEUE_KEY)
  return count > 0
}

/**
 * Trigger a worker by making a fire-and-forget HTTP request to /api/queue/process.
 * The worker picks up the lock, processes tickets until the queue is empty,
 * then releases the lock and goes idle.
 */
export async function triggerWorker(): Promise<void> {
  // Fire-and-forget — don't await. The worker runs as a separate function
  // invocation. If this fetch fails (e.g. function cold start), the next
  // /join will trigger another worker.
  try {
    const url = process.env.VERCEL_URL
      ? `https://${process.env.VERCEL_URL}/api/queue/process`
      : 'http://localhost:3000/api/queue/process'
    fetch(url, { method: 'POST' }).catch(() => {})
  } catch {
    // Non-fatal — worker will be triggered by next /join
  }
}

export { getWorkerCount }
