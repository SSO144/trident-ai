import { create } from 'zustand'

export type View = 'landing' | 'chat'

export interface Message {
  id: string
  role: 'user' | 'assistant' | 'system'
  content: string
  agent?: string
  timestamp: number
  tritosMode?: boolean
  searchUsed?: boolean
  searchEngine?: string
  // Present when Groq was fully rate-limited and OpenRouter is available as a
  // backup — renders a "switch backend?" prompt instead of normal content.
  needsModelSwitch?: boolean
  modelTrack?: 'normal' | 'tritos'
  canSwitchToOpenRouter?: boolean
  originalUserText?: string
  // ─── Live reasoning stream (v16.3) ──────────────────────────────────────
  // The model's captured reasoning trace, surfaced after generation in a
  // collapsible "Thinking" panel (and streamed live during generation).
  thinking?: string
  // True while the assistant message is still receiving streamed answer
  // chunks — the UI renders a subtle "typing" affordance on it.
  streaming?: boolean
}

export interface Conversation {
  id: string
  title: string
  messages: Message[]
  createdAt: number
}

export interface TierInfo {
  name: string
  price: string
  tokenLimit: number
  maxOutputTokens: number
  features: string[]
  highlighted?: boolean
}

export const TIERS: Record<string, TierInfo> = {
  free: {
    name: 'Free',
    price: '$0',
    tokenLimit: 100000,
    maxOutputTokens: 4096,
    features: [
      '100K tokens/month (~30 requests)',
      'All 5 agents + conductor',
      'Chat history (last 10)',
      'Community support',
    ],
  },
  hobby: {
    name: 'Hobby',
    price: '$4',
    tokenLimit: 2000000,
    maxOutputTokens: 8192,
    features: [
      '2M tokens/month (~600 requests)',
      'All 5 agents + conductor',
      'Manual agent selection',
      'Unlimited chat history',
      'No watermark',
    ],
    highlighted: true,
  },
  pro: {
    name: 'Pro',
    price: '$8',
    tokenLimit: 8000000,
    maxOutputTokens: 8192,
    features: [
      '8M tokens/month (~2,400 requests)',
      'Priority queue (faster responses)',
      'Export conversations (JSON, MD)',
      'API key for integrations',
      'Everything in Hobby',
    ],
  },
  studio: {
    name: 'Studio',
    price: '$19',
    tokenLimit: 30000000,
    maxOutputTokens: 16384,
    features: [
      '30M tokens/month (~9,000 requests)',
      'Custom agent personalities',
      'Team workspace',
      'Webhook notifications',
      'Priority support (24hr)',
      'Everything in Pro',
    ],
  },
}

export function formatTokens(n: number): string {
  n = Math.round(n) // always whole numbers, no decimals
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1) + 'M'
  if (n >= 1_000) return (n / 1_000).toFixed(n % 1_000 === 0 ? 0 : 1) + 'K'
  return String(n)
}

// Groq agents (4) — displayed in UI
export const GROQ_AGENTS = [
  { key: 'ui_2d', name: 'UI & 2D', emoji: '🎨', model: 'Llama-3.3-70B', desc: 'HTML, CSS, HUD, menus, web design, layouts' },
  { key: '3d_graphics', name: '3D & Shaders', emoji: '🧊', model: 'Llama-3.3-70B', desc: 'GLSL, HLSL, 3D models, VFX, Blender' },
  { key: 'game_coder', name: 'Game Coder', emoji: '💻', model: 'Llama-3.3-70B', desc: 'Gameplay, physics, AI, APIs, algorithms' },
  { key: 'code_reviewer', name: 'Code Reviewer', emoji: '🔍', model: 'Llama-3.3-70B', desc: 'Bug hunting, optimization, security' },
]

// Ollama agents (5) — shown when using local backend
export const AGENTS = [
  { key: 'core_coder', name: 'Core Coder', emoji: '💻', model: 'Qwen2.5-Coder-7B', desc: 'General programming, algorithms, APIs' },
  { key: 'ui_designer', name: 'UI Designer', emoji: '🎨', model: 'Mistral-Nemo-12B', desc: 'HTML, CSS, React, Tailwind, HUD design' },
  { key: 'game_logic', name: 'Game Logic', emoji: '🎮', model: 'Llama-3.1-8B', desc: 'Physics, AI behavior, state machines' },
  { key: 'shader_3d', name: '3D & Shaders', emoji: '🧊', model: 'Qwen2.5-7B', desc: 'GLSL, HLSL, procedural generation' },
  { key: 'code_reviewer', name: 'Code Reviewer', emoji: '🔍', model: 'DeepSeek-V2-Lite', desc: 'Bug hunting, optimization, security' },
]

// ─── Conversation persistence (localStorage + Supabase) ─────────────────────

const CONVERSATIONS_STORAGE_KEY = 'trident_conversations'

function loadPersistedConversations(): Conversation[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = localStorage.getItem(CONVERSATIONS_STORAGE_KEY)
    if (!raw) return []
    const data = JSON.parse(raw)
    if (!Array.isArray(data)) return []
    return data
  } catch {
    return []
  }
}

function persistConversations(conversations: Conversation[]) {
  if (typeof window === 'undefined') return
  try {
    // Cap at 50 conversations to avoid blowing localStorage quota
    const toStore = conversations.slice(0, 50)
    localStorage.setItem(CONVERSATIONS_STORAGE_KEY, JSON.stringify(toStore))
  } catch (e) {
    // If quota exceeded, try storing fewer conversations
    try {
      const toStore = conversations.slice(0, 10)
      localStorage.setItem(CONVERSATIONS_STORAGE_KEY, JSON.stringify(toStore))
    } catch {}
  }
}

// ─── Persistent token storage (per-device, per-month) ──────────────────────

function getDeviceId(): string {
  if (typeof window === 'undefined') return 'server'
  try {
    let id = localStorage.getItem('trident_device_id')
    if (!id) {
      id = 'dev_' + Math.random().toString(36).slice(2) + Date.now().toString(36)
      localStorage.setItem('trident_device_id', id)
    }
    return id
  } catch {
    return 'fallback'
  }
}

function getTokenMonthKey(): string {
  const now = new Date()
  return `trident_tokens_${now.getFullYear()}_${String(now.getMonth() + 1).padStart(2, '0')}`
}

function loadPersistedTokens(): { used: number; limit: number } {
  if (typeof window === 'undefined') return { used: 0, limit: 100000 }
  try {
    const key = getTokenMonthKey()
    const raw = localStorage.getItem(key)
    if (raw) {
      const data = JSON.parse(raw)
      return { used: data.u || 0, limit: data.l || 100000 }
    }
  } catch {}
  return { used: 0, limit: 100000 }
}

function persistTokens(used: number, limit: number) {
  if (typeof window === 'undefined') return
  try {
    const key = getTokenMonthKey()
    localStorage.setItem(key, JSON.stringify({ u: used, l: limit, d: getDeviceId() }))
  } catch {}
}

function loadThinkingLevel(): number {
  if (typeof window === 'undefined') return 0
  try {
    const v = localStorage.getItem('trident_thinking')
    return v ? Math.min(100, Math.max(0, Number(v))) : 0
  } catch { return 0 }
}

function loadModelChoice(): 'normal' | 'tritos' {
  if (typeof window === 'undefined') return 'normal'
  try {
    const v = localStorage.getItem('trident_model')
    return v === 'tritos' ? 'tritos' : 'normal'
  } catch { return 'normal' }
}

function loadNormalScale(): NormalScale {
  if (typeof window === 'undefined') return 'standard'
  try {
    const v = localStorage.getItem('trident_normal_scale')
    return (['draft', 'standard', 'extended', 'ultra'] as const).includes(v as NormalScale) ? (v as NormalScale) : 'standard'
  } catch { return 'standard' }
}

function loadTritosScale(): TritosScale {
  if (typeof window === 'undefined') return 'standard'
  try {
    const v = localStorage.getItem('trident_tritos_scale')
    return (['standard', 'extended', 'ultra'] as const).includes(v as TritosScale) ? (v as TritosScale) : 'standard'
  } catch { return 'standard' }
}

// ─── Model + scale labels ───────────────────────────────────────────────────
// Normal and Tritos are separate top-level models, each independently
// scalable. Tritos is TridentAI's skeptical, quality-obsessed model — it
// always runs PromptForge + a specialist pass + a playtest/bug-finder, and
// its scale (Standard/Extended/Ultra) controls how many fix passes and how
// thorough the playtest is. Normal's scale (Draft/Standard/Extended/Ultra)
// controls prompt depth, token budget, and how many QA fix passes run.

export type NormalScale = 'draft' | 'standard' | 'extended' | 'ultra'
export type TritosScale = 'standard' | 'extended' | 'ultra'

export function getNormalScaleLabel(scale: NormalScale): string {
  return { draft: 'Draft', standard: 'Standard', extended: 'Extended', ultra: 'Ultra' }[scale]
}

export function getTritosScaleLabel(scale: TritosScale): string {
  return { standard: 'Standard', extended: 'Extended', ultra: 'Ultra' }[scale]
}

export function getThinkingLabel(level: number): string {
  if (level < 15) return 'Draft'
  if (level < 75) return 'Standard'
  return 'Tritos'
}

export function getThinkingColor(level: number): string {
  if (level < 15) return 'text-neutral-500'
  if (level < 75) return 'text-blue-400'
  return 'text-amber-300'
}

interface AppState {
  view: View
  setView: (view: View) => void
  conversations: Conversation[]
  activeConversationId: string | null
  createConversation: () => string
  addMessage: (convId: string, message: Message) => void
  setActiveConversation: (id: string | null) => void
  renameConversation: (id: string, title: string) => void
  deleteConversation: (id: string) => void
  /** Removes a message and everything after it in that conversation — used
   * to regenerate a response (drop the old assistant reply, resend the same
   * user turn). */
  truncateMessagesFrom: (convId: string, messageId: string) => void
  isGenerating: boolean
  setIsGenerating: (v: boolean) => void
  /** Current progress stage during AI generation (for live progress stream) */
  progressStage: string | null
  setProgressStage: (v: string | null) => void
  /** Progress percentage (0-100) during AI generation */
  progressPercent: number
  setProgressPercent: (v: number) => void
  /** Whether web search is being performed */
  isSearching: boolean
  setIsSearching: (v: boolean) => void
  // ─── Live reasoning + answer stream (v16.3) ──────────────────────────────
  // liveThinking accumulates the model's reasoning text as it streams in; it
  // powers the collapsible "Thinking" panel shown during generation. Cleared
  // when generation ends.
  liveThinking: string
  setLiveThinking: (v: string) => void
  appendLiveThinking: (chunk: string) => void
  // The id of the assistant message currently receiving streamed answer
  // chunks (or null when no message is streaming). Lets the polling loop route
  // 'answer' events to the correct in-place message update.
  liveAnswerMessageId: string | null
  setLiveAnswerMessageId: (v: string | null) => void
  /** Append a streamed answer chunk to a specific message's content. */
  appendLiveAnswer: (convId: string, messageId: string, chunk: string) => void
  activeAgent: string | null
  setActiveAgent: (agent: string | null) => void
  tokensUsed: number
  tokenLimit: number
  addTokens: (n: number) => void
  sidebarOpen: boolean
  setSidebarOpen: (v: boolean) => void
  thinkingLevel: number
  setThinkingLevel: (v: number) => void
  modelChoice: 'normal' | 'tritos'
  setModelChoice: (v: 'normal' | 'tritos') => void
  normalScale: NormalScale
  setNormalScale: (v: NormalScale) => void
  tritosScale: TritosScale
  setTritosScale: (v: TritosScale) => void
}

const persisted = loadPersistedTokens()

export const useAppStore = create<AppState>((set, get) => ({
  view: 'landing',
  setView: (view) => set({ view }),
  conversations: loadPersistedConversations(),
  activeConversationId: null,
  createConversation: () => {
    const id = `conv-${Date.now()}`
    const conv: Conversation = {
      id,
      title: 'New Chat',
      messages: [],
      createdAt: Date.now(),
    }
    set((s) => {
      const updated = [conv, ...s.conversations]
      persistConversations(updated)
      return {
        conversations: updated,
        activeConversationId: id,
        view: 'chat',
      }
    })
    return id
  },
  addMessage: (convId, message) => {
    set((s) => {
      const updated = s.conversations.map((c) =>
        c.id === convId
          ? {
              ...c,
              messages: [...c.messages, message],
              title: c.messages.length === 0 && message.role === 'user'
                ? message.content.slice(0, 40) + (message.content.length > 40 ? '...' : '')
                : c.title,
            }
          : c
      )
      persistConversations(updated)
      return { conversations: updated }
    })
  },
  setActiveConversation: (id) => set({ activeConversationId: id, view: 'chat' }),
  // ─── Live answer streaming: append a chunk to a message's content in place.
  // Used by the /api/stream polling loop to render the final response
  // token-by-token into a placeholder assistant message.
  appendLiveAnswer: (convId, messageId, chunk) => {
    if (!chunk) return
    set((s) => {
      const updated = s.conversations.map((c) => {
        if (c.id !== convId) return c
        return {
          ...c,
          messages: c.messages.map((m) =>
            m.id === messageId ? { ...m, content: m.content + chunk, streaming: true } : m
          ),
        }
      })
      // Note: deliberately NOT persisting on every chunk — streaming chunks
      // arrive many times per second and would hammer localStorage. The final
      // message is persisted when the completed ChatResult replaces it.
      return { conversations: updated }
    })
  },
  renameConversation: (id, title) => {
    const trimmed = title.trim()
    if (!trimmed) return
    set((s) => {
      const updated = s.conversations.map((c) =>
        c.id === id ? { ...c, title: trimmed.slice(0, 80) } : c
      )
      persistConversations(updated)
      return { conversations: updated }
    })
  },
  deleteConversation: (id) => {
    set((s) => {
      const updated = s.conversations.filter((c) => c.id !== id)
      persistConversations(updated)
      const wasActive = s.activeConversationId === id
      return {
        conversations: updated,
        activeConversationId: wasActive ? null : s.activeConversationId,
        view: wasActive ? 'landing' : s.view,
      }
    })
  },
  truncateMessagesFrom: (convId, messageId) => {
    set((s) => {
      const updated = s.conversations.map((c) => {
        if (c.id !== convId) return c
        const idx = c.messages.findIndex((m) => m.id === messageId)
        if (idx === -1) return c
        return { ...c, messages: c.messages.slice(0, idx) }
      })
      persistConversations(updated)
      return { conversations: updated }
    })
  },
  isGenerating: false,
  setIsGenerating: (v) => set({ isGenerating: v }),
  progressStage: null,
  setProgressStage: (v) => set({ progressStage: v }),
  progressPercent: 0,
  setProgressPercent: (v) => set({ progressPercent: v }),
  isSearching: false,
  setIsSearching: (v) => set({ isSearching: v }),
  // ─── Live reasoning + answer stream state (v16.3) ───────────────────────
  liveThinking: '',
  setLiveThinking: (v) => set({ liveThinking: v }),
  appendLiveThinking: (chunk) => {
    if (!chunk) return
    set((s) => ({ liveThinking: s.liveThinking + chunk }))
  },
  liveAnswerMessageId: null,
  setLiveAnswerMessageId: (v) => set({ liveAnswerMessageId: v }),
  activeAgent: null,
  setActiveAgent: (agent) => set({ activeAgent: agent }),
  tokensUsed: persisted.used,
  tokenLimit: persisted.limit,
  addTokens: (n) => {
    const newUsed = Math.round(get().tokensUsed + n)
    const limit = get().tokenLimit
    set({ tokensUsed: newUsed })
    persistTokens(newUsed, limit)
  },
  sidebarOpen: false,
  setSidebarOpen: (v) => set({ sidebarOpen: v }),
  thinkingLevel: loadThinkingLevel(),
  setThinkingLevel: (v) => {
    const clamped = Math.min(100, Math.max(0, v))
    set({ thinkingLevel: clamped })
    if (typeof window !== 'undefined') {
      try { localStorage.setItem('trident_thinking', String(clamped)) } catch {}
    }
  },
  modelChoice: loadModelChoice(),
  setModelChoice: (v) => {
    set({ modelChoice: v })
    if (typeof window !== 'undefined') {
      try { localStorage.setItem('trident_model', v) } catch {}
    }
  },
  normalScale: loadNormalScale(),
  setNormalScale: (v) => {
    set({ normalScale: v })
    if (typeof window !== 'undefined') {
      try { localStorage.setItem('trident_normal_scale', v) } catch {}
    }
  },
  tritosScale: loadTritosScale(),
  setTritosScale: (v) => {
    set({ tritosScale: v })
    if (typeof window !== 'undefined') {
      try { localStorage.setItem('trident_tritos_scale', v) } catch {}
    }
  },
}))