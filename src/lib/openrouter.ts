// ─── OpenRouter client ──────────────────────────────────────────────────────
// Used for auxiliary tasks (PromptForge prompt-upgrading, code review / bug
// finding) so Groq's scarce, shared org-wide TPM budget stays free for actual
// code generation on the specialist model. Also used as an emergency fallback
// backend when Groq is fully rate-limited and the user opts to switch.
//
// Env vars:
//   OPENROUTER_API_KEY             (required — get one at openrouter.ai/keys)
//   OPENROUTER_PROMPTFORGE_MODEL   (default: poolside/laguna-m.1:free)
//   OPENROUTER_REVIEWER_MODEL      (default: poolside/laguna-m.1:free)
//   OPENROUTER_FALLBACK_MODEL      (default: poolside/laguna-m.1:free)
//   OPENROUTER_SITE_URL            (optional — sent as HTTP-Referer, cosmetic)
//
// NOTE ON FREE MODEL CHURN (read before "fixing" a 404 by hand again):
//   OpenRouter's `:free` model roster rotates constantly — providers retire
//   free slugs (sometimes with a redirect hint like "use X instead",
//   sometimes with a flat 404), get rate-limited org-wide, or get replaced
//   by a newer free release. `openai/gpt-oss-120b:free` (the previous
//   default here) was retired and started 404ing with "paid version
//   available now" — that's exactly what broke Standard/Extended/Ultra.
//   Because this WILL happen again, callOpenRouter() below tries a short
//   ordered list of known-free models instead of a single hardcoded slug,
//   so one provider retiring a model doesn't take the whole app down. If
//   every model in FREE_MODEL_CHAIN is dead, check openrouter.ai/models
//   (filter: price = free) for current slugs and update the list below.

const OPENROUTER_API = 'https://openrouter.ai/api/v1/chat/completions'

// Ordered fallback chain of currently-free (as of July 2026) OpenRouter
// models, tried in order until one succeeds. First entry is env-overridable;
// the rest are a safety net against that specific model rotating out.
const FREE_MODEL_CHAIN = [
  'poolside/laguna-m.1:free',                // flagship free coding-agent model, 262K ctx
  'cohere/north-mini-code:free',              // agentic coding model, 256K ctx
  'poolside/laguna-xs-2.1:free',              // smaller/faster coding agent, 262K ctx
  'nvidia/nemotron-3-ultra-550b-a55b:free',   // general frontier-reasoning fallback
]

// Defaults point at the current best free coding-agent model on OpenRouter.
// Override per-deployment via env vars if you want to pin a specific model —
// but see FREE_MODEL_CHAIN above for the automatic-retry behavior.
export const OPENROUTER_PROMPTFORGE_MODEL =
  process.env.OPENROUTER_PROMPTFORGE_MODEL || FREE_MODEL_CHAIN[0]
export const OPENROUTER_REVIEWER_MODEL =
  process.env.OPENROUTER_REVIEWER_MODEL || FREE_MODEL_CHAIN[0]
// Used when Groq is rate-limited — needs to be genuinely strong, not a cheap
// one, since it's standing in for the specialist generation itself.
export const OPENROUTER_FALLBACK_MODEL =
  process.env.OPENROUTER_FALLBACK_MODEL || FREE_MODEL_CHAIN[0]

export function isOpenRouterConfigured(): boolean {
  const key = process.env.OPENROUTER_API_KEY
  return !!(key && key.trim())
}

/** True if the error looks like OpenRouter telling us this specific model
 * slug is gone/retired/paid-only, as opposed to a transient error. Those
 * are worth trying the next model in the chain for. */
function isModelUnavailableError(errMsg: string): boolean {
  const lower = errMsg.toLowerCase()
  return (
    lower.includes('404') ||
    lower.includes('unavailable for free') ||
    lower.includes('is not a valid model') ||
    lower.includes('model_not_found') ||
    lower.includes('no endpoints found')
  )
}

async function callOpenRouterOnce(
  model: string,
  messages: { role: string; content: string }[],
  apiKey: string,
  opts: { temperature?: number; maxTokens?: number; topP?: number; timeoutMs?: number },
): Promise<string> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? 30000)

  const res = await fetch(OPENROUTER_API, {
    method: 'POST',
    signal: controller.signal,
    headers: {
      'Authorization': `Bearer ${apiKey.trim()}`,
      'Content-Type': 'application/json',
      // OpenRouter uses these for attribution on their leaderboard — optional,
      // doesn't affect functionality if left as defaults.
      'HTTP-Referer': process.env.OPENROUTER_SITE_URL || 'https://tridentai.app',
      'X-Title': 'TridentAI',
    },
    body: JSON.stringify({
      model,
      messages,
      temperature: opts.temperature ?? 0.4,
      max_tokens: opts.maxTokens ?? 800,
      top_p: opts.topP ?? 0.9,
    }),
  }).finally(() => clearTimeout(timeout))

  if (!res.ok) {
    const errText = await res.text().catch(() => res.statusText)
    throw new Error(`OpenRouter error: ${res.status} ${errText}`)
  }

  const data = await res.json()
  let content = data.choices?.[0]?.message?.content?.trim()
  if (!content) {
    throw new Error('OpenRouter returned an empty response')
  }
  // DeepSeek/R1-style models emit <think>...</think> blocks. Strip them so
  // downstream parsers see clean output. For non-reasoning models this is a no-op.
  content = content.replace(/<think>[\s\S]*?<\/think>\s*/gi, '').trim()
  if (!content) {
    throw new Error('OpenRouter returned an empty response after stripping think blocks')
  }
  return content
}

export async function callOpenRouter(
  model: string,
  messages: { role: string; content: string }[],
  opts: { temperature?: number; maxTokens?: number; topP?: number; timeoutMs?: number } = {},
): Promise<string> {
  const apiKey = process.env.OPENROUTER_API_KEY
  if (!apiKey || !apiKey.trim()) {
    throw new Error('OpenRouter is not configured (missing OPENROUTER_API_KEY env var)')
  }

  // Try the requested model first, then fall through FREE_MODEL_CHAIN if it
  // turns out to have been retired — so a single provider pulling a free
  // slug doesn't take the whole app down.
  const candidates = [model, ...FREE_MODEL_CHAIN.filter((m) => m !== model)]

  let lastErr: unknown
  for (let i = 0; i < candidates.length; i++) {
    try {
      return await callOpenRouterOnce(candidates[i], messages, apiKey, opts)
    } catch (e) {
      lastErr = e
      const errMsg = e instanceof Error ? e.message : String(e)
      const isLast = i === candidates.length - 1
      if (!isLast) {
        console.warn(`[OpenRouter] ${candidates[i]} failed, trying next free model:`, errMsg)
        continue
      }
      // Out of candidates — surface the last error, but make model-retirement
      // errors readable instead of a raw JSON blob.
      if (isModelUnavailableError(errMsg)) {
        throw new Error(
          'All configured free OpenRouter models are currently unavailable. OpenRouter periodically retires free model slugs — please check openrouter.ai/models for current free options and update FREE_MODEL_CHAIN in src/lib/openrouter.ts.',
        )
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('All OpenRouter free models failed')
}
