// In-memory progress store for live streaming
// The trident-chat route writes progress / thinking / answer updates here,
// and the /api/stream endpoint reads them.

export interface ProgressEvent {
  type: 'status' | 'progress' | 'search' | 'result' | 'error' | 'done' | 'thinking' | 'answer'
  stage?: string
  message?: string
  progress?: number
  query?: string
  /** Free-form payload. For 'thinking'/'answer' events this is { text: string }.
   *  Other event types don't currently use it. */
  data?: unknown
  timestamp: number
}

interface ProgressEntry {
  events: ProgressEvent[]
  createdAt: number
  completed: boolean
  // ─── Live-stream coalescing buffers ─────────────────────────────────────
  // Token-level deltas arrive far faster than the 500ms client poll. Rather
  // than push one event per token (which would balloon the event log and the
  // polling payload), we accumulate text into these buffers and flush them as
  // a single 'thinking'/'answer' event on a short timer. The flushed event
  // leaves the buffer empty until the next flush.
  thinkingBuffer: string
  answerBuffer: string
  flushTimer: ReturnType<typeof setTimeout> | null
}

const store = new Map<string, ProgressEntry>()

// Auto-cleanup: entries older than 2 minutes are stale
const MAX_AGE_MS = 120_000

// How often accumulated token text is flushed as a single event. Tuned to be
// ~2x the client poll interval (500ms) so each poll reliably sees fresh text.
const FLUSH_INTERVAL_MS = 250

function cleanup() {
  const now = Date.now()
  for (const [key, entry] of store) {
    if (now - entry.createdAt > MAX_AGE_MS) {
      if (entry.flushTimer) clearTimeout(entry.flushTimer)
      store.delete(key)
    }
  }
}

export function createProgressEntry(requestId: string): void {
  cleanup()
  // Preserve any existing entry (a streaming wrapper may start emitting before
  // the queue/join handler explicitly creates the entry) — only create if absent.
  if (!store.has(requestId)) {
    store.set(requestId, {
      events: [],
      createdAt: Date.now(),
      completed: false,
      thinkingBuffer: '',
      answerBuffer: '',
      flushTimer: null,
    })
  }
}

export function addProgressEvent(requestId: string, event: Omit<ProgressEvent, 'timestamp'>): void {
  const entry = store.get(requestId)
  if (!entry) return
  entry.events.push({ ...event, timestamp: Date.now() })
}

/** Flush any buffered thinking/answer text into the event log as a single
 *  event each. Scheduled on a timer by addThinkingChunk/addAnswerChunk. */
function scheduleFlush(requestId: string): void {
  const entry = store.get(requestId)
  if (!entry) return
  if (entry.flushTimer) return // already scheduled
  entry.flushTimer = setTimeout(() => {
    const e = store.get(requestId)
    if (!e) return
    e.flushTimer = null
    const now = Date.now()
    if (e.thinkingBuffer) {
      e.events.push({ type: 'thinking', data: { text: e.thinkingBuffer }, timestamp: now })
      e.thinkingBuffer = ''
    }
    if (e.answerBuffer) {
      e.events.push({ type: 'answer', data: { text: e.answerBuffer }, timestamp: now })
      e.answerBuffer = ''
    }
  }, FLUSH_INTERVAL_MS)
}

/** Append a reasoning token/chunk to the live thinking stream. Coalesced —
 *  the client sees it batched on the next flush (~250ms). The FIRST chunk is
 *  flushed immediately so the user sees the Thinking panel appear instantly. */
export function addThinkingChunk(requestId: string, stage: string, text: string): void {
  if (!requestId || !text) return
  const entry = store.get(requestId)
  if (!entry) return
  // First-ever reasoning chunk → emit immediately for instant feedback, then
  // coalesce the rest. This makes the panel feel "live" instead of lagging
  // behind the first 250ms flush.
  const isFirstChunk = !entry.thinkingBuffer && entry.events.every((e) => e.type !== 'thinking')
  entry.thinkingBuffer += text
  ;(entry as ProgressEntry & { lastThinkingStage?: string }).lastThinkingStage = stage
  if (isFirstChunk) {
    const now = Date.now()
    entry.events.push({ type: 'thinking', data: { text: entry.thinkingBuffer }, timestamp: now })
    entry.thinkingBuffer = ''
  } else {
    scheduleFlush(requestId)
  }
}

/** Append an answer token/chunk to the live answer stream. */
export function addAnswerChunk(requestId: string, text: string): void {
  if (!requestId || !text) return
  const entry = store.get(requestId)
  if (!entry) return
  entry.answerBuffer += text
  scheduleFlush(requestId)
}

export function getProgressEvents(requestId: string, afterIndex: number = 0): { events: ProgressEvent[]; completed: boolean } | null {
  const entry = store.get(requestId)
  if (!entry) return null
  return {
    events: entry.events.slice(afterIndex),
    completed: entry.completed,
  }
}

export function markProgressComplete(requestId: string): void {
  const entry = store.get(requestId)
  if (!entry) return
  // Flush any remaining buffered text before marking complete, so the client
  // receives the tail of the stream rather than dropping it.
  if (entry.flushTimer) {
    clearTimeout(entry.flushTimer)
    entry.flushTimer = null
  }
  const now = Date.now()
  if (entry.thinkingBuffer) {
    entry.events.push({ type: 'thinking', data: { text: entry.thinkingBuffer }, timestamp: now })
    entry.thinkingBuffer = ''
  }
  if (entry.answerBuffer) {
    entry.events.push({ type: 'answer', data: { text: entry.answerBuffer }, timestamp: now })
    entry.answerBuffer = ''
  }
  entry.completed = true
}

export function deleteProgressEntry(requestId: string): void {
  const entry = store.get(requestId)
  if (entry?.flushTimer) clearTimeout(entry.flushTimer)
  store.delete(requestId)
}
