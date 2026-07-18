// In-memory progress store for SSE streaming
// The trident-chat route writes progress updates here,
// and the /api/stream endpoint reads them.

export interface ProgressEvent {
  type: 'status' | 'progress' | 'search' | 'result' | 'error' | 'done'
  stage?: string
  message?: string
  progress?: number
  query?: string
  data?: unknown
  timestamp: number
}

interface ProgressEntry {
  events: ProgressEvent[]
  createdAt: number
  completed: boolean
}

const store = new Map<string, ProgressEntry>()

// Auto-cleanup: entries older than 2 minutes are stale
const MAX_AGE_MS = 120_000

function cleanup() {
  const now = Date.now()
  for (const [key, entry] of store) {
    if (now - entry.createdAt > MAX_AGE_MS) {
      store.delete(key)
    }
  }
}

export function createProgressEntry(requestId: string): void {
  cleanup()
  store.set(requestId, {
    events: [],
    createdAt: Date.now(),
    completed: false,
  })
}

export function addProgressEvent(requestId: string, event: Omit<ProgressEvent, 'timestamp'>): void {
  const entry = store.get(requestId)
  if (!entry) return
  entry.events.push({ ...event, timestamp: Date.now() })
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
  entry.completed = true
}

export function deleteProgressEntry(requestId: string): void {
  store.delete(requestId)
}
