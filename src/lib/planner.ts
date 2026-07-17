// ─── Chain-of-Thought Planner ───────────────────────────────────────────────
// Forces the model to PLAN the architecture before writing any code.
// This prevents the "start coding immediately and hope it works" pattern
// that produces broken output.
//
// HOW IT WORKS:
//   1. Before the specialist generates code, the planner receives the request
//   2. Planner outputs a structured plan: systems, files, functions, key variables
//   3. Specialist receives: "Here's your plan. Now implement it."
//
// This is why Devin and Cursor Composer plan before coding — it reduces
// logic errors by 30-50%.

import { callOpenRouter, isOpenRouterConfigured, OPENROUTER_REVIEWER_MODEL } from './openrouter'
import { detectGameType, getGameTypeRequirements } from './game-prompts'
import { getRelevantPatterns, shouldInjectPatterns } from './rag-library'

// NOTE: don't hardcode a `:free` slug literal here — free models get
// retired by OpenRouter periodically. OPENROUTER_REVIEWER_MODEL already
// resolves to a live default and callOpenRouter() auto-fails-over through
// FREE_MODEL_CHAIN if it turns out to be dead. See openrouter.ts.
const PLANNER_MODEL = process.env.TRIDENT_PLANNER_MODEL || OPENROUTER_REVIEWER_MODEL

const PLANNER_SYSTEM = `You are a game architecture planner. Given a game request, you produce a CONCISE technical plan that the coder will follow.

OUTPUT FORMAT (mandatory, keep it SHORT — max 30 lines):
<plan>
GAME TYPE: [platformer/shooter/puzzle/etc.]

SYSTEMS TO IMPLEMENT:
1. [System name] — [one-line description] — [key variables]
2. [System name] — [one-line description] — [key variables]
3. ...

KEY VARIABLES:
- player = { x, y, w, h, vx, vy, ... }
- enemies = [array of { x, y, ... }]
- [other key state]

RENDERING APPROACH:
- Canvas 2D, single file, [resolution]
- [visual style notes]

CRITICAL DETAILS:
- [1-3 things the coder MUST get right: controls, collision, game feel, etc.]
</plan>

No code. No explanation. Just the plan inside <plan> tags. Be specific about variable names and structure — the coder will use these exactly.`

export interface Plan {
  planText: string
  gameType: string
  detectedType: string
}

/**
 * Generate a technical plan for the game before coding begins.
 * Uses a fast model (gpt-oss-20b via Groq, or OpenRouter fallback).
 *
 * Falls back gracefully — if the planner fails, returns empty plan and
 * the specialist proceeds without a plan (same as the old behavior).
 */
export async function generatePlan(
  userMessage: string,
  servers: { id: string; name: string; key: string }[],
): Promise<Plan> {
  const gameType = detectGameType(userMessage)
  const requirements = getGameTypeRequirements(gameType)

  // Build the planner prompt with RAG patterns + game-type requirements
  let plannerUserMsg = `USER REQUEST:\n${userMessage}\n`

  if (shouldInjectPatterns(userMessage)) {
    const patterns = getRelevantPatterns(userMessage, 3) // fewer patterns for planner (saves tokens)
    plannerUserMsg += `\n${patterns}\n`
  }

  if (requirements) {
    plannerUserMsg += `\n${requirements}\n`
  }

  plannerUserMsg += `\nProduce a concise technical plan for this game. The coder will follow your plan exactly.`

  // Try OpenRouter first (planner is lightweight, doesn't need Groq's budget)
  if (isOpenRouterConfigured()) {
    try {
      const result = await callOpenRouter(
        PLANNER_MODEL,
        [
          { role: 'system', content: PLANNER_SYSTEM },
          { role: 'user', content: plannerUserMsg },
        ],
        { temperature: 0.3, maxTokens: 800, topP: 0.85, timeoutMs: 15000 },
      )
      return {
        planText: extractPlan(result),
        gameType,
        detectedType: gameType,
      }
    } catch (e) {
      console.warn('[Planner] OpenRouter failed, trying Groq:', e instanceof Error ? e.message : e)
    }
  }

  // Fallback: try Groq
  const GROQ_API = 'https://api.groq.com/openai/v1/chat/completions'
  const GROQ_PLANNER_MODEL = 'openai/gpt-oss-20b'

  for (const server of servers) {
    try {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), 15000)
      const res = await fetch(GROQ_API, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Authorization': `Bearer ${server.key}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: GROQ_PLANNER_MODEL,
          messages: [
            { role: 'system', content: PLANNER_SYSTEM },
            { role: 'user', content: plannerUserMsg },
          ],
          temperature: 0.3,
          max_tokens: 800,
          top_p: 0.85,
        }),
      }).finally(() => clearTimeout(timeout))

      if (!res.ok) continue
      const data = await res.json()
      const result = data.choices?.[0]?.message?.content?.trim() || ''
      return {
        planText: extractPlan(result),
        gameType,
        detectedType: gameType,
      }
    } catch {
      continue
    }
  }

  // All planners failed — return empty plan (non-fatal)
  console.warn('[Planner] All planner backends failed, proceeding without plan')
  return { planText: '', gameType, detectedType: gameType }
}

/**
 * Extract the plan text from the model's response.
 * Looks for <plan>...</plan> tags. Falls back to raw text.
 */
function extractPlan(raw: string): string {
  const match = raw.match(/<plan>\s*([\s\S]*?)\s*<\/plan>/i)
  if (match) return match[1].trim()
  return raw.trim()
}

/**
 * Format the plan for injection into the specialist's context.
 * Returns empty string if no plan was generated.
 */
export function formatPlanForContext(plan: Plan): string {
  if (!plan.planText) return ''
  return `\n[ARCHITECTURE PLAN — follow this structure exactly when implementing]\n${plan.planText}\n`
}
