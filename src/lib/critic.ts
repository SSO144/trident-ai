// ─── Multi-Pass Critique ────────────────────────────────────────────────────
// Before fixing, force the model to explicitly LIST what's wrong.
// Then feed those specific issues to the fix pass as targeted instructions.
//
// HOW IT WORKS:
//   1. Specialist generates code
//   2. JSDOM test runs (existing) — catches runtime errors
//   3. LLM playtester runs (existing) — catches logic bugs
//   4. NEW: Critic explicitly lists issues: "1. Player can double jump.
//      2. No collision with platforms. 3. Score doesn't update."
//   5. Fix pass receives the critique → fixes those exact issues
//
// This is more effective than the existing fix pass because the critic
// produces structured, specific issues instead of vague "fix the bugs" prompts.

import { callOpenRouter, isOpenRouterConfigured, OPENROUTER_REVIEWER_MODEL } from './openrouter'

// NOTE: don't hardcode a `:free` slug literal here — free models get
// retired by OpenRouter periodically. OPENROUTER_REVIEWER_MODEL already
// resolves to a live default and callOpenRouter() auto-fails-over through
// FREE_MODEL_CHAIN if it turns out to be dead. See openrouter.ts.
const CRITIC_MODEL = process.env.TRIDENT_CRITIC_MODEL || OPENROUTER_REVIEWER_MODEL

const CRITIC_SYSTEM = `You are a senior game developer reviewing code. Your job is to find SPECIFIC, ACTIONABLE issues that would prevent the game from working correctly or feeling good.

Look for:
1. Runtime errors (undefined variables, null references, missing functions)
2. Logic bugs (double jump, infinite loops, wrong collision detection)
3. Missing features the user explicitly requested
4. Game feel issues (no acceleration, instant teleport movement, no juice)
5. Missing controls (WASD not handled, Space not handled)
6. Visual issues (flat backgrounds, no gradient, entities are single rectangles)

OUTPUT FORMAT (mandatory):
<critique>
1. [Specific issue] — [How to fix it]
2. [Specific issue] — [How to fix it]
3. [Specific issue] — [How to fix it]
</critique>

Rules:
- Maximum 7 issues (focus on the most critical)
- Each issue must be ONE sentence + ONE sentence fix
- Be SPECIFIC: "Line 42: player.vy is never reset to 0 on landing" not "physics is broken"
- If the code is genuinely good and works, output: <critique>No critical issues found.</critique>
- Do NOT suggest style changes or optimizations — only things that BREAK or significantly DEGRADE the game`

export interface Critique {
  issues: { issue: string; fix: string }[]
  raw: string
}

/**
 * Run a critique pass on generated code.
 * Returns a list of specific, actionable issues.
 *
 * Falls back gracefully — if the critic fails, returns empty issues.
 */
export async function critiqueCode(
  userMessage: string,
  generatedContent: string,
  servers: { id: string; name: string; key: string }[],
): Promise<Critique> {
  // Strip pipeline markers
  const cleanContent = generatedContent
    .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
    .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
    .trim()
    .slice(0, 8000) // limit context size

  const userContent = `USER'S ORIGINAL REQUEST:\n"""\n${userMessage.slice(0, 1000)}\n"""\n\nCODE TO REVIEW:\n"""\n${cleanContent}\n"""\n\nList the most critical issues that would prevent this from working or feeling good. Max 7 issues.`

  // Try OpenRouter
  if (isOpenRouterConfigured()) {
    try {
      const result = await callOpenRouter(
        CRITIC_MODEL,
        [
          { role: 'system', content: CRITIC_SYSTEM },
          { role: 'user', content: userContent },
        ],
        { temperature: 0.2, maxTokens: 600, topP: 0.8, timeoutMs: 15000 },
      )
      return parseCritique(result)
    } catch (e) {
      console.warn('[Critic] OpenRouter failed:', e instanceof Error ? e.message : e)
    }
  }

  // Fallback: Groq
  const GROQ_API = 'https://api.groq.com/openai/v1/chat/completions'
  const GROQ_MODEL = 'openai/gpt-oss-20b'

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
          model: GROQ_MODEL,
          messages: [
            { role: 'system', content: CRITIC_SYSTEM },
            { role: 'user', content: userContent },
          ],
          temperature: 0.2,
          max_tokens: 600,
          top_p: 0.8,
        }),
      }).finally(() => clearTimeout(timeout))

      if (!res.ok) continue
      const data = await res.json()
      const result = data.choices?.[0]?.message?.content?.trim() || ''
      return parseCritique(result)
    } catch {
      continue
    }
  }

  return { issues: [], raw: '' }
}

/**
 * Parse the critic's response into structured issues.
 */
function parseCritique(raw: string): Critique {
  const blockMatch = raw.match(/<critique>\s*([\s\S]*?)\s*<\/critique>/i)
  const block = blockMatch ? blockMatch[1] : raw

  // Check for "no issues" response
  if (/no (critical )?issues/i.test(block)) {
    return { issues: [], raw }
  }

  // Parse numbered issues
  const issues: { issue: string; fix: string }[] = []
  const lines = block.split('\n').filter(l => l.trim())

  for (const line of lines) {
    // Match patterns like "1. Issue — Fix" or "1. Issue - Fix" or "1. Issue: Fix"
    const match = line.match(/^\d+\.\s*(.+?)[\—\-:]\s*(.+)$/)
    if (match) {
      issues.push({ issue: match[1].trim(), fix: match[2].trim() })
    } else {
      // Single-line issue without a fix
      const simpleMatch = line.match(/^\d+\.\s*(.+)$/)
      if (simpleMatch && simpleMatch[1].trim().length > 5) {
        issues.push({ issue: simpleMatch[1].trim(), fix: 'Fix this issue.' })
      }
    }
  }

  return { issues: issues.slice(0, 7), raw }
}

/**
 * Format the critique for the fix-pass prompt.
 * Returns a user message that lists the issues and asks for fixes.
 */
export function formatCritiqueForFixPrompt(critique: Critique): string {
  if (critique.issues.length === 0) return ''

  const issueLines = critique.issues.map((iss, i) =>
    `${i + 1}. ISSUE: ${iss.issue}\n   FIX: ${iss.fix}`
  ).join('\n')

  return `CODE REVIEW found ${critique.issues.length} specific issue(s) in your previous output:

${issueLines}

Fix ALL listed issues. Preserve everything that was correct. Apply the minimum change needed to fix each issue. Output the COMPLETE revised response with all pipeline markers (<<TRIDENT_CONTEXT>>, <<TRIDENT_CHECK>>) and all files intact.

The code will be tested again. Verify your fixes actually resolve the issues.`
}
