// ─── OpenRouter client ──────────────────────────────────────────────────────
// Used for auxiliary tasks (PromptForge prompt-upgrading, code review / bug
// finding) so Groq's scarce, shared org-wide TPM budget stays free for actual
// code generation on the specialist model. Also used as an emergency fallback
// backend when Groq is fully rate-limited and the user opts to switch.
//
// Env vars:
//   OPENROUTER_API_KEY             (required — get one at openrouter.ai/keys)
//   OPENROUTER_PROMPTFORGE_MODEL   (default: mistralai/mistral-7b-instruct)
//   OPENROUTER_REVIEWER_MODEL      (default: qwen/qwen-2.5-72b-instruct)
//   OPENROUTER_FALLBACK_MODEL      (default: meta-llama/llama-3.1-70b-instruct)
//   OPENROUTER_SITE_URL            (optional — sent as HTTP-Referer, cosmetic)

const OPENROUTER_API = 'https://openrouter.ai/api/v1/chat/completions'

// v0.6: Updated free model routes. DeepSeek free routes were removed from
// OpenRouter, so we switched to:
//   - Qwen3 Coder (free, 1M context, purpose-built for code) for specialist
//   - GPT-OSS-120B (free, 131K context, strong reasoning) for reviewer
//   - Llama 3.3 70B (free, 131K context) as fallback
// Override per-deployment via env vars if you want to swap to a different model.
export const OPENROUTER_PROMPTFORGE_MODEL =
  process.env.OPENROUTER_PROMPTFORGE_MODEL || 'qwen/qwen3-coder:free'
export const OPENROUTER_REVIEWER_MODEL =
  process.env.OPENROUTER_REVIEWER_MODEL || 'openai/gpt-oss-120b:free'
// Used when Groq is rate-limited — needs to be genuinely strong since it's
// standing in for the specialist generation itself.
export const OPENROUTER_FALLBACK_MODEL =
  process.env.OPENROUTER_FALLBACK_MODEL || 'meta-llama/llama-3.3-70b-instruct:free'

export function isOpenRouterConfigured(): boolean {
  const key = process.env.OPENROUTER_API_KEY
  return !!(key && key.trim())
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
  // DeepSeek R1 emits <think>...</think> blocks. Strip them so downstream
  // parsers see clean output. For non-reasoning models this is a no-op.
  content = content.replace(/<think>[\s\S]*?<\/think>\s*/gi, '').trim()
  if (!content) {
    throw new Error('OpenRouter returned an empty response after stripping think blocks')
  }
  return content
}
