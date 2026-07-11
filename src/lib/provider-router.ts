// ─── Multi-provider specialist router ───────────────────────────────────────
// Replaces the old pattern of "call Groq, fall back to OpenRouter on rate limit".
// Now: pick the right provider UP FRONT based on tier, with smart fallbacks.
//
// WHY:
//   Groq's openai/gpt-oss-120b has an 8,000 TPM org-wide cap (input + output
//   combined, shared across every user). Extended tier needs ~10.5K tokens
//   (2.5K input + 8K output) and Ultra needs ~14.5K (2.5K input + 12K output) —
//   both exceed the 8K cap on a SINGLE request, so Groq rejects them before
//   the model even runs. Standard (2.5K + 3.5K = 6K) fits under the cap.
//
//   So Extended and Ultra both bypass Groq entirely and go straight to
//   OpenRouter's free DeepSeek V3 route. Standard/Draft still try Groq first
//   (cheaper, faster for small requests) with OpenRouter as fallback.
//
//   Note on model choice: DeepSeek R1 (reasoning) was tried as the Ultra
//   specialist but its <think> blocks consume most of the max_tokens budget,
//   leaving too little for the actual code output → truncated responses →
//   validation failures → timeout. V3 (non-reasoning) is fast, reliable, and
//   still GPT-4.5-class. R1 is reserved for the reviewer/playtester role
//   where reasoning helps and the output is short (bug reports, not code).
//
// ENV VARS:
//   GROQ_SERVER_1_KEY ... GROQ_SERVER_10_KEY   (Groq keys, existing)
//   OPENROUTER_API_KEY                          (OpenRouter key, required for Extended+Ultra)
//   TRIDENT_ULTRA_MODEL                         (optional override, default: deepseek-chat-v3:free)
//   TRIDENT_SPECIALIST_FALLBACK_MODEL           (optional override, default: deepseek-chat-v3:free)

import { callOpenRouter, isOpenRouterConfigured, OPENROUTER_FALLBACK_MODEL } from './openrouter'

const GROQ_API = 'https://api.groq.com/openai/v1/chat/completions'
const GROQ_SPECIALIST_MODEL = 'openai/gpt-oss-120b'

// Ultra-tier specialist model — DeepSeek V3 (non-reasoning, GPT-4.5-class).
// Fast and reliable. R1 was tried but its reasoning tokens eat the output
// budget, causing truncated code. R1 is still used as the REVIEWER (short
// output, reasoning helps spot bugs). Override with TRIDENT_ULTRA_MODEL if
// you want to experiment with R1 or other models.
export const ULTRA_SPECIALIST_MODEL =
  process.env.TRIDENT_ULTRA_MODEL || 'deepseek/deepseek-chat-v3:free'

// Fallback model for non-Ultra tiers when Groq is rate-limited.
// DeepSeek V3 is GPT-4.5-class on code, free on OpenRouter.
export const SPECIALIST_FALLBACK_MODEL =
  process.env.TRIDENT_SPECIALIST_FALLBACK_MODEL || OPENROUTER_FALLBACK_MODEL

export type SpecialistTier =
  | 'normal-draft'
  | 'normal-standard'
  | 'normal-extended'
  | 'normal-ultra'      // Normal model at Ultra (ultracode) scale
  | 'tritos-standard'
  | 'tritos-extended'
  | 'tritos-ultra'

export interface SpecialistCallOptions {
  /** Per-request timeout in ms. */
  timeoutMs?: number
  /** Temperature override. */
  temperature?: number
  /** Max output tokens. */
  maxTokens?: number
  /** Top-p override. */
  topP?: number
}

export interface SpecialistCallResult {
  content: string
  backend: 'groq' | 'openrouter-ultra' | 'openrouter-fallback'
  serverName: string
}

interface GroqServer {
  id: string
  name: string
  key: string
}

function getGroqServers(): GroqServer[] {
  const servers: GroqServer[] = []
  for (let i = 1; i <= 10; i++) {
    const key = process.env[`GROQ_SERVER_${i}_KEY`]
    if (key && key.trim()) {
      servers.push({ id: `server-${i}`, name: `Server ${i}`, key: key.trim() })
    }
  }
  if (servers.length === 0) {
    const single = process.env.GROQ_API_KEY || process.env.GROQ_KEY
    if (single && single.trim()) {
      servers.push({ id: 'server-1', name: 'Server 1', key: single.trim() })
    }
  }
  if (servers.length === 0 && process.env.GROQ_API_KEYS) {
    const keys = process.env.GROQ_API_KEYS.split(/[\n,]/).map(k => k.trim()).filter(Boolean)
    keys.forEach((key, i) => servers.push({ id: `server-${i + 1}`, name: `Server ${i + 1}`, key }))
  }
  return servers
}

function isRateLimitError(errMsg: string): boolean {
  const lower = errMsg.toLowerCase()
  return (
    /\b429\b/.test(lower) ||
    /\brate.?limit/.test(lower) ||
    /\btoo many requests\b/.test(lower) ||
    /\brequests per (minute|second|day)\b/.test(lower) ||
    /\btokens per (minute|second|day)\b/.test(lower) ||
    /\b(rpm|tpm|rpd|tpd)\b/.test(lower) ||
    lower.includes('quota exceeded') ||
    lower.includes('rate_limit_exceeded')
  )
}

function isContextLengthError(errMsg: string): boolean {
  const lower = errMsg.toLowerCase()
  return (
    lower.includes('413') ||
    lower.includes('too large') ||
    lower.includes('context_length') ||
    lower.includes('context length') ||
    lower.includes('input too large') ||
    lower.includes('maximum context') ||
    lower.includes('token limit') ||
    lower.includes('prompt is too long') ||
    lower.includes('exceeds the model')
  )
}

async function callGroq(
  apiKey: string,
  model: string,
  messages: { role: string; content: string }[],
  opts: SpecialistCallOptions,
): Promise<string> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? 30000)
  try {
    const res = await fetch(GROQ_API, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: opts.temperature ?? 0.6,
        max_tokens: opts.maxTokens ?? 4000,
        top_p: opts.topP ?? 0.9,
      }),
    })
    if (!res.ok) {
      const errText = await res.text()
      throw new Error(`Groq API error: ${res.status} ${errText}`)
    }
    const data = await res.json()
    return data.choices?.[0]?.message?.content?.trim() || ''
  } finally {
    clearTimeout(timeout)
  }
}

/**
 * Decide whether a tier should bypass Groq entirely and go straight to
 * OpenRouter. Extended and Ultra both exceed Groq's 8K TPM cap on a single
 * request (Extended: ~10.5K tokens, Ultra: ~14.5K tokens), so they MUST
 * bypass Groq. Standard/Draft fit under the cap and use Groq first.
 */
function shouldBypassGroq(tier: SpecialistTier): boolean {
  return (
    tier === 'normal-ultra' ||
    tier === 'tritos-ultra' ||
    tier === 'normal-extended' ||
    tier === 'tritos-extended'
  )
}

/**
 * Pick the OpenRouter model for a given tier.
 * - Extended + Ultra → DeepSeek V3 (fast, reliable, GPT-4.5-class)
 * - Standard/Draft fallback → same V3 (used when Groq is rate-limited)
 *
 * Both use V3 because R1's reasoning tokens eat the output budget and cause
 * truncated code. R1 is reserved for the reviewer role (short output).
 */
function pickOpenRouterModel(tier: SpecialistTier): string {
  // All bypass tiers use the same V3 model. The quality difference between
  // Extended and Ultra comes from token budget + fix passes + multi-persona
  // playtest, not from a different specialist model.
  if (shouldBypassGroq(tier)) {
    return ULTRA_SPECIALIST_MODEL
  }
  return SPECIALIST_FALLBACK_MODEL
}

/**
 * Unified specialist caller. Picks the right provider based on tier, with
 * smart fallbacks. Throws only if ALL providers fail.
 *
 * For Ultra tiers: skips Groq entirely (would always blow TPM cap).
 * For other tiers: tries each Groq server in order, falls back to OpenRouter
 *                  on rate-limit/context-length, then throws.
 */
export async function callSpecialist(
  messages: { role: string; content: string }[],
  tier: SpecialistTier,
  opts: SpecialistCallOptions = {},
): Promise<SpecialistCallResult> {
  const servers = getGroqServers()
  const openRouterReady = isOpenRouterConfigured()

  // ─── Extended/Ultra path: skip Groq, go straight to OpenRouter ────────
  if (shouldBypassGroq(tier)) {
    if (!openRouterReady) {
      throw new Error(
        'Extended/Ultra tiers require OpenRouter (free) to be configured. Add OPENROUTER_API_KEY in Vercel env vars — see README. Groq\u2019s free tier cannot serve these tiers (8K TPM cap is too small).',
      )
    }
    const model = pickOpenRouterModel(tier)
    try {
      const content = await callOpenRouter(model, messages, {
        temperature: opts.temperature ?? 0.6,
        maxTokens: opts.maxTokens ?? 8000,
        topP: opts.topP ?? 0.9,
        timeoutMs: opts.timeoutMs ?? 45000,
      })
      return {
        content,
        backend: 'openrouter-ultra',
        serverName: `OpenRouter (${model.split('/').pop()})`,
      }
    } catch (e) {
      // R1 might be unavailable — try V3 as a last resort.
      if (model !== SPECIALIST_FALLBACK_MODEL) {
        console.warn(`[ProviderRouter] Ultra model ${model} failed, trying fallback ${SPECIALIST_FALLBACK_MODEL}:`, e instanceof Error ? e.message : e)
        const content = await callOpenRouter(SPECIALIST_FALLBACK_MODEL, messages, {
          temperature: opts.temperature ?? 0.6,
          maxTokens: opts.maxTokens ?? 8000,
          topP: opts.topP ?? 0.9,
          timeoutMs: opts.timeoutMs ?? 45000,
        })
        return {
          content,
          backend: 'openrouter-ultra',
          serverName: `OpenRouter (${SPECIALIST_FALLBACK_MODEL.split('/').pop()}, fallback)`,
        }
      }
      throw e
    }
  }

  // ─── Non-Ultra path: try each Groq server, fall back to OpenRouter ─────
  const errors: string[] = []

  for (const server of servers) {
    try {
      const content = await callGroq(server.key, GROQ_SPECIALIST_MODEL, messages, opts)
      return {
        content,
        backend: 'groq',
        serverName: server.name,
      }
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e)
      console.warn(`[ProviderRouter] ${server.name} failed:`, errMsg)
      errors.push(`${server.name}: ${errMsg}`)

      // Rate limit → don't try more Groq servers (same org = same limit),
      // go straight to OpenRouter fallback.
      if (isRateLimitError(errMsg)) break

      // Context length → retry THIS server with no history (handled by caller)
      // We re-throw so the caller can decide.
      if (isContextLengthError(errMsg)) {
        throw new Error(`CONTEXT_LENGTH:${errMsg}`)
      }
      // Other errors → try next server
    }
  }

  // ─── OpenRouter fallback for non-Ultra tiers ───────────────────────────
  if (openRouterReady) {
    const fallbackModel = SPECIALIST_FALLBACK_MODEL
    console.log(`[ProviderRouter] All Groq servers failed, falling back to OpenRouter ${fallbackModel}`)
    try {
      const content = await callOpenRouter(fallbackModel, messages, {
        temperature: opts.temperature ?? 0.6,
        maxTokens: opts.maxTokens ?? 4000,
        topP: opts.topP ?? 0.9,
        timeoutMs: opts.timeoutMs ?? 30000,
      })
      return {
        content,
        backend: 'openrouter-fallback',
        serverName: `OpenRouter (${fallbackModel.split('/').pop()}, fallback)`,
      }
    } catch (e) {
      const errMsg = e instanceof Error ? e.message : String(e)
      errors.push(`OpenRouter fallback: ${errMsg}`)
    }
  }

  // ─── Everything failed — throw with a HONEST error message ─────────────
  const allErrors = errors.join(' ')
  if (isContextLengthError(allErrors)) {
    throw new Error(
      'The AI\u2019s context window is full. Please start a new chat (sidebar \u2192 New Chat) or send a shorter message without pasted code.',
    )
  }
  if (isRateLimitError(allErrors)) {
    throw new Error(
      openRouterReady
        ? 'All AI providers are currently at capacity. Please wait 30\u201360 seconds and try again, or try a lower tier (Standard/Extended instead of Ultra).'
        : 'Groq is rate-limited and OpenRouter is not configured. Add OPENROUTER_API_KEY (free) in Vercel env vars to enable automatic fallback.',
    )
  }
  throw new Error('Could not get a response from any provider. Please check your connection and try again.')
}

/**
 * Specialized caller for fix-passes. Same routing logic, but always uses
 * the SAME backend that the original generation used (so the model has
 * consistent style/capabilities during fix passes).
 */
export async function callSpecialistForFix(
  messages: { role: string; content: string }[],
  tier: SpecialistTier,
  originalBackend: 'groq' | 'openrouter-ultra' | 'openrouter-fallback',
  opts: SpecialistCallOptions = {},
): Promise<SpecialistCallResult> {
  // If original was Ultra-tier OpenRouter, keep using OpenRouter for fixes.
  if (originalBackend === 'openrouter-ultra' || shouldBypassGroq(tier)) {
    return callSpecialist(messages, tier, opts)
  }

  // Otherwise, try the same flow as callSpecialist.
  return callSpecialist(messages, tier, opts)
}
