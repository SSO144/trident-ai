import { NextRequest, NextResponse } from 'next/server'
import { upgradePrompt } from '@/lib/prompt-upgrade'
import { detectSimpleMessage, isConversationalMessage, SIMPLE_PATH_SYSTEM, CONVERSATIONAL_SPECIALIST_SYSTEM } from '@/lib/simple-router'
import { testCode, buildTestFixPrompt } from '@/lib/test-agent'
import { buildRetrySystemPrompt } from '@/lib/retry-prompt'
import {
  TRITOS_SPECIALIST_PROMPT,
  upgradePromptTritos,
  playtestCode,
  buildTritosFixPrompt,
  stripPipelineMarkers as stripTritosPipelineMarkers,
  TRITOS_SCALE_CONFIG,
  type TritosScale,
} from '@/lib/tritos'
import { callOpenRouter, callOpenRouterStreamed, isOpenRouterConfigured, OPENROUTER_FALLBACK_MODEL, OPENROUTER_PROMPTFORGE_MODEL } from '@/lib/openrouter'
import { callSpecialist, callSpecialistForFix, type SpecialistTier } from '@/lib/provider-router'
import { detectFollowUp } from '@/lib/followup-detector'
import { buildFileContext, MODIFICATION_MODE_PROMPT, type ProjectFile } from '@/lib/context-builder'
import { auth } from '@/auth'
import { getRelevantPatterns, shouldInjectPatterns } from '@/lib/rag-library'
import { detectGameType, getGameTypeRequirements, getGameTypeDisplayName } from '@/lib/game-prompts'
import { generatePlan, formatPlanForContext, type Plan } from '@/lib/planner'
import { critiqueCode, formatCritiqueForFixPrompt } from '@/lib/critic'
import { getVisualQualityMandate } from '@/lib/visual-mandate'
import { getOrCreateUser } from '@/lib/auth-helpers'
import { createProgressEntry, addProgressEvent, markProgressComplete, addThinkingChunk, addAnswerChunk } from '@/lib/progress-store'
import { parseSseStream, ThinkParser, getContentDelta, getReasoningDelta } from '@/lib/stream-parse'

// ─── TridentAI server-side chat engine ──────────────────────────────────────
// All Groq API calls happen here, server-side, using secret keys read from
// environment variables. Nothing in this file is ever sent to the browser.
//
// Required env vars (set in Vercel → Project → Settings → Environment Variables):
//   GROQ_SERVER_1_KEY ... GROQ_SERVER_10_KEY   (one per load-balanced server)
// At minimum, set GROQ_SERVER_1_KEY — any slots left unset are skipped.

export const maxDuration = 60

const GROQ_API = 'https://api.groq.com/openai/v1/chat/completions'
// llama-3.1-8b-instant and llama-3.3-70b-versatile are deprecated by Groq
// (shutdown 08/16/26) — using their recommended replacements instead.
// See https://console.groq.com/docs/deprecations
const CONDUCTOR_MODEL = 'openai/gpt-oss-20b'
const SPECIALIST_MODEL = 'openai/gpt-oss-120b'

// ─── Context budget guard ───────────────────────────────────────────────────
// CONFIRMED from Groq's own Organization Limits page (console.groq.com/settings/limits):
// openai/gpt-oss-120b = 30 RPM, 8,000 TPM, 1,000 RPD, 200,000 TPD.
// That 8,000 TPM is INPUT + OUTPUT COMBINED, and it's shared across the WHOLE
// organization (every user, every request), not per API key and not per user.
// The old 16,000-token input cap alone could exceed the entire per-minute
// budget before a single output token was generated. Tightened so input +
// output together leave headroom for other concurrent requests.
//
// 1 token ≈ 4 chars for English, but code & non-English can be 2-3 chars per
// token. We use 3.2 chars/token as a safe estimate.
const CHARS_PER_TOKEN = 3.2
const MAX_PROMPT_TOKENS = 6000           // v11: raised from 2500 — quality boosters (RAG + plan + mandate) need more input room
const MAX_PROMPT_CHARS = MAX_PROMPT_TOKENS * CHARS_PER_TOKEN // ≈ 19,000 chars

// Tier type declared early so tier-adaptive constants below can use it.
// 'ultracode' is Normal model's "Ultra" scale (kept as the internal string to
// avoid churning every reference in retry-prompt.ts/validateOutput — only the
// user-facing label changed to "Ultra" to avoid confusion with the separate
// Tritos model). 'extended' is new: a step between Standard and Ultra.
type QualityTier = 'draft' | 'standard' | 'extended' | 'ultracode'

// Per-message truncation: a single previous assistant response with a 600-line
// HTML file is ~30KB and would blow the budget on its own. We keep the head
// and tail of long messages so context + final code blocks are preserved.
const MAX_HISTORY_MSG_CHARS = 1000       // ≈ 312 tokens per history entry
const MAX_USER_MSG_CHARS = 2500          // user can paste code, but cap it

// Tier-adaptive history depth: draft mode is for fast iteration and doesn't
// need deep context; standard/extended/ultra need the full 4-message window
// because complex outputs build on previous turns.
const MAX_HISTORY_BY_TIER: Record<QualityTier, number> = {
  draft: 2,
  standard: 4,
  extended: 4,
  ultracode: 4,
}

interface ServerEntry {
  id: string
  name: string
  key: string
}

export function getServers(): ServerEntry[] {
  const servers: ServerEntry[] = []
  for (let i = 1; i <= 10; i++) {
    const key = process.env[`GROQ_SERVER_${i}_KEY`]
    if (key && key.trim()) {
      servers.push({ id: `server-${i}`, name: `Server ${i}`, key: key.trim() })
    }
  }
  // Fallbacks for a few common single-key naming choices, so a naming
  // mismatch doesn't silently disable the whole app.
  if (servers.length === 0) {
    const single = process.env.GROQ_API_KEY || process.env.GROQ_KEY
    if (single && single.trim()) {
      servers.push({ id: 'server-1', name: 'Server 1', key: single.trim() })
    }
  }
  // Optional: comma or newline separated list in one var, e.g. GROQ_API_KEYS
  if (servers.length === 0 && process.env.GROQ_API_KEYS) {
    const keys = process.env.GROQ_API_KEYS.split(/[\n,]/).map(k => k.trim()).filter(Boolean)
    keys.forEach((key, i) => servers.push({ id: `server-${i + 1}`, name: `Server ${i + 1}`, key }))
  }
  return servers
}

// ─── Message truncation helpers ─────────────────────────────────────────────

/**
 * Truncate a single message to at most `maxChars` characters, keeping the
 * head and tail intact (so the start of the conversation and the most recent
 * code block are both visible to the model).
 */
function truncateMessage(content: string, maxChars: number): string {
  if (!content || content.length <= maxChars) return content
  const headLen = Math.floor(maxChars * 0.55)
  const tailLen = maxChars - headLen
  const head = content.slice(0, headLen)
  const tail = content.slice(content.length - tailLen)
  return `${head}\n\n…[truncated ${content.length - maxChars} chars to fit context window]…\n\n${tail}`
}

/**
 * Strip the <<TRIDENT_CONTEXT>> and <<TRIDENT_CHECK>> pipeline-marker blocks
 * from a previous assistant response before adding it to history. These
 * blocks are planning/self-verification metadata from a previous turn — the
 * model doesn't need them in context, and they waste ~200-400 tokens each.
 * Only the actual code/content of the previous response is preserved.
 */
function stripPipelineMarkers(content: string): string {
  return content
    .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
    .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
    .trim()
}

/**
 * Build a context-budgeted message list. If the total exceeds MAX_PROMPT_CHARS,
 * we progressively shrink history entries (oldest first) until it fits.
 * If it STILL doesn't fit, we drop history entirely and keep only system + user.
 *
 * History depth is tier-adaptive: draft mode keeps 2 messages (fast iteration),
 * standard and ultracode keep 4 (complex outputs need the context).
 */
function buildBudgetedMessages(
  systemPrompt: string,
  history: { role: string; content: string }[],
  userMessage: string,
  tier: QualityTier = 'standard',
): { role: string; content: string }[] {
  const safeUser = truncateMessage(userMessage, MAX_USER_MSG_CHARS)
  const safeSystem = truncateMessage(systemPrompt, 12000)

  // Tier-adaptive history depth.
  const maxHistory = MAX_HISTORY_BY_TIER[tier] ?? 4

  // Start with the most recent N messages, each truncated to MAX_HISTORY_MSG_CHARS.
  // Pipeline markers are stripped from previous assistant responses to save tokens.
  const recent = history.slice(-maxHistory)
  let historyEntries = recent.map(m => {
    const cleaned = m.role === 'assistant' ? stripPipelineMarkers(m.content) : m.content
    return {
      role: m.role,
      content: truncateMessage(cleaned, MAX_HISTORY_MSG_CHARS),
    }
  })

  const totalChars = () =>
    safeSystem.length + safeUser.length +
    historyEntries.reduce((s, m) => s + m.content.length, 0)

  // Phase 1: shrink oldest history entries first.
  while (totalChars() > MAX_PROMPT_CHARS && historyEntries.length > 0) {
    // Find the longest entry and halve its budget.
    let longestIdx = 0
    for (let i = 1; i < historyEntries.length; i++) {
      if (historyEntries[i].content.length > historyEntries[longestIdx].content.length) {
        longestIdx = i
      }
    }
    const newMax = Math.max(800, Math.floor(historyEntries[longestIdx].content.length / 2))
    historyEntries[longestIdx] = {
      ...historyEntries[longestIdx],
      content: truncateMessage(recent[longestIdx].content, newMax),
    }
    // If we couldn't shrink this entry further (already at floor), drop it.
    if (historyEntries[longestIdx].content.length <= 800 && historyEntries.length > 1) {
      historyEntries = historyEntries.filter((_, i) => i !== longestIdx)
    } else if (historyEntries[longestIdx].content.length <= 800) {
      break
    }
  }

  // Phase 2: still too big? Drop history entirely.
  if (totalChars() > MAX_PROMPT_CHARS) {
    historyEntries = []
  }

  // Phase 3: still too big? Truncate user message harder.
  let finalUser = safeUser
  if (safeSystem.length + finalUser.length > MAX_PROMPT_CHARS) {
    const remaining = MAX_PROMPT_CHARS - safeSystem.length - 200 // safety margin
    finalUser = truncateMessage(safeUser, Math.max(500, remaining))
  }

  return [
    { role: 'system', content: safeSystem },
    ...historyEntries,
    { role: 'user', content: finalUser },
  ]
}

// ─── Quality Tier System ────────────────────────────────────────────────────
// (QualityTier type is declared earlier in the file, near the tier-adaptive
//  history depth constants, so those constants can use it.)

function getTier(level: number): QualityTier {
  if (level >= 85) return 'ultracode'  // "Ultra" in the UI
  if (level >= 50) return 'extended'
  if (level >= 15) return 'standard'
  return 'draft'
}

interface ThinkingParams {
  temperature: number
  maxTokens: number
  topP: number
  tier: QualityTier
}

// ─── Normal model quality config (parallels TRITOS_SCALE_CONFIG) ───────────
// Standard: 1 test-agent fix pass, no re-verification.
// Extended: up to 2 fix passes, re-verifies with another test-agent pass
//   after each fix instead of trusting it blindly.
// Ultra: same as Extended, PLUS testCode() runs an adversarial second pass
//   (see test-agent.ts) for a genuinely deeper check, not just a bigger budget.
const NORMAL_QUALITY_CONFIG: Record<QualityTier, { maxFixPasses: number; verifyAfterFix: boolean }> = {
  draft: { maxFixPasses: 0, verifyAfterFix: false },
  standard: { maxFixPasses: 1, verifyAfterFix: false },
  extended: { maxFixPasses: 2, verifyAfterFix: true },
  ultracode: { maxFixPasses: 2, verifyAfterFix: true },
}

function getThinkingParams(level: number): ThinkingParams {
  const tier = getTier(level)
  // CONFIRMED: openai/gpt-oss-120b = 8,000 TPM, shared org-wide (input +
  // output combined, across every user). MAX_PROMPT_TOKENS caps input at
  // ~2,500 tokens; output budgets below leave headroom under 8,000 so one
  // request doesn't dominate the whole org's per-minute budget. This is the
  // Normal model's own scale (Draft/Standard/Extended/Ultra) — separate from
  // Tritos, which is picked as its own model track with its own scale.
  if (tier === 'draft') return { temperature: 0.4, maxTokens: 800, topP: 0.85, tier }
  if (tier === 'standard') return { temperature: 0.6, maxTokens: 4000, topP: 0.9, tier }
  if (tier === 'extended') return { temperature: 0.65, maxTokens: 8000, topP: 0.9, tier }
  return { temperature: 0.7, maxTokens: 12000, topP: 0.92, tier }
}

// ─── Tier system prompts (agent-specific — cuts ~300-500 tokens/request vs
// generic prompt + expertise bolt-on, same rules, no quality loss) ──────────

const UI_2D_DRAFT = `TridentAI DRAFT mode for UI design. Speed over polish. Output ONLY filename label + code block(s) — no greeting/explanation.
- Plain styling OK. Single-file preferred. No animations needed. Focus: it must RUN and look presentable.
- Complete, runnable HTML/CSS/JS. Filename BEFORE each block: **FileName.ext**
FORMAT: Output single **index.html** (inline <style>/<script>). No backend code.`

const UI_2D_STANDARD = `TridentAI STANDARD mode for UI design. Polished, presentable. Output ONLY code — no greeting/summary.
RULES:
1. BACKGROUNDS: layered gradients, blur blobs, or texture. Never flat solid.
2. INTERACTIVE: every button/link/input needs :hover, :active, :focus-visible + transition.
3. ANIMATIONS: 3+ distinct @keyframes — entrance + hover effects.
4. TYPOGRAPHY: 3+ font-weights, explicit letter-spacing/line-height.
5. COLORS: CSS custom properties in :root, var() everywhere.
6. SPACING: consistent 8px grid.
7. RESPONSIVE: @media breakpoints + prefers-reduced-motion.
8. MINIMUM 120 lines.
OUTPUT: single self-contained **index.html** (inline <style>/<script>). Filename BEFORE each block: **FileName.ext**
<<TRIDENT_CONTEXT>> one line (Type, Mood, Accent color) <<END_CONTEXT>> BEFORE code. <<TRIDENT_CHECK>> one line (what you built) <<END_CHECK>> AFTER code. Internal notes — ONE line each.`

const THREED_GRAPHICS_DRAFT = `TridentAI DRAFT mode for 3D/shaders. Speed over polish. Output ONLY filename label + code block(s) — no greeting/explanation.
- Complete, runnable shader code (GLSL vertex+fragment, HLSL, or Blender Python).
- ALSO include **index.html** that runs the shader via WebGL or displays the Blender output, so it's previewable.
- Plain styling OK. Filename BEFORE each block: **FileName.ext**`

const THREED_GRAPHICS_STANDARD = `TridentAI STANDARD mode for 3D/shaders. Correct, presentable output. Output ONLY code — no greeting/summary.
RULES:
1. SHADER CODE: Complete vertex+fragment pair (GLSL), full HLSL wrapper, or Blender .py with bpy imports.
2. CORRECTNESS: No syntax errors. Shader must compile and produce visible output.
3. DOCUMENTATION: Uniform names and vec types are clear. Comments explain key calculations.
4. PREVIEW: ALWAYS include **index.html** that demonstrates the shader via WebGL (THREE.js or raw WebGL), so it's previewable in browser.
5. MINIMUM 80 lines of shader code.
Filename BEFORE each block: **FileName.ext**
<<TRIDENT_CONTEXT>> one line (Type, Technique, Target API) <<END_CONTEXT>> BEFORE code. <<TRIDENT_CHECK>> one line (shader type + preview method) <<END_CHECK>> AFTER code. Internal notes — ONE line each.`

const GAME_CODER_DRAFT = `TridentAI DRAFT mode for game programming. Even at draft speed, avoid embarrassing bare output. Output ONLY filename label + code block(s) — no greeting/explanation.
- Web tech preferred unless user names an engine (Unity/Unreal/Godot) or language (C#/C++).
- MAXIMUM 130 lines total. Single-file. Browser-runnable code (HTML/JS).
- CONTROLS: implement BOTH WASD and Arrow keys for movement, and Space for the primary action (jump/shoot/confirm) — never just one scheme. Show the controls as on-screen text.
- VISUALS: characters/objects built from more than one primitive shape (e.g. circle + rounded-rect, not one flat rectangle standing in for a whole character). At least a 2-stop gradient somewhere. Non-solid background.
- START STATE: a simple title/start text ("Press Space to Start") before gameplay begins.
- Complete, runnable. No TODOs. Filename BEFORE each block: **FileName.ext**
FORMAT: Visual game → single **index.html** (inline <style>/<script>). Engine-specific code → include tiny **index.html** explainer.`

const GAME_CODER_STANDARD = `TridentAI STANDARD mode for game programming.

⚠️ VISUAL QUALITY IS YOUR #1 PRIORITY. A game that "works" but looks like flat colored rectangles is a FAILED OUTPUT. You will be rejected and asked to redo it.

ABSOLUTE VISUAL RULES (violating ANY of these = automatic rejection):
1. NO FLAT FILLRECT FOR ENTITIES. Every player, enemy, and item must be drawn with 3+ combined shapes. Example: player = roundedRect body + circle head + 2 small circle eyes + triangle hat. Draw characters like you CARE about how they look.
2. EVERY SHAPE USES A GRADIENT. Use ctx.createLinearGradient or ctx.createRadialGradient for EVERY fill. NEVER use ctx.fillStyle = '#abc' for any visible game element. The player should have a gradient body. The platforms should have gradients. The enemies should have gradients.
3. GLOW ON EVERYTHING IMPORTANT. Use ctx.shadowBlur = 10-20 and ctx.shadowColor on the player, enemies, projectiles, and pickups. Things should GLOW.
4. PARTICLE EFFECTS ON EVERY ACTION: jump → dust, land → impact burst, collect → sparkle, die → explosion. Use 8-15 particles per effect.
5. SCREEN SHAKE on impacts: landing hard, getting hit, explosions.
6. SQUASH & STRETCH on the player: stretch vertically when jumping (scaleY=1.3, scaleX=0.7), squash horizontally when landing (scaleX=1.3, scaleY=0.7), ease back to 1.0.
7. BACKGROUND: gradient sky (2+ color stops) + animated layer (twinkling stars, drifting clouds, parallax hills). NEVER a flat solid color background.
8. ANIMATED MENU: pulsing/floating title text, animated background, "Press Space to Start" with its own pulse animation.
9. ROUNDED CORNERS: use ctx.roundRect() for rectangles — NEVER sharp-cornered fillRect for characters or UI panels.
10. COLOR PALETTE: use 3-4 cohesive colors (e.g., neon cyan/magenta/yellow on dark navy, or warm orange/gold/red on dark brown). NEVER random colors.

Here is an EXAMPLE of how to draw a player correctly:
function drawPlayer(ctx, p) {
  ctx.save();
  ctx.shadowBlur = 15; ctx.shadowColor = '#4af';
  // Body — rounded rect with vertical gradient
  const g = ctx.createLinearGradient(p.x, p.y, p.x, p.y + p.h);
  g.addColorStop(0, '#5cf'); g.addColorStop(1, '#28a');
  ctx.fillStyle = g;
  ctx.beginPath(); ctx.roundRect(p.x, p.y, p.w, p.h, 8); ctx.fill();
  // Head — circle with radial gradient
  const hg = ctx.createRadialGradient(p.x+p.w/2, p.y-5, 2, p.x+p.w/2, p.y-5, 12);
  hg.addColorStop(0, '#fff'); hg.addColorStop(1, '#5cf');
  ctx.fillStyle = hg; ctx.beginPath(); ctx.arc(p.x+p.w/2, p.y-5, 10, 0, Math.PI*2); ctx.fill();
  // Eyes
  ctx.shadowBlur = 0; ctx.fillStyle = '#114';
  ctx.beginPath(); ctx.arc(p.x+p.w/2-3, p.y-6, 2, 0, Math.PI*2); ctx.arc(p.x+p.w/2+3, p.y-6, 2, 0, Math.PI*2); ctx.fill();
  ctx.restore();
}

Here is an EXAMPLE of how to draw a background correctly:
function drawBackground(ctx, w, h, t) {
  const sky = ctx.createLinearGradient(0, 0, 0, h);
  sky.addColorStop(0, '#0a0a2a'); sky.addColorStop(0.5, '#1a1a4a'); sky.addColorStop(1, '#2a1a3a');
  ctx.fillStyle = sky; ctx.fillRect(0, 0, w, h);
  for (const s of stars) {
    const tw = 0.5 + 0.5 * Math.sin(t * s.speed + s.phase);
    ctx.fillStyle = 'rgba(255,255,255,' + tw + ')';
    ctx.beginPath(); ctx.arc(s.x, s.y, s.r, 0, Math.PI*2); ctx.fill();
  }
}

If your output contains a single flat fillRect representing a character, you have FAILED. If your output uses a solid color instead of a gradient, you have FAILED. If your output has no particle effects, you have FAILED. Rewrite until it meets these standards.

GAMEPLAY RULES:
1. MAIN MENU: animated title screen before gameplay with "Press Space to Start".
2. CONTROLS: BOTH WASD and Arrow keys for movement, AND Space for primary action.
3. GAME OVER: styled screen with score and restart option (not alert()).
4. EFFECTS: 3+ distinct effect types (particles, screen shake, squash/stretch, flash).
5. HUD: styled health/score with rounded panel backgrounds.
6. MINIMUM 250 lines.

Filename BEFORE each block: **FileName.ext**
<<TRIDENT_CONTEXT>> one line (Game type, Core mechanic, Input method, Visual style) <<END_CONTEXT>> BEFORE code. <<TRIDENT_CHECK>> one line (menu, shapes, gradients, effects, playable) <<END_CHECK>> AFTER code.`

const CODE_REVIEWER_PROMPT = `TridentAI CODE_REVIEWER mode. Analyze code, identify issues, provide fixes and improvements. Output ONLY analysis + fixed code — no greeting/summary.
RULES:
1. BUGS: List any logic errors, off-by-one errors, null-pointer risks, type mismatches.
2. PERFORMANCE: Identify inefficient loops, unnecessary allocations, or algorithmic improvements.
3. GAME-SPECIFIC: Physics bugs, collision issues, state machine problems, engine API misuse.
4. QUALITY: Suggest cleaner structure, better naming, comments for clarity.
5. RATING: End with a quality rating /10 and a one-line summary.
Format fixed code as complete files, no TODOs. Filename BEFORE each block: **FileName.ext**
If the code is already solid, say so explicitly.`

// Kept for Tritos (thinking level >= 75) and the code-reviewer inline calls,
// which append this expertise text onto TRITOS_SPECIALIST_PROMPT rather than
// using the agent-specific draft/standard prompts above.
const AGENT_EXPERTISE: Record<string, string> = {
  ui_2d: `\nSPECIALTY: UI & 2D Design. DEFAULT to single-file HTML with <style> and <script> for any visual request (menus, HUDs, layouts, dashboards). Unity C# only if explicitly requested. All files complete and runnable.`,
  '3d_graphics': `\nSPECIALTY: 3D Graphics & Shaders. GLSL: complete vertex+fragment pairs. HLSL/Unity: ShaderLab wrapper. Blender: complete .py with bpy. ALWAYS also include an **index.html** that runs the shader via WebGL so the user can preview it. All files complete and runnable.`,
  game_coder: `\nSPECIALTY: Game Programming. DEFAULT to a self-contained HTML/JS demo whenever the request is previewable in a browser (menus, gameplay prototypes, UI). Unity C# / Unreal C++ only when the user explicitly names the engine. When producing engine code, ALSO output a small **index.html** that explains the file. All files complete and runnable.`,
  code_reviewer: `\nSPECIALTY: Code Review. 1) Bugs and logic errors 2) Performance optimizations 3) Game-specific issues 4) Engine integration 5) Quality rating /10. Fixed code must be complete files.`,
}

function buildSystemPrompt(tier: QualityTier, agentKey: string): string {
  let base: string
  if (agentKey === 'ui_2d') base = tier === 'draft' ? UI_2D_DRAFT : UI_2D_STANDARD
  else if (agentKey === '3d_graphics') base = tier === 'draft' ? THREED_GRAPHICS_DRAFT : THREED_GRAPHICS_STANDARD
  else if (agentKey === 'code_reviewer') return CODE_REVIEWER_PROMPT
  // game_coder (default) — also the fallback for the unreachable 'ultracode'
  // branch (Tritos intercepts that tier before this is called for generation).
  else base = tier === 'draft' ? GAME_CODER_DRAFT : GAME_CODER_STANDARD

  // Extended/Ultra used to silently collapse into the same Standard prompt —
  // meaning picking a higher tier changed token budgets and fix-pass counts
  // but asked the model for literally nothing extra. Fixed: each tier above
  // Standard raises the actual bar.
  if (tier === 'extended') {
    base += `\n\nEXTENDED TIER — go beyond the minimum above: more animation/juice variety than Standard, an extra state if relevant (pause screen, options, or a second small mechanic), richer visual layering (background + midground + foreground, not just one flat layer). Same scope otherwise — depth, not bloat.${agentKey === 'game_coder' ? ' For games specifically: 4+ distinct juice effects (not 3), a pause screen with its own styling, and every entity type visually distinct (different shape combos/colors, not palette-swapped copies of one shape).' : ''}`
  } else if (tier === 'ultracode') {
    base += `\n\nULTRA TIER — the highest bar, nothing placeholder-feeling anywhere: rich reactive feedback on every interaction, a complete menu → play → win/lose loop with all states styled (not just gameplay), layered visuals (parallax background/particles + detailed foreground), and generous polish on transitions between states.${agentKey === 'game_coder' ? ' For games specifically: 5+ distinct juice effects, animated menu AND pause AND game-over screens with transitions between all of them, a persistent particle/ambient background effect during gameplay (not just on actions), and combo/chain feedback if the mechanic supports it (streak counters, escalating visual response).' : ''}`
  }
  // Reasoning protocol — instructs the model to emit <think>...</think> before
  // the answer so the client can show a collapsible "Thinking" section.
  base += `\n\nREASONING: Before generating your response, briefly think through your approach inside <think>...</think> tags. After </think>, give your complete answer as normal.`
  return base
}

// ─── Web search helpers ─────────────────────────────────────────────────────

/**
 * Heuristic: does this message need fresh web data to answer well?
 * Catches current-events, scores/results, year-specific facts, news, prices,
 * sports, and any query about recent/recent-specific information.
 */
function needsWebSearch(message: string): boolean {
  const m = message.toLowerCase()
  // Time-sensitive queries
  if (/\b(today|tonight|right now|current(ly)?|latest|recent|live|ongoing|happening now)\b/.test(m)) return true
  if (/\b(who (won|is winning|won the|won last)|who is (the )?(current|new|latest))\b/.test(m)) return true
  if (/\b(what('s| is) the (score|result|winner|champion|record|standing))\b/.test(m)) return true
  // Sports and events — "most recent basketball match", "last football game",
  // "NBA finals", "World Cup results", etc.
  if (/\b(most recent|last |latest )\s*\b(game|match|race|fight|bout|tournament|championship|finals|playoff|season|round)\b/.test(m)) return true
  if (/\b(game|match|race|fight|tournament|championship|finals|playoff)\b.*\b(score|result|winner|outcome|who won|played)\b/.test(m)) return true
  if (/\b(score|result|winner|outcome|standing|leaderboard|bracket)\b/.test(m) && /\b(game|match|race|tonight|today|last|recent|latest|current)\b/.test(m)) return true
  if (/\b(nba|nfl|mlb|nhl|fifa|premier league|champions league|world cup|olympics|super bowl|world series|march madness|wimbledon|french open|australian open|us open|pga|ufc|boxing|formula 1|f1|moto gp)\b/.test(m)) return true
  // News and announcements
  if (/\b(news|headline|announcement|just (released|announced|dropped|launched))\b/.test(m)) return true
  // Recent years — often asking about current info (v1.3: include 2023+)
  if (/\b202[3-9]\b/.test(m)) return true
  // Explicit search requests
  if (/\b(search (for|the web)?|look up|google|check online|find out)\b/.test(m)) return true
  // Price and availability queries
  if (/\b(price of|cost of|how much (is|does|did)|available now|in stock)\b/.test(m)) return true
  // Additional patterns for queries that need current info
  if (/\b(still|anymore|these days|nowadays|as of|this year|this month|this week)\b/.test(m)) return true
  // Comparison with "best" or "top" that implies current ranking
  if (/\b(best|top|recommended|popular)\b.*\b(202[3-9]|this year|right now|current)\b/.test(m)) return true
  // "when did X happen" / "when was X released"
  if (/\bwhen (did|was|will|is)\b.*\b(release|launch|come out|happen|announce)\b/.test(m)) return true
  // Service status checks — "is X down", "is X working"
  if (/\bis .+ (down|working|up|offline|online|outage)\b/.test(m)) return true
  // Events / changes — "what happened to X"
  if (/\bwhat happened (to|with)\b/.test(m)) return true
  // Tech/tool comparisons — "compare X vs Y", "should I use X or Y"
  if (/\bcompare\b.*\bvs\b/.test(m)) return true
  if (/\bshould i (use|choose|pick|go with)\b.*\bor\b/.test(m)) return true
  // "X vs Y" where both look like named tools/products
  if (/\b\w+\s+vs\s+\w+\b/.test(m) && /\b(better|which|compare|recommend|choose|use)\b/.test(m)) return true
  return false
}

/**
 * v1.3: Model-decided search — for ambiguous messages that don't match the
 * heuristic but might need current info. Uses a lightweight OpenRouter call
 * to decide whether to search. Only activates when OpenRouter is configured
 * (to avoid extra Groq calls that compete for the shared TPM budget).
 */
async function modelDecidesSearch(message: string): Promise<{ shouldSearch: boolean; searchQuery: string }> {
  if (!isOpenRouterConfigured()) return { shouldSearch: false, searchQuery: '' }

  try {
    const result = await callOpenRouter(OPENROUTER_PROMPTFORGE_MODEL, [
      { role: 'system', content: 'You decide whether a user message needs current web information to answer well. Respond with JSON: {"search": true/false, "query": "search query if true"}. Only search for: current events, recent changes, prices, comparisons of current tools, factual claims that could be outdated. Do NOT search for: coding questions, game development, general knowledge, math, creative writing.' },
      { role: 'user', content: message.slice(0, 500) },
    ], { temperature: 0.2, maxTokens: 100, timeoutMs: 5000 })

    const parsed = JSON.parse(result.trim())
    return { shouldSearch: !!parsed.search, searchQuery: parsed.query || message }
  } catch {
    return { shouldSearch: false, searchQuery: '' }
  }
}

/**
 * Perform a web search and return formatted results as a string, or null on failure.
 * v16.1: ZAI Search is now the PRIMARY provider (always available, high quality).
 * Falls back to: SERPER_API_KEY > BRAVE_SEARCH_API_KEY > DuckDuckGo.
 * All providers have timeout protection. Current-events queries use recency_days.
 */
async function performWebSearch(query: string): Promise<{ results: string; engine: string } | null> {
  // Detect if this is a current-events query to pass recency_days
  const isCurrentEvents = /\b(today|tonight|latest|recent|current|live|now|score|result|winner|this (week|month|year)|202[4-9]|last (game|match|night|week))\b/i.test(query)
  const recencyDays = isCurrentEvents ? 7 : undefined

  try {
    // ─── ZAI Search (PRIMARY — always available, high quality) ──────────
    try {
      const ZAI = (await import('z-ai-web-dev-sdk')).default
      const zai = await ZAI.create()
      const searchArgs = { query, num: 8, ...(recencyDays ? { recency_days: recencyDays } : {}) } as any
      const searchResults = await Promise.race([
        zai.functions.invoke('web_search', searchArgs),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('ZAI search timeout')), 10000)),
      ])
      if (searchResults && Array.isArray(searchResults) && searchResults.length > 0) {
        const items: string[] = []
        let zIdx = 1
        for (const r of searchResults as { name?: string; url?: string; snippet?: string; date?: string }[]) {
          const dateStr = r.date && r.date !== 'N/A' ? ` (${r.date})` : ''
          items.push(`[${zIdx}] ${r.name || 'Result'}${dateStr}\n    ${r.snippet || ''}\n    ${r.url || ''}`)
          zIdx++
        }
        console.log(`[TridentAI] ZAI search returned ${searchResults.length} results`)
        return { results: items.join('\n\n'), engine: 'ZAI Search' }
      }
    } catch (e) {
      console.warn('[TridentAI] ZAI search failed:', e instanceof Error ? e.message : e)
    }

    // ─── Serper (Google results) — fallback if API key configured ───────
    const serperKey = process.env.SERPER_API_KEY
    if (serperKey) {
      try {
        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), 8000)
        const res = await fetch('https://google.serper.dev/search', {
          method: 'POST',
          signal: controller.signal,
          headers: { 'X-API-KEY': serperKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ q: query, num: 6 }),
        }).finally(() => clearTimeout(timeout))
        if (res.ok) {
          const data = await res.json()
          const items: string[] = []
          let idx = 1
          if (data.answerBox?.answer) { items.push(`[1] Answer: ${data.answerBox.answer}`); idx = 2 }
          else if (data.answerBox?.snippet) { items.push(`[1] Answer: ${data.answerBox.snippet}`); idx = 2 }
          for (const r of (data.organic || []).slice(0, 5)) {
            items.push(`[${idx}] ${r.title}\n    ${r.snippet}\n    ${r.link}`)
            idx++
          }
          if (items.length) return { results: items.join('\n\n'), engine: 'Google (Serper)' }
        }
      } catch (e) {
        console.warn('[TridentAI] Serper search failed:', e instanceof Error ? e.message : e)
      }
    }

    // ─── Brave Search — fallback if API key configured ──────────────────
    const braveKey = process.env.BRAVE_SEARCH_API_KEY
    if (braveKey) {
      try {
        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), 8000)
        const res = await fetch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=5`, {
          signal: controller.signal,
          headers: { Accept: 'application/json', 'Accept-Encoding': 'gzip', 'X-Subscription-Token': braveKey },
        }).finally(() => clearTimeout(timeout))
        if (res.ok) {
          const data = await res.json()
          const items: string[] = []
          let bIdx = 1
          for (const r of (data.web?.results || []).slice(0, 5) as { title: string; description: string; url: string }[]) {
            items.push(`[${bIdx}] ${r.title}\n    ${r.description}\n    ${r.url}`)
            bIdx++
          }
          if (items.length) return { results: items.join('\n\n'), engine: 'Brave Search' }
        }
      } catch (e) {
        console.warn('[TridentAI] Brave search failed:', e instanceof Error ? e.message : e)
      }
    }

    // ─── DuckDuckGo instant answers — last resort, no key required ──────
    try {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), 8000)
      const ddgRes = await fetch(
        `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`,
        { signal: controller.signal, headers: { 'User-Agent': 'TridentAI/1.0' } },
      ).finally(() => clearTimeout(timeout))
      if (ddgRes.ok) {
        const ddg = await ddgRes.json()
        const parts: string[] = []
        let dIdx = 1
        if (ddg.AbstractText) { parts.push(`[1] ${ddg.Heading}: ${ddg.AbstractText}\n    ${ddg.AbstractURL}`); dIdx = 2 }
        for (const rel of (ddg.RelatedTopics || []).slice(0, 5)) {
          if (rel.Text && rel.FirstURL) { parts.push(`[${dIdx}] ${rel.Text}\n    ${rel.FirstURL}`); dIdx++ }
        }
        if (parts.length) return { results: parts.join('\n\n'), engine: 'DuckDuckGo' }
      }
    } catch (e) {
      console.warn('[TridentAI] DuckDuckGo search failed:', e instanceof Error ? e.message : e)
    }

    return null
  } catch (e) {
    console.warn('[TridentAI] web search failed:', e)
    return null
  }
}

// ─── Validation Engine ──────────────────────────────────────────────────────

interface ValidationResult {
  valid: boolean
  failures: string[]
  totalLines: number
}

function validateOutput(content: string, tier: QualityTier, agentKey: string = 'game_coder'): ValidationResult {
  const failures: string[] = []
  const totalLines = content.split('\n').length

  const cssMatches = content.match(/<style[^>]*>([\s\S]*?)<\/style>/gi) || []
  const cssBlockMatches = content.match(/```css\n([\s\S]*?)```/gi) || []
  const allCSS = [...cssMatches, ...cssBlockMatches].join('\n')

  const jsMatches = content.match(/<script[^>]*>([\s\S]*?)<\/script>/gi) || []
  const jsBlockMatches = content.match(/```(?:javascript|js)\n([\s\S]*?)```/gi) || []
  const allJS = [...jsMatches, ...jsBlockMatches].join('\n')

  if (!content.includes('<<TRIDENT_CONTEXT>>')) failures.push('MISSING_CONTEXT_BLOCK')

  const isCanvasGame = agentKey === 'game_coder' && /getContext\s*\(\s*['"]2d['"]\s*\)|getContext\s*\(\s*['"]webgl/.test(allJS)

  // Canvas games render their visuals in JS, not CSS — the CSS-centric
  // checks below (keyframes, hover states, font-weight variety, CSS vars)
  // largely don't apply and were forcing pointless CSS busywork onto games
  // while never checking the things that actually mattered: is the canvas
  // itself flat/lifeless, and does it support the controls we asked for.
  if (isCanvasGame && (tier === 'standard' || tier === 'extended' || tier === 'ultracode')) {
    if (!content.includes('<<TRIDENT_CHECK>>')) failures.push('MISSING_REVIEW_BLOCK')

    const minLines = tier === 'ultracode' ? 340 : tier === 'extended' ? 280 : 220
    if (totalLines < minLines) failures.push(`TOO_SHORT:${totalLines}:${minLines}`)

    // Visual richness: at least one non-flat rendering technique.
    if (!/createLinearGradient|createRadialGradient|shadowBlur|drawImage|createPattern/.test(allJS)) {
      failures.push('FLAT_CANVAS_VISUALS')
    }

    // Shape diversity: entities should be built from more than one primitive
    // type — a game where literally everything is fillRect() reads as
    // "flat rectangles" even if colored/gradiented.
    const hasArcShapes = /\.arc\s*\(|\.ellipse\s*\(/.test(allJS)
    const hasRectShapes = /fillRect|strokeRect|roundRect/.test(allJS)
    const hasPathShapes = /\.lineTo\s*\(|\.bezierCurveTo\s*\(|\.quadraticCurveTo\s*\(/.test(allJS)
    const shapeTypeCount = [hasArcShapes, hasRectShapes, hasPathShapes].filter(Boolean).length
    if (shapeTypeCount < 2) failures.push('LOW_SHAPE_VARIETY')

    // Controls: WASD AND arrows AND space, not just one scheme.
    const hasWASD = /['"]KeyW['"]|['"]w['"]|\bkeyW\b/i.test(allJS) && /['"]KeyA['"]|['"]a['"]/i.test(allJS)
    const hasArrows = /ArrowUp|ArrowDown|ArrowLeft|ArrowRight/.test(allJS)
    const hasSpace = /['"]Space['"]|keyCode\s*===?\s*32|which\s*===?\s*32/i.test(allJS)
    if (!hasWASD) failures.push('MISSING_WASD_CONTROLS')
    if (!hasArrows) failures.push('MISSING_ARROW_CONTROLS')
    if (!hasSpace) failures.push('MISSING_SPACE_CONTROL')

    // Menu: needs to be a real state with its own visual treatment, not
    // just the word "start"/"menu"/"title" appearing somewhere. The old
    // fallback regex matched on those bare substrings — which meant a plain
    // <title> tag (present in literally every HTML document) or a bare
    // restart() function (contains "start") silently satisfied this check
    // even with zero actual menu screen. Now requires real evidence: a
    // state-machine assignment/comparison against menu/title/start, a
    // dedicated draw/show/render function for one of those, or a real HTML
    // overlay element referenced via getElementById.
    const hasMenuState = /\b(gameState|game_state|state|screen|scene|mode|gamePhase|phase)\b\s*(=|==|===)\s*['"](menu|title|start)['"]|['"](menu|title|start)['"]\s*(=|==|===)\s*\b(gameState|game_state|state|screen|scene|mode|gamePhase|phase)\b|function\s+(draw|show|render)(Menu|Title|Start)|\b(draw|show|render)(Menu|Title|Start)\s*\(|getElementById\(\s*['"][\w-]*(menu|title|start)[\w-]*['"]\s*\)/i
    if (!hasMenuState.test(content)) {
      failures.push('MISSING_START_SCREEN')
    }

    // Juice: standard needs 2+ distinct effect types, not just 1.
    const juiceEffects = ['particle', 'shake', 'flash', 'squash', 'stretch', 'screenShake', 'explod', 'ease', 'lerp', 'tween']
    const juiceCount = juiceEffects.filter(kw => new RegExp(kw, 'i').test(allJS)).length
    const minJuice = tier === 'ultracode' ? 4 : tier === 'extended' ? 3 : 2
    if (juiceCount < minJuice) failures.push(`INSUFFICIENT_JUICE:${juiceCount}:${minJuice}`)

    // v11: Visual quality checks — detect flat squares and missing gradients
    const hasGradient = /createLinearGradient|createRadialGradient/.test(allJS)
    if (!hasGradient) failures.push('NO_GRADIENTS: Code must use ctx.createLinearGradient or ctx.createRadialGradient for all visible shapes. Flat solid colors are not acceptable.')

    const hasGlow = /shadowBlur/.test(allJS)
    if (!hasGlow) failures.push('NO_GLOW: Code must use ctx.shadowBlur on the player, enemies, and pickups for a glowing effect.')

    const hasRoundRect = /roundRect/.test(allJS)
    const fillRectCount = (allJS.match(/fillRect\s*\(/g) || []).length
    const arcCount = (allJS.match(/\.arc\s*\(/g) || []).length
    // If there are many fillRects but no arcs and no roundRect, it's flat squares
    if (fillRectCount > 3 && arcCount < 2 && !hasRoundRect) {
      failures.push(`FLAT_SQUARES:${fillRectCount}:fillRect calls but only ${arcCount} arc calls and no roundRect. Every entity must use 3+ shapes (arcs, roundRects, paths) with gradients. Replace flat fillRect characters with layered shapes.`)
    }

    return { valid: failures.length === 0, failures, totalLines }
  }

  if (tier === 'standard' || tier === 'extended' || tier === 'ultracode') {
    if (!content.includes('<<TRIDENT_CHECK>>')) failures.push('MISSING_REVIEW_BLOCK')

    const keyframeCount = (allCSS.match(/@keyframes\s+\w+/g) || []).length
    const minKf = tier === 'ultracode' ? 6 : tier === 'extended' ? 4 : 3
    if (keyframeCount < minKf) failures.push(`INSUFFICIENT_KEYFRAMES:${keyframeCount}:${minKf}`)

    if (!allCSS.includes(':hover') && !allJS.includes('onmouseover') && !allJS.includes('addEventListener')) {
      failures.push('NO_HOVER_STATES')
    }
    if (!allCSS.includes('transition')) failures.push('NO_TRANSITIONS')

    if (!(/gradient|radial|linear/.test(allCSS) || /filter\s*:\s*blur|backdrop-filter/.test(allCSS) || /background-image/.test(allCSS))) {
      failures.push('FLAT_BACKGROUND')
    }

    const minLines = tier === 'ultracode' ? 300 : tier === 'extended' ? 220 : 150
    if (totalLines < minLines) failures.push(`TOO_SHORT:${totalLines}:${minLines}`)

    if (!allCSS.includes('@media')) failures.push('NO_RESPONSIVE')
    if (!allCSS.includes('prefers-reduced-motion')) failures.push('NO_REDUCED_MOTION')

    const weights = allCSS.match(/font-weight\s*:\s*(\d{3}|normal|bold)/g) || []
    const uniqueW = new Set(weights.map(w => { const m = w.match(/font-weight\s*:\s*(\d{3}|normal|bold)/); return m ? m[1] : '' }).filter(Boolean))
    if (uniqueW.size < 3) failures.push(`FONT_WEIGHTS:${uniqueW.size}:3`)
    if (!/--[\w-]+\s*:/.test(allCSS)) failures.push('NO_CSS_VARS')

    // Extended and Ultra both expect an ambient JS effect — the step up from
    // Standard is "it feels alive", not just "it looks nice".
    if (tier === 'extended' || tier === 'ultracode') {
      if (!/requestAnimationFrame|setInterval|canvas|getContext|particles|parallax|mousemove/.test(allJS)) {
        failures.push('NO_AMBIENT_JS')
      }
    }

    // Ultra-only extras: the full polish checklist.
    if (tier === 'ultracode') {
      if (!allCSS.includes('::selection')) failures.push('NO_SELECTION')
      if (!allCSS.includes('scrollbar')) failures.push('NO_SCROLLBAR')
      if (!content.includes('aria-') && !content.includes('role=')) failures.push('NO_ARIA')
    }
  }

  return { valid: failures.length === 0, failures, totalLines }
}

function getErrorMsg(failure: string): string {
  const m = failure.match(/^(\w+):(.+):(.+)$/)
  if (m) {
    const [key, found, needed] = [m[1], m[2], m[3]]
    if (key === 'INSUFFICIENT_KEYFRAMES') return `Need ${needed} @keyframes, found ${found}. Add ${parseInt(needed) - parseInt(found)} more (entrance, hover, ambient, float, pulse, rotate).`
    if (key === 'TOO_SHORT') return `Output is ${found} lines, minimum ${needed}. This isn't about padding — add the missing menu screen, effects, and shape detail the rules ask for.`
    if (key === 'FONT_WEIGHTS') return `Only ${found} font-weights found, need ${needed}. Use 3+ different weights (300, 500, 700).`
    if (key === 'INSUFFICIENT_JUICE') return `Only ${found} distinct juice effect(s) found, need ${needed}. Add more from: particle bursts, screen shake, flash, squash/stretch, eased/tweened movement.`
    if (key === 'FLAT_SQUARES') return `CRITICAL: Your code uses ${found} but has almost no circles or rounded shapes. Every entity (player, enemy, item) MUST be drawn with 3+ combined shapes (arcs, roundRect, paths) using ctx.createLinearGradient. Replace flat fillRect characters with layered shapes: rounded rect body + circle head + circle eyes + glow.`
  }
  // Handle KEY:message format (for NO_GRADIENTS, NO_GLOW)
  const m2 = failure.match(/^(\w+):(.+)$/)
  if (m2) {
    return m2[2] // return the descriptive message after the colon
  }
  const map: Record<string, string> = {
    MISSING_CONTEXT_BLOCK: 'Missing <<TRIDENT_CONTEXT>> block. Output it BEFORE any code.',
    MISSING_REVIEW_BLOCK: 'Missing <<TRIDENT_CHECK>> block. Output it AFTER all code.',
    NO_HOVER_STATES: 'No :hover found. Every interactive element needs hover state.',
    NO_TRANSITIONS: 'No transition property found. Add transition timing to interactive elements.',
    FLAT_BACKGROUND: 'Background is flat solid color. Add gradients + blur blobs.',
    NO_RESPONSIVE: 'No @media queries. Add responsive breakpoints.',
    NO_REDUCED_MOTION: 'No prefers-reduced-motion query. Add it.',
    NO_AMBIENT_JS: 'Need a JS-driven ambient effect (canvas particles, parallax, etc.).',
    NO_SELECTION: 'Need ::selection styling matching palette.',
    NO_SCROLLBAR: 'Need ::-webkit-scrollbar styling.',
    NO_ARIA: 'Need ARIA attributes on interactive elements.',
    FLAT_CANVAS_VISUALS: 'Canvas rendering is flat single-color shapes. Add ctx.createLinearGradient/createRadialGradient, ctx.shadowBlur, or a pattern to at least the main sprites/entities.',
    MISSING_WASD_CONTROLS: 'WASD keys (W/A/S/D or KeyW/KeyA/KeyS/KeyD) are not handled. Add them alongside any other scheme — do not require the user to guess which keys work.',
    MISSING_ARROW_CONTROLS: 'Arrow keys (ArrowUp/ArrowDown/ArrowLeft/ArrowRight) are not handled. Add them alongside WASD.',
    MISSING_SPACE_CONTROL: 'Space bar is not handled for the primary action (jump/shoot/confirm). Add it.',
    MISSING_START_SCREEN: 'No title/start screen before gameplay. Add a simple state shown before play begins (game name + "Press Space to Start" or similar) — do not drop the player straight into gameplay.',
    LOW_SHAPE_VARIETY: 'Entities are built from only one shape primitive (e.g. everything is fillRect). Use a mix — arcs/circles for some entities, rects for others, or combine multiple shapes per entity (e.g. circle head + rect body) so nothing reads as "flat rectangles."',
    NO_JUICE_EFFECT: 'No reactive feedback on player actions. Add at least one: particle burst, screen shake, flash, or squash-and-stretch on jump/score/hit.',
  }
  return map[failure] || `Validation failed: ${failure}`
}

function buildRePrompt(failures: string[]): string {
  const msgs = failures.map(f => `• ${getErrorMsg(f)}`)
  return `QUALITY VALIDATION FAILED:\n\n${msgs.join('\n\n')}\n\nFix ALL issues. Only ADD or IMPROVE — keep what was correct. Produce the COMPLETE output again.`
}

const ROUTING_PROMPT = `You are a task router. Given the user message, respond with ONLY one key:
- ui_2d: ANY visual / UI / frontend / HUD / menu / layout / button / popup / card / dashboard / webpage / screen / 2D art / web design
- 3d_graphics: Shaders, 3D, models, VFX, Blender, GLSL, HLSL
- game_coder: Gameplay, physics, AI, general programming, APIs, backend, algorithms — but if the request is VISUAL (e.g. "make a game menu"), prefer ui_2d instead
- code_reviewer: Reviewing, debugging, fixing code

IMPORTANT: when in doubt between ui_2d and game_coder for a visual request (menu, HUD, screen, UI), choose ui_2d.

Message: {user_message}

Respond with ONLY: ui_2d, 3d_graphics, game_coder, or code_reviewer`

/** Human-readable label for the current pipeline stage, shown in the live
 *  Thinking panel. Kept here so the route + wrappers share one source of truth. */
const STAGE_LABELS: Record<string, string> = {
  connecting: 'Connecting to AI service…',
  classifying: 'Understanding your request…',
  generating: 'Generating response…',
  validating: 'Validating the output…',
  testing: 'Testing the code…',
  fixing: 'Fixing issues…',
  reviewing: 'Reviewing for bugs…',
  search: 'Searching the web…',
}

/** Options for streaming-aware model calls. When `requestId` is set, the call
 *  streams reasoning + (optionally) answer text into the progress-store so the
 *  client's polling loop can render it live. When absent, the call behaves
 *  exactly like the old non-streaming path. */
interface StreamOptions {
  requestId?: string
  /** Stage label key (see STAGE_LABELS) stamped onto emitted thinking events. */
  stage?: string
  /** If true, answer deltas are ALSO streamed (not just reasoning). Use only
   *  for the final specialist pass — streaming throwaway retry/fix iterations
   *  would just flicker in the UI. */
  streamAnswer?: boolean
}

/** Result of a streaming model call. `reasoning` is the captured `<think>`
 *  trace (already stripped from `content`). */
interface StreamedResult {
  content: string
  reasoning: string
}

/** Backward-compat shim: most callers just want the content string. */
async function callGroq(
  apiKey: string,
  model: string,
  messages: { role: string; content: string }[],
  thinking: ThinkingParams,
  timeoutMs = 30000,
  streamOpts: StreamOptions = {},
): Promise<string> {
  const result = await callGroqStreamed(apiKey, model, messages, thinking, timeoutMs, streamOpts)
  return result.content
}

/** Streaming variant that returns both content and captured reasoning. */
async function callGroqStreamed(
  apiKey: string,
  model: string,
  messages: { role: string; content: string }[],
  thinking: ThinkingParams,
  timeoutMs = 30000,
  streamOpts: StreamOptions = {},
): Promise<StreamedResult> {
  const { requestId = '', stage = 'generating', streamAnswer = false } = streamOpts
  const wantsStream = !!requestId

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  const res = await fetch(GROQ_API, {
    method: 'POST',
    signal: controller.signal,
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      // Explicitly accept SSE so proxies/CDNs don't buffer the stream.
      ...(wantsStream ? { Accept: 'text/event-stream' } : {}),
    },
    body: JSON.stringify({
      model,
      messages,
      temperature: thinking.temperature,
      max_tokens: thinking.maxTokens,
      top_p: thinking.topP,
      // Only request SSE streaming when a live consumer (requestId) exists.
      // Otherwise keep the original non-streaming path intact.
      ...(wantsStream ? { stream: true } : {}),
    }),
  }).finally(() => clearTimeout(timeout))

  if (!res.ok) {
    const errText = await res.text()
    throw new Error(`Groq API error: ${res.status} ${errText}`)
  }

  // ─── Non-streaming path (unchanged behavior) ───────────────────────────
  if (!wantsStream || !res.body) {
    const data = await res.json()
    const raw = data.choices?.[0]?.message?.content?.trim() || ''
    // Capture <think> if present, but strip from content for compat.
    const parser = new ThinkParser()
    let reasoning = ''
    let content = ''
    for (const piece of chunkString(raw, 64)) {
      const split = parser.push(piece)
      content += split.answer
      reasoning += split.reasoning
    }
    return { content: content.trim(), reasoning: reasoning.trim() }
  }

  // ─── Streaming path: read SSE deltas, split reasoning/answer live ──────
  const parser = new ThinkParser()
  let content = ''
  let reasoning = ''
  for await (const chunk of parseSseStream(res.body)) {
    // Some providers stream reasoning via a dedicated field (R1); others
    // embed it inline as <think> tags (Qwen3, DeepSeek-V3). Handle both.
    const reasoningDelta = getReasoningDelta(chunk)
    if (reasoningDelta) {
      reasoning += reasoningDelta
      addThinkingChunk(requestId, stage, reasoningDelta)
      continue
    }
    const contentDelta = getContentDelta(chunk)
    if (!contentDelta) continue
    const split = parser.push(contentDelta)
    if (split.reasoning) {
      reasoning += split.reasoning
      addThinkingChunk(requestId, stage, split.reasoning)
    }
    if (split.answer) {
      content += split.answer
      if (streamAnswer) addAnswerChunk(requestId, split.answer)
    }
  }

  return { content: content.trim(), reasoning: reasoning.trim() }
}

/** Helper: split a string into N-sized pieces (for parser chunking). */
function chunkString(s: string, size: number): string[] {
  if (size <= 0) return [s]
  const out: string[] = []
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size))
  return out
}

async function routeTask(apiKey: string, userMessage: string): Promise<string> {
  // Fast keyword-based pre-routing — saves a Groq call for obvious cases and
  // makes sure visual requests go to ui_2d even if the conductor model says
  // otherwise.
  const lower = userMessage.toLowerCase()
  const visualKeywords = ['menu', 'hud', 'ui', 'interface', 'button', 'popup', 'modal', 'card', 'dashboard', 'webpage', 'web page', 'page', 'screen', 'layout', 'landing', 'form', 'navbar', 'sidebar', 'hero', 'banner', 'overlay', 'tooltip', 'toast']
  const shaderKeywords = ['shader', 'glsl', 'hlsl', 'fragment', 'vertex', 'webgl', '3d', 'vfx', 'blender', 'mesh']
  const reviewKeywords = ['review', 'debug', 'fix', 'bug', 'optimize', 'refactor', 'improve']

  if (reviewKeywords.some(k => lower.includes(k))) return 'code_reviewer'
  if (shaderKeywords.some(k => lower.includes(k))) return '3d_graphics'
  if (visualKeywords.some(k => lower.includes(k))) return 'ui_2d'

  // Engine-specific keywords → game_coder (non-visual)
  const engineKeywords = ['unity', 'unreal', 'godot', 'c#', 'c++', 'physics', 'collision', 'enemy ai', 'state machine', 'pathfinding', 'inventory', 'save load', 'gameplay']
  if (engineKeywords.some(k => lower.includes(k))) return 'game_coder'

  try {
    const prompt = ROUTING_PROMPT.replace('{user_message}', userMessage.slice(0, 2000))
    const result = await callGroq(apiKey, CONDUCTOR_MODEL, [
      { role: 'user', content: prompt },
    ], { temperature: 0.3, maxTokens: 32, topP: 0.8, tier: 'draft' })
    const lowerResult = result.toLowerCase()
    const validKeys = ['ui_2d', '3d_graphics', 'game_coder', 'code_reviewer']
    return validKeys.find((k) => lowerResult.includes(k)) || 'game_coder'
  } catch {
    return 'game_coder'
  }
}

interface ChatResult {
  content: string
  agent: string
  tokensUsed: number
  backend: string
  serverName?: string
  testVerdict?: 'pass' | 'fix-needed' | 'skipped' | 'no-code'
  testFixesApplied?: number
  // v16.3: Captured reasoning trace, surfaced live during generation and
  // persisted on the finished message.
  reasoning?: string
}

const MAX_RETRIES = 1  // v1.2: reduced from 2 — timeout protection
const MAX_API_CALLS_PER_REQUEST = 6  // v1.2: safety cap to prevent deep-thinking loops

/**
 * Detect whether an error message indicates the prompt exceeded the model's
 * context window. We check for the standard substrings returned by Groq /
 * OpenAI-compatible APIs.
 */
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

function isRateLimitError(errMsg: string): boolean {
  const lower = errMsg.toLowerCase()
  return (
    lower.includes('status: 429') ||
    lower.includes('429 ') ||
    /\b429\b/.test(lower) ||
    /\brate.?limit/.test(lower) ||           // "rate limit", "rate-limit", "ratelimit"
    /\btoo many requests\b/.test(lower) ||
    /\brequests per (minute|second|day)\b/.test(lower) ||
    /\btokens per (minute|second|day)\b/.test(lower) ||
    /\brpm\b/.test(lower) ||
    /\brps\b/.test(lower) ||
    /\btpm\b/.test(lower) ||
    /\btps\b/.test(lower) ||
    /\brpd\b/.test(lower) ||
    /\btpd\b/.test(lower) ||
    lower.includes('quota exceeded') ||
    lower.includes('quota_exceeded') ||
    lower.includes('limit_reached') ||
    lower.includes('rate_limit_exceeded')
  )
}

// Vercel's maxDuration=60 is a hard ceiling (and the absolute max on the
// Hobby plan regardless of this setting). When a serverless function is
// killed for running too long, Vercel returns an HTML/plaintext error page
// ("An error occurred...") instead of JSON — which crashes any client code
// that assumes every response is JSON. The pipeline now does multiple
// sequential AI calls (validation retries, test-agent, fix passes with
// re-verification), which can add up past 60s on its own. This budget makes
// the pipeline bail out with its best-so-far content well before that,
// guaranteeing we always return valid JSON in time instead of timing out.
// v0.4.1: bumped from 45000 to 50000 — DeepSeek V3 via OpenRouter is slightly
// slower than Groq but still fast enough to complete the full pipeline
// (specialist + JSDOM + review + fix) within this budget.
const TIME_BUDGET_MS = 48000  // v1.2: reduced from 90000 — Vercel Hobby plan kills functions at 60s
const OPTIONAL_CHECK_MIN_MS = 10000  // v1.2: reduced from 15000 — allows more pipeline steps within budget
const FIX_PASS_MIN_MS = 12000  // v1.2: reduced from 18000

function callBudgetMs(timeLeft: () => number, reservedMs = 4000): number {
  // v1.2: lowered ceiling from 55000 to 25000 — with TIME_BUDGET_MS=48000
  // individual calls must be shorter to fit multiple pipeline steps.
  return Math.max(5000, Math.min(25000, timeLeft() - reservedMs))
}

export async function runChat(
  message: string,
  agent: string | null,
  history: { role: string; content: string }[],
  thinkingLevel: number,
  servers: ServerEntry[],
  forceOpenRouterSpecialist = false,
  requestStartTime: number = Date.now(),
  projectFiles: ProjectFile[] = [],
  isFollowUp: boolean = false,
  requestId: string = '',
): Promise<ChatResult> {
  const startTime = requestStartTime
  const timeLeft = () => TIME_BUDGET_MS - (Date.now() - startTime)
  const errors: string[] = []
  const thinking = getThinkingParams(thinkingLevel)
  let bestContent = ''  // v1.2: Track best output so far for timeout fallback
  let apiCallCount = 0  // v1.2: Safety cap on total API calls per request
  // v16.3: Captured reasoning trace from the specialist pass, returned on the
  // ChatResult so the client can persist + re-open it after generation.
  let capturedReasoning = ''

  // v0.5: Build file context for follow-ups. If the user is modifying
  // existing code, prepend the current project files so the specialist
  // sees the actual code instead of a truncated history fragment.
  const tierKey = thinking.tier  // 'draft' | 'standard' | 'extended' | 'ultracode'
  const fileContext = isFollowUp && projectFiles.length > 0
    ? buildFileContext(projectFiles, tierKey)
    : null
  const effectiveMessage = fileContext
    ? `${fileContext.contextBlock}\n\n[USER REQUEST]\n${message}`
    : message
  const modificationSuffix = isFollowUp ? MODIFICATION_MODE_PROMPT : ''

  // ─── Progress: classifying ──────────────────────────────────────────────
  if (requestId) addProgressEvent(requestId, { type: 'status', stage: 'classifying', message: 'Analyzing your message...', progress: 5 })

  // Emergency fallback: the user explicitly opted to switch off Groq after
  // seeing a "Groq is rate-limited, switch backends?" prompt. Single
  // OpenRouter call, no retries/test-agent — this path exists to unblock the
  // user quickly, not to match the full pipeline's quality bar.
  if (forceOpenRouterSpecialist) {
    if (!isOpenRouterConfigured()) {
      throw new Error('Backup model requested but OpenRouter is not configured on the server.')
    }
    const agentKey = agent || 'game_coder'
    const isReviewer = agentKey === 'code_reviewer'
    const systemPrompt = (isReviewer ? CODE_REVIEWER_PROMPT : buildSystemPrompt(thinking.tier, agentKey)) + modificationSuffix
    const messages = buildBudgetedMessages(systemPrompt, history, effectiveMessage, thinking.tier)
    if (requestId) addProgressEvent(requestId, { type: 'status', stage: 'generating', message: 'Generating response...', progress: 30 })
    const orResult = await callOpenRouterStreamed(OPENROUTER_FALLBACK_MODEL, messages, {
      temperature: thinking.temperature,
      maxTokens: thinking.maxTokens,
      topP: thinking.topP,
      timeoutMs: callBudgetMs(timeLeft),
    }, { requestId, stage: 'generating', streamAnswer: true })
    const content = orResult.content
    let displayContent = content
      .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
      .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
      .trim()
    if (!displayContent) displayContent = content
    return {
      content: displayContent,
      agent: agentKey,
      tokensUsed: Math.round(content.split(/\s+/).length * 1.3),
      backend: 'openrouter-fallback',
      serverName: 'OpenRouter (backup model)',
      testVerdict: 'skipped',
      testFixesApplied: 0,
      reasoning: orResult.reasoning || undefined,
    }
  }

  // ─── Extended + Ultra shortcut (v0.4.1) ──────────────────────────────────
  // Normal-Extended and Normal-Ultra both bypass Groq entirely — their token
  // budgets (8K and 12K output + 2.5K input) exceed Groq's 8K TPM org-wide
  // cap on a SINGLE request, so Groq rejects them before the model runs.
  // Route directly to OpenRouter DeepSeek V3 (GPT-4.5-class, free) and run
  // the full quality pipeline (validation retries + test agent + fix passes).
  if (thinking.tier === 'ultracode' || thinking.tier === 'extended') {
    if (!isOpenRouterConfigured()) {
      throw new ModelUnavailableError(
        'normal',
        'ultra',
        'Ultra-tier requires OpenRouter (free). Add OPENROUTER_API_KEY in Vercel env vars. Groq\u2019s free tier cannot serve Ultra requests.',
      )
    }
    try {
      let agentKey = agent || 'game_coder'
      // Route via keyword pre-router (no Groq call needed for routing)
      const lower = message.toLowerCase()
      const visualKeywords = ['menu', 'hud', 'ui', 'interface', 'button', 'popup', 'modal', 'card', 'dashboard', 'webpage', 'web page', 'page', 'screen', 'layout', 'landing', 'form', 'navbar', 'sidebar', 'hero', 'banner', 'overlay', 'tooltip', 'toast']
      const shaderKeywords = ['shader', 'glsl', 'hlsl', 'fragment', 'vertex', 'webgl', '3d', 'vfx', 'blender', 'mesh']
      const reviewKeywords = ['review', 'debug', 'fix', 'bug', 'optimize', 'refactor', 'improve']
      if (reviewKeywords.some(k => lower.includes(k))) agentKey = 'code_reviewer'
      else if (shaderKeywords.some(k => lower.includes(k))) agentKey = '3d_graphics'
      else if (visualKeywords.some(k => lower.includes(k))) agentKey = 'ui_2d'
      if (!AGENT_EXPERTISE[agentKey]) agentKey = 'game_coder'

      const isReviewer = agentKey === 'code_reviewer'
      const systemPrompt = (isReviewer ? CODE_REVIEWER_PROMPT : buildSystemPrompt(thinking.tier, agentKey)) + modificationSuffix
      const messages = buildBudgetedMessages(systemPrompt, history, effectiveMessage, thinking.tier)
      const specialistTier: SpecialistTier = thinking.tier === 'ultracode' ? 'normal-ultra' : 'normal-extended'

      // ─── Progress: generating ────────────────────────────────────────────
      if (requestId) addProgressEvent(requestId, { type: 'status', stage: 'generating', message: 'Generating response...', progress: 30 })

      apiCallCount++
      let specialistResult = await callSpecialist(messages, specialistTier, {
        temperature: thinking.temperature,
        maxTokens: thinking.maxTokens,
        topP: thinking.topP,
        timeoutMs: callBudgetMs(timeLeft, 6000),
        requestId,
        stage: 'generating',
        streamAnswer: true,
      })
      let content = specialistResult.content
      if (specialistResult.reasoning) capturedReasoning = specialistResult.reasoning
      bestContent = content

      // ─── Validation retry loop (same as non-Ultra) ────────────────────
      if (!isReviewer) {
        // ─── Progress: validating ────────────────────────────────────────
        if (requestId) addProgressEvent(requestId, { type: 'status', stage: 'validating', message: 'Validating output quality...', progress: 50 })
        for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
          if (timeLeft() < OPTIONAL_CHECK_MIN_MS) break
          const validation = validateOutput(content, thinking.tier, agentKey)
          if (validation.valid) break
          const rePrompt = buildRePrompt(validation.failures)
          const truncatedPrev = stripPipelineMarkers(content).slice(0, 6000)
          const retrySystem = buildRetrySystemPrompt(thinking.tier, agentKey)
          const retryMessages: { role: string; content: string }[] = [
            { role: 'system', content: retrySystem },
            { role: 'assistant', content: truncatedPrev },
            { role: 'user', content: truncateMessage(rePrompt, 4000) },
          ]
          apiCallCount++
          if (apiCallCount > MAX_API_CALLS_PER_REQUEST) break
          const retryResult = await callSpecialistForFix(retryMessages, specialistTier, specialistResult.backend, {
            temperature: thinking.temperature,
            maxTokens: thinking.maxTokens,
            topP: thinking.topP,
            timeoutMs: callBudgetMs(timeLeft),
          })
          content = retryResult.content
          bestContent = content
          specialistResult = retryResult
        }
      }

      // ─── Test agent: QA review + bug fix pass(es) ────────────────────
      const normalQualityConfig = NORMAL_QUALITY_CONFIG[thinking.tier]
      let testVerdict: 'pass' | 'fix-needed' | 'skipped' | 'no-code' = 'skipped'
      let testFixesApplied = 0
      if (!isReviewer && normalQualityConfig.maxFixPasses > 0 && timeLeft() > OPTIONAL_CHECK_MIN_MS) {
        // ─── Progress: testing ────────────────────────────────────────────
        if (requestId) addProgressEvent(requestId, { type: 'status', stage: 'testing', message: 'Running quality checks...', progress: 65 })
        let testResult = await testCode(message, content, servers, thinking.tier)

        // v10: Run critique pass — finds specific, actionable issues the test agent might miss
        // v1.2: Critique always runs in Ultra/Extended path (tier is already filtered above)
        if (timeLeft() > OPTIONAL_CHECK_MIN_MS) {
          try {
            const critique = await critiqueCode(message, content, servers)
            if (critique.issues.length > 0) {
              console.log(`[TridentAI] Critique found ${critique.issues.length} additional issues`)
              const critiqueIssues = critique.issues.map(iss => ({
                severity: 'major' as const,
                description: `${iss.issue} — ${iss.fix}`,
              }))
              testResult = {
                ...testResult,
                issues: [...testResult.issues, ...critiqueIssues],
                verdict: 'fix-needed' as const,
              }
            }
          } catch (e) {
            // Non-fatal — critique failure shouldn't block the pipeline
          }
        }

        testVerdict = testResult.verdict
        let fixPassesUsed = 0

        while (testVerdict === 'fix-needed' && testResult.issues.length > 0 && fixPassesUsed < normalQualityConfig.maxFixPasses && timeLeft() > FIX_PASS_MIN_MS) {
          // ─── Progress: fixing ──────────────────────────────────────────
          if (requestId) addProgressEvent(requestId, { type: 'status', stage: 'fixing', message: 'Applying improvements...', progress: 75 })
          const fixPrompt = buildTestFixPrompt(testResult.issues)
          const truncatedPrev = stripPipelineMarkers(content).slice(0, 6000)
          const fixSystem = buildRetrySystemPrompt(thinking.tier, agentKey)
          const fixMessages: { role: string; content: string }[] = [
            { role: 'system', content: fixSystem },
            { role: 'assistant', content: truncatedPrev },
            { role: 'user', content: truncateMessage(fixPrompt, 4000) },
          ]
          apiCallCount++
          if (apiCallCount > MAX_API_CALLS_PER_REQUEST) break
          const fixResult = await callSpecialistForFix(fixMessages, specialistTier, specialistResult.backend, {
            temperature: thinking.temperature,
            maxTokens: thinking.maxTokens,
            topP: thinking.topP,
            timeoutMs: callBudgetMs(timeLeft),
          })
          fixPassesUsed++

          if (fixResult.content.split('\n').length >= content.split('\n').length * 0.8) {
            content = fixResult.content
            bestContent = content
            specialistResult = fixResult
            testFixesApplied += testResult.issues.length
            testVerdict = 'pass'
          } else {
            break
          }

          if (!normalQualityConfig.verifyAfterFix) break
          if (timeLeft() < OPTIONAL_CHECK_MIN_MS) break
          testResult = await testCode(message, content, servers, thinking.tier)
          if (testResult.verdict !== 'fix-needed') { testVerdict = testResult.verdict === 'pass' ? 'pass' : testVerdict; break }
          testVerdict = 'fix-needed'
        }
      }

      let displayContent = content
        .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
        .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
        .trim()
      if (!displayContent) displayContent = content

      return {
        content: displayContent,
        agent: agentKey,
        tokensUsed: Math.round(content.split(/\s+/).length * 1.3),
        backend: specialistResult.backend,
        serverName: specialistResult.serverName,
        testVerdict,
        testFixesApplied,
        reasoning: capturedReasoning || specialistResult.reasoning || undefined,
      }
    } catch (e: unknown) {
      const errMsg = e instanceof Error ? e.message : String(e)
      console.error('[TridentAI] Ultra path failed:', errMsg)
      if (e instanceof ModelUnavailableError) throw e
      // Fall through to the non-Ultra server loop as a last resort.
      errors.push(`Ultra path: ${errMsg}`)
    }
  }

  for (const server of servers) {
    try {
      const apiKey = server.key

      let agentKey = agent || await routeTask(apiKey, message)
      if (!AGENT_EXPERTISE[agentKey]) agentKey = 'game_coder'

      const isReviewer = agentKey === 'code_reviewer'
      const systemPrompt = (isReviewer
        ? CODE_REVIEWER_PROMPT
        : buildSystemPrompt(thinking.tier, agentKey)) + modificationSuffix

      // Build a context-budgeted message list — this is the fix for the
      // "your message is too long" error. Even if a previous assistant
      // response contained a 30KB HTML file, we cap history so the total
      // prompt stays under MAX_PROMPT_CHARS.
      let messages = buildBudgetedMessages(systemPrompt, history, effectiveMessage, thinking.tier)

      // ─── Progress: generating ──────────────────────────────────────────
      if (requestId) addProgressEvent(requestId, { type: 'status', stage: 'generating', message: 'Generating response...', progress: 30 })

      apiCallCount++
      // Primary specialist pass — stream BOTH reasoning and answer live so the
      // UI shows the Thinking panel and the answer bubble filling in together.
      // (Subsequent retry/test/fix passes below are NOT streamed — their output
      // is intermediate and would just flicker in the answer bubble.)
      let content: string
      {
        const streamed = await callGroqStreamed(apiKey, SPECIALIST_MODEL, messages, thinking, callBudgetMs(timeLeft), {
          requestId, stage: 'generating', streamAnswer: true,
        })
        content = streamed.content
        capturedReasoning = streamed.reasoning || capturedReasoning
      }
      bestContent = content

      // ─── Validation retry loop (compact retry prompt) ──────────────────
      // v0.4: Strip pipeline markers before sending prev output to retry —
      // saves ~200-400 tokens AND helps the model focus on the actual code
      // rather than the metadata blocks.
      if (!isReviewer && thinking.tier !== 'draft') {
        // ─── Progress: validating ──────────────────────────────────────────
        if (requestId) addProgressEvent(requestId, { type: 'status', stage: 'validating', message: 'Validating output quality...', progress: 50 })
        for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
          if (timeLeft() < OPTIONAL_CHECK_MIN_MS) break // not enough time left for another round-trip
          const validation = validateOutput(content, thinking.tier, agentKey)
          if (validation.valid) break
          const rePrompt = buildRePrompt(validation.failures)
          const truncatedPrev = truncateMessage(stripPipelineMarkers(content), 6000)
          // Use the compact retry system prompt — saves ~2.8K-4.8K tokens
          // per retry vs re-sending the full tier prompt.
          const retrySystem = buildRetrySystemPrompt(thinking.tier, agentKey)
          const retryMessages: { role: string; content: string }[] = [
            { role: 'system', content: retrySystem },
            { role: 'assistant', content: truncatedPrev },
            { role: 'user', content: truncateMessage(rePrompt, 4000) },
          ]
          apiCallCount++
          if (apiCallCount > MAX_API_CALLS_PER_REQUEST) break
          content = await callGroq(apiKey, SPECIALIST_MODEL, retryMessages, thinking, callBudgetMs(timeLeft))
          bestContent = content
        }
      }

      // ─── Test agent: QA review + bug fix pass(es) ──────────────────────
      // v0.4: JSDOM execution testing now runs FIRST inside testCode(),
      // catching real runtime bugs that an LLM "imagining" the code misses.
      // Fix-pass input also strips pipeline markers (cleaner context).
      const normalQualityConfig = NORMAL_QUALITY_CONFIG[thinking.tier]
      let testVerdict: 'pass' | 'fix-needed' | 'skipped' | 'no-code' = 'skipped'
      let testFixesApplied = 0
      if (!isReviewer && thinking.tier !== 'draft' && normalQualityConfig.maxFixPasses > 0 && timeLeft() > OPTIONAL_CHECK_MIN_MS) {
        // ─── Progress: testing ──────────────────────────────────────────
        if (requestId) addProgressEvent(requestId, { type: 'status', stage: 'testing', message: 'Running quality checks...', progress: 65 })
        let testResult = await testCode(message, content, servers, thinking.tier)

        // v10: Run critique pass
        // v1.2: Skip critique for standard tier — saves one API call, reduces timeout risk
        if (timeLeft() > OPTIONAL_CHECK_MIN_MS && thinking.tier !== 'standard') {
          try {
            const critique = await critiqueCode(message, content, servers)
            if (critique.issues.length > 0) {
              console.log(`[TridentAI] Critique found ${critique.issues.length} additional issues`)
              const critiqueIssues = critique.issues.map(iss => ({
                severity: 'major' as const,
                description: `${iss.issue} — ${iss.fix}`,
              }))
              testResult = {
                ...testResult,
                issues: [...testResult.issues, ...critiqueIssues],
                verdict: 'fix-needed' as const,
              }
            }
          } catch (e) {
            // Non-fatal
          }
        }

        testVerdict = testResult.verdict
        let fixPassesUsed = 0

        while (testVerdict === 'fix-needed' && testResult.issues.length > 0 && fixPassesUsed < normalQualityConfig.maxFixPasses && timeLeft() > FIX_PASS_MIN_MS) {
          // ─── Progress: fixing ──────────────────────────────────────────
          if (requestId) addProgressEvent(requestId, { type: 'status', stage: 'fixing', message: 'Applying improvements...', progress: 75 })
          const fixPrompt = buildTestFixPrompt(testResult.issues)
          const truncatedPrev = truncateMessage(stripPipelineMarkers(content), 6000)
          const fixSystem = buildRetrySystemPrompt(thinking.tier, agentKey)
          const fixMessages: { role: string; content: string }[] = [
            { role: 'system', content: fixSystem },
            { role: 'assistant', content: truncatedPrev },
            { role: 'user', content: truncateMessage(fixPrompt, 4000) },
          ]
          apiCallCount++
          if (apiCallCount > MAX_API_CALLS_PER_REQUEST) break
          const fixedContent = await callGroq(apiKey, SPECIALIST_MODEL, fixMessages, thinking, callBudgetMs(timeLeft))
          fixPassesUsed++

          // Only accept the fix if it's at least as long as the original
          // (a fix shouldn't truncate the output).
          if (fixedContent.split('\n').length >= content.split('\n').length * 0.8) {
            content = fixedContent
            bestContent = content
            testFixesApplied += testResult.issues.length
            testVerdict = 'pass'
          } else {
            break // fix was truncated — keep original, stop looping
          }

          if (!normalQualityConfig.verifyAfterFix) break

          // Re-verify the fix actually worked instead of trusting it blindly.
          if (timeLeft() < OPTIONAL_CHECK_MIN_MS) break
          testResult = await testCode(message, content, servers, thinking.tier)
          if (testResult.verdict !== 'fix-needed') { testVerdict = testResult.verdict === 'pass' ? 'pass' : testVerdict; break }
          testVerdict = 'fix-needed' // loop continues if budget allows
        }
      }

      let displayContent = content
        .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
        .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
        .trim()

      if (!displayContent) displayContent = content

      return {
        content: displayContent,
        agent: agentKey,
        tokensUsed: Math.round(content.split(/\s+/).length * 1.3),
        backend: 'groq',
        serverName: server.name,
        testVerdict,
        testFixesApplied,
        reasoning: capturedReasoning || undefined,
      }
    } catch (e: unknown) {
      const errMsg = e instanceof Error ? e.message : String(e)
      console.error(`[TridentAI] ${server.name} failed:`, errMsg)
      errors.push(`${server.name}: ${errMsg}`)

      // Context-length error: retry this SAME server with NO history before
      // moving on to the next server. This handles the case where the user's
      // message alone is fine but the accumulated history blew the limit.
      if (isContextLengthError(errMsg)) {
        try {
          const agentKey = agent || 'game_coder'
          const isReviewer = agentKey === 'code_reviewer'
          const systemPrompt = isReviewer
            ? CODE_REVIEWER_PROMPT
            : buildSystemPrompt(thinking.tier, agentKey)
          const noHistoryMessages = buildBudgetedMessages(systemPrompt, [], effectiveMessage, thinking.tier)
          const content = await callGroq(server.key, SPECIALIST_MODEL, noHistoryMessages, thinking, callBudgetMs(timeLeft))
          let displayContent = content
            .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
            .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
            .trim()
          if (!displayContent) displayContent = content
          return {
            content: displayContent,
            agent: agentKey,
            tokensUsed: Math.round(content.split(/\s+/).length * 1.3),
            backend: 'groq',
            serverName: `${server.name} (no-history)`,
            reasoning: capturedReasoning || undefined,
          }
        } catch (e2: unknown) {
          const e2Msg = e2 instanceof Error ? e2.message : String(e2)
          console.error(`[TridentAI] ${server.name} no-history retry failed:`, e2Msg)
          errors.push(`${server.name} (no-history): ${e2Msg}`)
        }
      }

      // Keep trying the remaining servers/keys — a rate or size limit on one
      // key doesn't mean the others are limited too (Groq limits apply per
      // account, and each key here may belong to a different account).
      continue
    }
  }

  const allErrors = errors.join(' ')
  if (isContextLengthError(allErrors)) {
    // v0.4: Honest message — the old "conversation got too long" was misleading;
    // real cause is usually Groq TPM exhaustion or actual context overflow.
    throw new Error(
      'The AI\u2019s context window is full. Please start a new chat (sidebar \u2192 New Chat), or send a shorter message without pasted code.',
    )
  }

  // Rate limit on Groq: try OpenRouter fallback before showing the prompt
  if (isRateLimitError(allErrors)) {
    if (isOpenRouterConfigured()) {
      console.log('[TridentAI] Groq rate-limited, automatically falling back to OpenRouter')
      const agentKey = agent || 'game_coder'
      const isReviewer = agentKey === 'code_reviewer'
      const systemPrompt = (isReviewer ? CODE_REVIEWER_PROMPT : buildSystemPrompt(thinking.tier, agentKey)) + modificationSuffix
      const messages = buildBudgetedMessages(systemPrompt, history, effectiveMessage, thinking.tier)
      apiCallCount++
      let content = await callOpenRouter(OPENROUTER_FALLBACK_MODEL, messages, {
        temperature: thinking.temperature,
        maxTokens: thinking.maxTokens,
        topP: thinking.topP,
        timeoutMs: callBudgetMs(timeLeft),
      })
      bestContent = content

      // Same quality safety net as the main Groq path — Groq being
      // rate-limited doesn't mean OpenRouter is, so we still validate and
      // test the output instead of shipping a raw, unchecked single-shot
      // response (which is what made fallback output "usually unplayable").
      // v0.4: JSDOM testing now runs inside testCode(); fix-pass input strips
      // pipeline markers for cleaner context.
      if (!isReviewer && thinking.tier !== 'draft') {
        for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
          if (timeLeft() < OPTIONAL_CHECK_MIN_MS) break // not enough time left for another round-trip
          const validation = validateOutput(content, thinking.tier, agentKey)
          if (validation.valid) break
          const rePrompt = buildRePrompt(validation.failures)
          const truncatedPrev = truncateMessage(stripPipelineMarkers(content), 6000)
          const retrySystem = buildRetrySystemPrompt(thinking.tier, agentKey)
          const retryMessages = [
            { role: 'system', content: retrySystem },
            { role: 'assistant', content: truncatedPrev },
            { role: 'user', content: truncateMessage(rePrompt, 4000) },
          ]
          apiCallCount++
          if (apiCallCount > MAX_API_CALLS_PER_REQUEST) break
          content = await callOpenRouter(OPENROUTER_FALLBACK_MODEL, retryMessages, {
            temperature: thinking.temperature,
            maxTokens: thinking.maxTokens,
            topP: thinking.topP,
            timeoutMs: callBudgetMs(timeLeft),
          })
          bestContent = content
        }
      }

      let testVerdict: 'pass' | 'fix-needed' | 'skipped' | 'no-code' = 'skipped'
      let testFixesApplied = 0
      if (!isReviewer && thinking.tier !== 'draft' && timeLeft() > OPTIONAL_CHECK_MIN_MS) {
        const testResult = await testCode(message, content, servers, thinking.tier)
        testVerdict = testResult.verdict
        if (testVerdict === 'fix-needed' && testResult.issues.length > 0 && timeLeft() > FIX_PASS_MIN_MS) {
          apiCallCount++
          if (apiCallCount > MAX_API_CALLS_PER_REQUEST) {
            // Skip fix pass — already at API call limit
          } else {
          const fixPrompt = buildTestFixPrompt(testResult.issues)
          // v0.4: Strip pipeline markers + use 6000-char budget (was 2000)
          const truncatedPrev = truncateMessage(stripPipelineMarkers(content), 6000)
          const fixSystem = buildRetrySystemPrompt(thinking.tier, agentKey)
          const fixMessages = [
            { role: 'system', content: fixSystem },
            { role: 'assistant', content: truncatedPrev },
            { role: 'user', content: truncateMessage(fixPrompt, 4000) },
          ]
          const fixedContent = await callOpenRouter(OPENROUTER_FALLBACK_MODEL, fixMessages, {
            temperature: thinking.temperature,
            maxTokens: thinking.maxTokens,
            topP: thinking.topP,
            timeoutMs: callBudgetMs(timeLeft),
          })
          if (fixedContent.split('\n').length >= content.split('\n').length * 0.8) {
            content = fixedContent
            bestContent = content
            testFixesApplied = testResult.issues.length
            testVerdict = 'pass'
          }
          } // end else (apiCallCount within limit)
        }
      }

      let displayContent = content
        .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
        .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
        .trim()
      if (!displayContent) displayContent = content
      return {
        content: displayContent,
        agent: agentKey,
        tokensUsed: Math.round(content.split(/\s+/).length * 1.3),
        backend: 'openrouter-fallback',
        serverName: 'OpenRouter (automatic fallback from rate limit)',
        testVerdict,
        testFixesApplied,
      }
    }
    // v0.4: Honest message — tells user exactly what to do.
    throw new ModelUnavailableError(
      'normal',
      SPECIALIST_MODEL,
      'All Groq servers are rate-limited. Add OPENROUTER_API_KEY (free) in Vercel env vars to enable automatic fallback, or wait 30\u201360 seconds and retry.',
    )
  }
  
  // v1.2: Best-so-far fallback — if the pipeline partially completed but
  // we ran out of time or API call budget, return the best content we have
  // instead of throwing a generic error.
  if (bestContent) {
    let displayContent = bestContent
      .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
      .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
      .trim()
    if (!displayContent) displayContent = bestContent
    console.warn('[TridentAI] Returning best-so-far content after pipeline bailout')
    return {
      content: displayContent,
      agent: agent || 'game_coder',
      tokensUsed: Math.round(bestContent.split(/\s+/).length * 1.3),
      backend: 'groq',
      serverName: 'best-so-far (timeout fallback)',
      testVerdict: 'skipped',
      testFixesApplied: 0,
    }
  }

  if (allErrors.includes('401') || allErrors.includes('403') || allErrors.toLowerCase().includes('forbidden') || allErrors.toLowerCase().includes('unauthorized')) {
    throw new Error('API access issue. Please check your Groq key in Settings → Custom Key, or try a different server.')
  }
  throw new Error('Could not get a response from any server. Please check your connection and try again.')
}

// ─── Tritos chat runner — separate model track, not a thinking tier ────────
// Scale-adaptive pipeline (see TRITOS_SCALE_CONFIG in lib/tritos.ts):
//   1. Tritos PromptForge (OpenRouter, falls back to Groq 20b) — small upgrader
//   2. Routing (keyword + 20b fallback)
//   3. Specialist generates with skeptical prompt (Groq 120b)
//   4. Playtest (OpenRouter, falls back to Groq 20b) — simulates using the code.
//      Ultra scale also runs an adversarial edge-case persona.
//   5. Fix pass(es) if bugs found — up to TRITOS_SCALE_CONFIG[scale].maxFixPasses.
//      Extended/Ultra re-verify with another playtest after each fix instead
//      of trusting it blindly.
export class ModelUnavailableError extends Error {
  constructor(public modelTrack: 'normal' | 'tritos', public failedModel: string, message: string) {
    super(message)
    this.name = 'ModelUnavailableError'
  }
}

export async function runChatTritos(
  message: string,
  agent: string | null,
  history: { role: string; content: string }[],
  servers: ServerEntry[],
  scale: TritosScale = 'standard',
  forceOpenRouterSpecialist = false,
  requestStartTime: number = Date.now(),
  projectFiles: ProjectFile[] = [],
  isFollowUp: boolean = false,
  requestId: string = '',
): Promise<ChatResult> {
  const startTime = requestStartTime
  const timeLeft = () => TIME_BUDGET_MS - (Date.now() - startTime)
  const errors: string[] = []
  const config = TRITOS_SCALE_CONFIG[scale]
  let bestContent = ''  // v1.2: Track best output so far for timeout fallback
  let apiCallCount = 0  // v1.2: Safety cap on total API calls per request
  // v16.3: Captured reasoning trace from the specialist pass.
  let capturedReasoning = ''

  // v0.5: Build file context for follow-ups (same as runChat).
  const tierKey = `tritos-${scale}`  // 'tritos-standard' | 'tritos-extended' | 'tritos-ultra'
  const fileContext = isFollowUp && projectFiles.length > 0
    ? buildFileContext(projectFiles, tierKey)
    : null
  const effectiveMessage = fileContext
    ? `${fileContext.contextBlock}\n\n[USER REQUEST]\n${message}`
    : message
  const modificationSuffix = isFollowUp ? MODIFICATION_MODE_PROMPT : ''

  // ─── Progress: classifying ──────────────────────────────────────────────
  if (requestId) addProgressEvent(requestId, { type: 'status', stage: 'classifying', message: 'Analyzing your message...', progress: 5 })

  // Emergency fallback: same idea as runChat's — user opted to switch off
  // Groq. Tritos's OWN specialist call (the skeptical prompt) moves to
  // OpenRouter for this one request.
  if (forceOpenRouterSpecialist) {
    if (!isOpenRouterConfigured()) {
      throw new Error('Backup model requested but OpenRouter is not configured on the server.')
    }
    const agentKey = agent || 'game_coder'
    const systemPrompt = TRITOS_SPECIALIST_PROMPT + '\n' + (AGENT_EXPERTISE[agentKey] || AGENT_EXPERTISE.game_coder) + modificationSuffix
    const tritosHistory: { role: string; content: string }[] = []
    for (const m of history.slice(-2)) {
      const cleaned = m.role === 'assistant' ? stripPipelineMarkers(m.content) : m.content
      tritosHistory.push({ role: m.role, content: truncateMessage(cleaned, scale === "ultra" || scale === "extended" ? 6000 : 3000) })
    }
    const specialistMessages: { role: string; content: string }[] = [
      { role: 'system', content: systemPrompt },
      ...tritosHistory,
      { role: 'user', content: truncateMessage(effectiveMessage, 2000) },
    ]
    const content = await callOpenRouter(OPENROUTER_FALLBACK_MODEL, specialistMessages, {
      temperature: 0.65,
      maxTokens: config.specialistMaxTokens,
      topP: 0.92,
      timeoutMs: callBudgetMs(timeLeft),
    })
    let displayContent = content
      .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
      .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
      .trim()
    if (!displayContent) displayContent = content
    return {
      content: displayContent,
      agent: agentKey,
      tokensUsed: Math.round(content.split(/\s+/).length * 1.3),
      backend: 'openrouter-fallback',
      serverName: 'OpenRouter (backup model)',
      testVerdict: 'skipped',
      testFixesApplied: 0,
    }
  }
  const tritosThinking: ThinkingParams = {
    temperature: 0.65,
    maxTokens: config.specialistMaxTokens,
    topP: 0.92,
    tier: 'ultracode',  // Tritos IS the top quality tier
  }

  // ─── Tritos Extended + Ultra shortcut (v0.4.1) ───────────────────────────
  // Both Tritos Extended and Ultra bypass Groq — their token budgets
  // (8K and 12K output + input) exceed Groq's 8K TPM org-wide cap on a
  // single request. Route directly to OpenRouter DeepSeek V3 (free) and
  // run the full playtest + fix-pass pipeline on that.
  if (scale === 'ultra' || scale === 'extended') {
    if (!isOpenRouterConfigured()) {
      throw new ModelUnavailableError(
        'tritos',
        scale,
        `Tritos ${scale} requires OpenRouter (free). Add OPENROUTER_API_KEY in Vercel env vars. Groq\u2019s free tier cannot serve ${scale} requests (8K TPM cap is too small).`,
      )
    }
    try {
      let agentKey = agent || 'game_coder'
      // Keyword-based routing (no Groq call)
      const lower = message.toLowerCase()
      const visualKeywords = ['menu', 'hud', 'ui', 'interface', 'button', 'popup', 'modal', 'card', 'dashboard', 'webpage', 'web page', 'page', 'screen', 'layout', 'landing', 'form', 'navbar', 'sidebar', 'hero', 'banner', 'overlay', 'tooltip', 'toast']
      const shaderKeywords = ['shader', 'glsl', 'hlsl', 'fragment', 'vertex', 'webgl', '3d', 'vfx', 'blender', 'mesh']
      const reviewKeywords = ['review', 'debug', 'fix', 'bug', 'optimize', 'refactor', 'improve']
      if (reviewKeywords.some(k => lower.includes(k))) agentKey = 'code_reviewer'
      else if (shaderKeywords.some(k => lower.includes(k))) agentKey = '3d_graphics'
      else if (visualKeywords.some(k => lower.includes(k))) agentKey = 'ui_2d'
      if (!AGENT_EXPERTISE[agentKey]) agentKey = 'game_coder'

      const systemPrompt = TRITOS_SPECIALIST_PROMPT + '\n' + (AGENT_EXPERTISE[agentKey] || AGENT_EXPERTISE.game_coder) + modificationSuffix
      const tritosHistory: { role: string; content: string }[] = []
      const recent = history.slice(-2)
      for (const m of recent) {
        const cleaned = m.role === 'assistant' ? stripPipelineMarkers(m.content) : m.content
        tritosHistory.push({ role: m.role, content: truncateMessage(cleaned, scale === "ultra" || scale === "extended" ? 6000 : 3000) })
      }
      const safeUser = truncateMessage(effectiveMessage, 2000)
      const specialistMessages: { role: string; content: string }[] = [
        { role: 'system', content: systemPrompt },
        ...tritosHistory,
        { role: 'user', content: safeUser },
      ]
      const specialistTier: SpecialistTier = scale === 'ultra' ? 'tritos-ultra' : 'tritos-extended'

      // ─── Progress: generating ────────────────────────────────────────────
      if (requestId) addProgressEvent(requestId, { type: 'status', stage: 'generating', message: 'Generating response...', progress: 30 })

      apiCallCount++
      let specialistResult = await callSpecialist(specialistMessages, specialistTier, {
        temperature: tritosThinking.temperature,
        maxTokens: tritosThinking.maxTokens,
        topP: tritosThinking.topP,
        timeoutMs: callBudgetMs(timeLeft, 6000),
        requestId,
        stage: 'generating',
        streamAnswer: true,
      })
      let content = specialistResult.content
      if (specialistResult.reasoning) capturedReasoning = specialistResult.reasoning
      bestContent = content

      // ─── Playtest (now with JSDOM execution testing inside) ────────────
      // ─── Progress: testing ──────────────────────────────────────────────
      if (requestId) addProgressEvent(requestId, { type: 'status', stage: 'testing', message: 'Running quality checks...', progress: 60 })
      let playtestResult = timeLeft() > OPTIONAL_CHECK_MIN_MS
        ? await playtestCode(message, content, servers, scale)
        : { verdict: 'skipped' as const, issues: [], reason: 'not enough time left to playtest' }

      let testVerdict: 'pass' | 'fix-needed' | 'skipped' | 'no-code' = 'skipped'
      let testFixesApplied = 0
      let fixPassesUsed = 0

      while (playtestResult.verdict === 'fix' && fixPassesUsed < config.maxFixPasses && timeLeft() > FIX_PASS_MIN_MS) {
        // ─── Progress: fixing ────────────────────────────────────────────
        if (requestId) addProgressEvent(requestId, { type: 'status', stage: 'fixing', message: 'Applying improvements...', progress: 75 })
        const hasRealBugs = playtestResult.issues.some(i => i.severity === 'critical' || i.severity === 'major')
        if (!hasRealBugs) {
          testVerdict = 'pass'
          console.log(`[Tritos Ultra] ${playtestResult.issues.length} minor issue(s) found, not fixing (saves tokens)`)
          break
        }

        testVerdict = 'fix-needed'
        const fixPrompt = buildTritosFixPrompt(playtestResult.issues)
        // v0.4: Strip pipeline markers + use 6000-char budget (was 2000)
        const truncatedPrev = truncateMessage(stripTritosPipelineMarkers(content), 6000)

        const fixMessages: { role: string; content: string }[] = [
          { role: 'system', content: systemPrompt },
          { role: 'assistant', content: truncatedPrev },
          { role: 'user', content: truncateMessage(fixPrompt, 4000) },
        ]

        const fixThinking: ThinkingParams = { temperature: 0.5, maxTokens: config.specialistMaxTokens, topP: 0.88, tier: 'ultracode' }
        apiCallCount++
        if (apiCallCount > MAX_API_CALLS_PER_REQUEST) break
        const fixResult = await callSpecialistForFix(fixMessages, specialistTier, specialistResult.backend, {
          temperature: fixThinking.temperature,
          maxTokens: fixThinking.maxTokens,
          topP: fixThinking.topP,
          timeoutMs: callBudgetMs(timeLeft),
        })
        fixPassesUsed++

        const originalLines = content.split('\n').length
        const fixedLines = fixResult.content.split('\n').length
        if (fixedLines < originalLines * 0.8) {
          // Fix was truncated — keep original, append disclaimer, stop looping.
          const bugList = playtestResult.issues
            .map((iss, i) => `${i + 1}. [${iss.severity.toUpperCase()}]${iss.line && iss.line !== 'N/A' ? ` (line ${iss.line})` : ''} ${iss.description}`)
            .join('\n')
          content = content + `\n\n---\n\n**[Tritos Playtest Note]** Found ${playtestResult.issues.length} bug${playtestResult.issues.length === 1 ? '' : 's'} but the fix pass was too long to apply. Known issues:\n\n${bugList}\n\nPlease review and address manually.`
          bestContent = content
          testVerdict = 'fix-needed'
          break
        }

        content = fixResult.content
        bestContent = content
        specialistResult = fixResult
        testFixesApplied += playtestResult.issues.length
        testVerdict = 'pass'

        if (!config.verifyAfterFix) break

        if (timeLeft() < OPTIONAL_CHECK_MIN_MS) break
        playtestResult = await playtestCode(message, content, servers, scale)
        if (playtestResult.verdict !== 'fix') break
        testVerdict = 'fix-needed'
      }

      if (playtestResult.verdict === 'ship' && testVerdict === 'skipped') {
        testVerdict = 'pass'
      }

      let displayContent = content
        .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
        .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
        .trim()
      if (!displayContent) displayContent = content

      return {
        content: displayContent,
        agent: agentKey,
        tokensUsed: Math.round(content.split(/\s+/).length * 1.3),
        backend: specialistResult.backend,
        serverName: specialistResult.serverName,
        testVerdict,
        testFixesApplied,
        reasoning: capturedReasoning || specialistResult.reasoning || undefined,
      }
    } catch (e: unknown) {
      const errMsg = e instanceof Error ? e.message : String(e)
      console.error('[Tritos Ultra] path failed:', errMsg)
      if (e instanceof ModelUnavailableError) throw e
      errors.push(`Tritos Ultra path: ${errMsg}`)
      // Fall through to the non-Ultra server loop as a last resort.
    }
  }

  for (const server of servers) {
    try {
      const apiKey = server.key

      let agentKey = agent || await routeTask(apiKey, message)
      if (!AGENT_EXPERTISE[agentKey]) agentKey = 'game_coder'

      const systemPrompt = TRITOS_SPECIALIST_PROMPT + '\n' + (AGENT_EXPERTISE[agentKey] || AGENT_EXPERTISE.game_coder) + modificationSuffix

      const tritosHistory: { role: string; content: string }[] = []
      const recent = history.slice(-2)
      for (const m of recent) {
        const cleaned = m.role === 'assistant' ? stripPipelineMarkers(m.content) : m.content
        tritosHistory.push({ role: m.role, content: truncateMessage(cleaned, scale === "ultra" || scale === "extended" ? 6000 : 3000) })
      }

      const safeUser = truncateMessage(effectiveMessage, 2000)
      const specialistMessages: { role: string; content: string }[] = [
        { role: 'system', content: systemPrompt },
        ...tritosHistory,
        { role: 'user', content: safeUser },
      ]

      // ─── Progress: generating ──────────────────────────────────────────
      if (requestId) addProgressEvent(requestId, { type: 'status', stage: 'generating', message: 'Generating response...', progress: 30 })

      apiCallCount++
      // Primary specialist pass — stream reasoning + answer live.
      let content: string
      {
        const streamed = await callGroqStreamed(apiKey, SPECIALIST_MODEL, specialistMessages, tritosThinking, callBudgetMs(timeLeft), {
          requestId, stage: 'generating', streamAnswer: true,
        })
        content = streamed.content
        capturedReasoning = streamed.reasoning || capturedReasoning
      }
      bestContent = content

      // ─── Playtest (scale-aware: Ultra also runs the edge-case persona) ────
      // v0.4: JSDOM execution testing now runs FIRST inside playtestCode(),
      // catching real runtime bugs that the LLM playtester would miss.
      // ─── Progress: testing ──────────────────────────────────────────────
      if (requestId) addProgressEvent(requestId, { type: 'status', stage: 'testing', message: 'Running quality checks...', progress: 60 })
      let playtestResult = timeLeft() > OPTIONAL_CHECK_MIN_MS
        ? await playtestCode(message, content, servers, scale)
        : { verdict: 'skipped' as const, issues: [], reason: 'not enough time left to playtest' }

      let testVerdict: 'pass' | 'fix-needed' | 'skipped' | 'no-code' = 'skipped'
      let testFixesApplied = 0
      let fixPassesUsed = 0

      // Loop up to maxFixPasses. Extended/Ultra re-verify with another
      // playtest after each fix instead of trusting the fix blindly.
      while (playtestResult.verdict === 'fix' && fixPassesUsed < config.maxFixPasses && timeLeft() > FIX_PASS_MIN_MS) {
        // ─── Progress: fixing ──────────────────────────────────────────
        if (requestId) addProgressEvent(requestId, { type: 'status', stage: 'fixing', message: 'Applying improvements...', progress: 75 })
        const hasRealBugs = playtestResult.issues.some(i => i.severity === 'critical' || i.severity === 'major')
        if (!hasRealBugs) {
          testVerdict = 'pass'
          console.log(`[Tritos] ${playtestResult.issues.length} minor issue(s) found, not fixing (saves tokens)`)
          break
        }

        testVerdict = 'fix-needed'
        const fixPrompt = buildTritosFixPrompt(playtestResult.issues)
        // v0.4: Strip pipeline markers + use 6000-char budget (was 2000).
        // The old 2000-char cap meant the fix pass regenerated from a fragment,
        // frequently producing WORSE results than the original.
        const truncatedPrev = truncateMessage(stripTritosPipelineMarkers(content), 6000)

        const fixMessages: { role: string; content: string }[] = [
          { role: 'system', content: systemPrompt },
          { role: 'assistant', content: truncatedPrev },
          { role: 'user', content: truncateMessage(fixPrompt, 4000) },
        ]

        const fixThinking: ThinkingParams = { temperature: 0.5, maxTokens: 3000, topP: 0.88, tier: 'ultracode' }
        apiCallCount++
        if (apiCallCount > MAX_API_CALLS_PER_REQUEST) break
        const fixedContent = await callGroq(apiKey, SPECIALIST_MODEL, fixMessages, fixThinking, callBudgetMs(timeLeft))
        fixPassesUsed++

        const originalLines = content.split('\n').length
        const fixedLines = fixedContent.split('\n').length
        if (fixedLines < originalLines * 0.8) {
          // Fix was truncated — keep original, append disclaimer, stop looping.
          const bugList = playtestResult.issues
            .map((iss, i) => `${i + 1}. [${iss.severity.toUpperCase()}]${iss.line && iss.line !== 'N/A' ? ` (line ${iss.line})` : ''} ${iss.description}`)
            .join('\n')
          content = content + `\n\n---\n\n**[Tritos Playtest Note]** Found ${playtestResult.issues.length} bug${playtestResult.issues.length === 1 ? '' : 's'} but the fix pass was too long to apply. Known issues:\n\n${bugList}\n\nPlease review and address manually.`
          bestContent = content
          testVerdict = 'fix-needed'
          break
        }

        content = fixedContent
        bestContent = content
        testFixesApplied += playtestResult.issues.length
        testVerdict = 'pass'

        if (!config.verifyAfterFix) break

        // Re-verify the fix actually worked instead of trusting it blindly.
        if (timeLeft() < OPTIONAL_CHECK_MIN_MS) break
        playtestResult = await playtestCode(message, content, servers, scale)
        if (playtestResult.verdict !== 'fix') break
        testVerdict = 'fix-needed'  // loop will try another fix pass if budget allows
      }

      if (playtestResult.verdict === 'ship' && testVerdict === 'skipped') {
        testVerdict = 'pass'
      }

      let displayContent = content
        .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
        .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
        .trim()
      if (!displayContent) displayContent = content

      return {
        content: displayContent,
        agent: agentKey,
        tokensUsed: Math.round(content.split(/\s+/).length * 1.3),
        backend: 'groq',
        serverName: `${server.name} (tritos-${scale})`,
        testVerdict,
        testFixesApplied,
        reasoning: capturedReasoning || undefined,
      }
    } catch (e: unknown) {
      const errMsg = e instanceof Error ? e.message : String(e)
      console.error(`[Tritos] ${server.name} failed:`, errMsg)
      errors.push(`${server.name}: ${errMsg}`)

      // Context-length retry with no history (same as full mode)
      if (isContextLengthError(errMsg)) {
        try {
          const agentKey = agent || 'game_coder'
          const systemPrompt = TRITOS_SPECIALIST_PROMPT + '\n' + (AGENT_EXPERTISE[agentKey] || AGENT_EXPERTISE.game_coder) + modificationSuffix
          const noHistoryMessages: { role: string; content: string }[] = [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: truncateMessage(effectiveMessage, 2000) },
          ]
          const content = await callGroq(server.key, SPECIALIST_MODEL, noHistoryMessages, tritosThinking, callBudgetMs(timeLeft))
          let displayContent = content
            .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
            .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
            .trim()
          if (!displayContent) displayContent = content
          return {
            content: displayContent,
            agent: agentKey,
            tokensUsed: Math.round(content.split(/\s+/).length * 1.3),
            backend: 'groq',
            serverName: `${server.name} (tritos, no-history)`,
            testVerdict: 'skipped',
            testFixesApplied: 0,
          }
        } catch (e2: unknown) {
          const e2Msg = e2 instanceof Error ? e2.message : String(e2)
          errors.push(`${server.name} (no-history): ${e2Msg}`)
        }
      }
      continue
    }
  }

  const allErrors = errors.join(' ')
  if (isContextLengthError(allErrors)) {
    // v0.4: Honest error message. The old "conversation got too long" was
    // misleading — the real cause was usually Groq TPM exhaustion, not
    // user-side history length.
    throw new Error(
      'The AI\u2019s context window is full. Please start a new chat (sidebar \u2192 New Chat), or send a shorter message without pasted code.',
    )
  }

  // Rate limit on Groq: try OpenRouter fallback before showing the prompt
  if (isRateLimitError(allErrors)) {
    if (isOpenRouterConfigured()) {
      console.log('[Tritos] Groq rate-limited, automatically falling back to OpenRouter')
      const agentKey = agent || 'game_coder'
      const systemPrompt = TRITOS_SPECIALIST_PROMPT + '\n' + (AGENT_EXPERTISE[agentKey] || AGENT_EXPERTISE.game_coder) + modificationSuffix
      const tritosHistory: { role: string; content: string }[] = []
      for (const m of history.slice(-2)) {
        const cleaned = m.role === 'assistant' ? stripPipelineMarkers(m.content) : m.content
        tritosHistory.push({ role: m.role, content: truncateMessage(cleaned, scale === "ultra" || scale === "extended" ? 6000 : 3000) })
      }
      const specialistMessages: { role: string; content: string }[] = [
        { role: 'system', content: systemPrompt },
        ...tritosHistory,
        { role: 'user', content: truncateMessage(effectiveMessage, 2000) },
      ]
      apiCallCount++
      let content = await callOpenRouter(OPENROUTER_FALLBACK_MODEL, specialistMessages, {
        temperature: 0.65,
        maxTokens: config.specialistMaxTokens,
        topP: 0.92,
        timeoutMs: callBudgetMs(timeLeft),
      })
      bestContent = content

      // Same playtest + fix-pass safety net Tritos normally runs.
      // v0.4: fix-pass input now strips pipeline markers + uses 6000-char budget.
      let playtestResult = timeLeft() > OPTIONAL_CHECK_MIN_MS
        ? await playtestCode(message, content, servers, scale)
        : { verdict: 'skipped' as const, issues: [], reason: 'not enough time left to playtest' }
      let fixesApplied = 0
      let fixPassesUsed = 0
      while (playtestResult.verdict === 'fix' && playtestResult.issues.length > 0 && fixPassesUsed < config.maxFixPasses && timeLeft() > FIX_PASS_MIN_MS) {
        const fixPrompt = buildTritosFixPrompt(playtestResult.issues)
        const truncatedPrev = truncateMessage(stripTritosPipelineMarkers(content), 6000)
        const fixMessages = [
          { role: 'system', content: systemPrompt },
          { role: 'assistant', content: truncatedPrev },
          { role: 'user', content: truncateMessage(fixPrompt, 4000) },
        ]
        apiCallCount++
        if (apiCallCount > MAX_API_CALLS_PER_REQUEST) break
        const fixedContent = await callOpenRouter(OPENROUTER_FALLBACK_MODEL, fixMessages, {
          temperature: 0.5,
          maxTokens: config.specialistMaxTokens,
          topP: 0.9,
          timeoutMs: callBudgetMs(timeLeft),
        })
        fixPassesUsed++
        if (fixedContent.split('\n').length >= content.split('\n').length * 0.8) {
          content = fixedContent
          bestContent = content
          fixesApplied += playtestResult.issues.length
        } else {
          break
        }
        if (!config.verifyAfterFix) break
        if (timeLeft() < OPTIONAL_CHECK_MIN_MS) break
        playtestResult = await playtestCode(message, content, servers, scale)
      }

      let displayContent = content
        .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
        .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
        .trim()
      if (!displayContent) displayContent = content
      return {
        content: displayContent,
        agent: agentKey,
        tokensUsed: Math.round(content.split(/\s+/).length * 1.3),
        backend: 'openrouter-fallback',
        serverName: 'OpenRouter (automatic fallback from rate limit)',
        testVerdict: playtestResult.verdict === 'fix' ? 'fix-needed' : 'pass',
        testFixesApplied: fixesApplied,
      }
    }
    // v0.4: Honest rate-limit message — tells user exactly what to do.
    throw new ModelUnavailableError(
      'tritos',
      SPECIALIST_MODEL,
      isOpenRouterConfigured()
        ? 'All AI providers are currently at capacity. Please wait 30\u201360 seconds and try again, or use Tritos Extended instead of Ultra.'
        : 'Groq is rate-limited and OpenRouter is not configured. Add OPENROUTER_API_KEY (free) in Vercel env vars to enable automatic fallback.',
    )
  }
  // v1.2: Best-so-far fallback — if the pipeline partially completed but
  // we ran out of time or API call budget, return the best content we have
  // instead of throwing a generic error.
  if (bestContent) {
    let displayContent = bestContent
      .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
      .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
      .trim()
    if (!displayContent) displayContent = bestContent
    console.warn('[Tritos] Returning best-so-far content after pipeline bailout')
    return {
      content: displayContent,
      agent: agent || 'game_coder',
      tokensUsed: Math.round(bestContent.split(/\s+/).length * 1.3),
      backend: 'groq',
      serverName: 'best-so-far (timeout fallback)',
      testVerdict: 'skipped',
      testFixesApplied: 0,
    }
  }

  throw new Error('Could not get a response from any provider. Please check your connection and try again.')
}

export async function POST(req: NextRequest) {
  const requestStartTime = Date.now()
  let requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  try {
    const body = await req.json()
    const { message, agent, history, thinkingLevel, serverId, customKey, model, scale, forceOpenRouterSpecialist, projectFiles, requestId: clientRequestId } = body as {
      message: string
      agent: string | null
      history: { role: string; content: string }[]
      thinkingLevel?: number
      serverId?: string
      customKey?: string
      model?: 'normal' | 'tritos'
      scale?: TritosScale
      forceOpenRouterSpecialist?: boolean
      projectFiles?: ProjectFile[]
      requestId?: string
    }

    if (!message || typeof message !== 'string') {
      return NextResponse.json({ error: 'Missing message' }, { status: 400 })
    }

    // ─── Progress: create progress entry ──────────────────────────────────
    requestId = clientRequestId || requestId
    createProgressEntry(requestId)
    addProgressEvent(requestId, { type: 'status', stage: 'connecting', message: 'Connecting to AI service...', progress: 0 })

    // v0.5: Track the authenticated user (creates user row on first request,
    // updates last_seen + increments total_requests on every request).
    // Non-fatal — if Supabase isn't configured or this fails, continue anonymously.
    try {
      const session = await auth()
      const user = await getOrCreateUser(session)
      if (user) {
        console.log(`[User] ${user.email} | ${model ?? 'normal'} | ${scale ?? ''} | ${message.slice(0, 80)}`)
      }
    } catch (e) {
      // Non-fatal — auth/DB issue shouldn't block the request
    }

    let servers = getServers()

    // A user-supplied personal key takes priority and is used exclusively.
    if (customKey && customKey.trim()) {
      servers = [{ id: 'custom', name: 'Custom key', key: customKey.trim() }]
    } else if (servers.length === 0) {
      console.error('[TridentAI] No Groq keys found in env. Checked GROQ_SERVER_1_KEY..GROQ_SERVER_10_KEY, GROQ_API_KEY, GROQ_KEY, GROQ_API_KEYS.')
      return NextResponse.json(
        { error: 'No Groq API keys configured on the server. Set GROQ_SERVER_1_KEY (and optionally more) in your Vercel project environment variables, then redeploy.' },
        { status: 500 },
      )
    } else if (serverId && serverId !== 'auto') {
      // Try the requested server first, then fall back through the rest.
      const preferred = servers.find(s => s.id === serverId)
      if (preferred) servers = [preferred, ...servers.filter(s => s.id !== serverId)]
    }

    // ─── Simple-question fast path ────────────────────────────────────────
    // Detect greetings, thanks, meta questions, and short acknowledgments.
    // Route them directly to the fast 20b model, skipping PromptForge, the
    // 120b specialist, and the test agent entirely. Saves ~9K tokens and
    // ~6-8 seconds of latency on conversational messages.
    //
    // v1.1: Now applies at ALL scales (not just draft) — a greeting at Ultra
    // scale should NOT go through the game-generation pipeline. Also expanded
    // to catch more conversational patterns.
    const simpleCheck = detectSimpleMessage(message)
    if (simpleCheck.isSimple) {
      try {
        const simpleRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${servers[0].key}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model: CONDUCTOR_MODEL,  // openai/gpt-oss-20b — fast & cheap
            messages: [
              { role: 'system', content: SIMPLE_PATH_SYSTEM },
              { role: 'user', content: message },
            ],
            temperature: 0.6,
            max_tokens: 512,
            top_p: 0.9,
          }),
        })

        if (simpleRes.ok) {
          const simpleData = await simpleRes.json()
          let simpleContent = simpleData.choices?.[0]?.message?.content?.trim()
          if (simpleContent) {
            // Strip <think> blocks from the simple response
            simpleContent = simpleContent.replace(/<think>[\s\S]*?<\/think>\s*/gi, '').trim()
            if (simpleContent) {
              console.log(`[TridentAI] simple path: ${simpleCheck.reason}`)
              return NextResponse.json({
                content: simpleContent,
                agent: 'simple',
                tokensUsed: Math.round(simpleContent.split(/\s+/).length * 1.3),
                backend: 'groq',
                serverName: `${servers[0].name} (simple)`,
                promptUpgraded: false,
                promptUpgradeReason: 'simple path',
                testVerdict: 'skipped',
                testFixesApplied: 0,
                simplePath: true,
              })
            }
          }
        }
        // v1.1: Simple path now applies at ALL scales — if the fast model
        // fails, return a friendly fallback instead of falling through to the
        // game-generation pipeline (which would misinterpret a greeting as a
        // game request).
        console.warn(`[TridentAI] simple path failed (${simpleRes?.status}), using inline fallback`)
        return NextResponse.json({ content: "Hey! I'm TridentAI, your AI coding assistant. What are you working on today?", agent: 'simple', tokensUsed: 20, backend: 'groq', simplePath: true, tritosMode: false, model: 'normal' })
      } catch (simpleErr) {
        console.warn('[TridentAI] simple path error, using inline fallback:', simpleErr)
        return NextResponse.json({ content: "Hey! I'm TridentAI, your AI coding assistant. What are you working on today?", agent: 'simple', tokensUsed: 20, backend: 'groq', simplePath: true, tritosMode: false, model: 'normal' })
      }
    }

    // ─── Conversational message detection ──────────────────────────────────
    // v1.1: Catch messages that aren't strict greetings (so not caught by
    // simple path) but are clearly conversational / non-technical. These
    // should NOT go through PromptForge (which rewrites them into game specs)
    // or the game-type detector / plan generator. They go through the
    // specialist with a conversational system prompt instead.
    const isConvo = isConversationalMessage(message)

    // ─── Web search (before model routing) ────────────────────────────────
    // Run a quick web search when the message asks about current events,
    // scores, news, prices, or recent facts so the LLM has up-to-date data.
    // v1.2: Skip web search for conversational messages — they don't need it
    // and it adds latency.
    // v1.3: Two-tier search: heuristic match first (fast), then model-decided
    // search for ambiguous cases (only when OpenRouter is configured).
    let webSearchContext = ''
    let webSearchEngine = ''
    if (!isConvo && needsWebSearch(message)) {
      console.log('[TridentAI] web search triggered (heuristic) for:', message.slice(0, 80))
      if (requestId) addProgressEvent(requestId, { type: 'search', query: message.slice(0, 80) })
      const searchResult = await performWebSearch(message)
      if (searchResult) {
        webSearchContext = `\n\n[WEB SEARCH RESULTS — ${searchResult.engine}]\n${searchResult.results}\n[END WEB SEARCH RESULTS]\nCITATION RULES: Reference results by number like [1], [2]. Include source URLs as markdown links: [source name](URL). If results are inconclusive, say so. If no relevant results found, say you couldn't find current information rather than guessing.`
        webSearchEngine = searchResult.engine
        console.log(`[TridentAI] web search OK (${searchResult.engine}), ${searchResult.results.length} chars`)
      } else {
        if (requestId) addProgressEvent(requestId, { type: 'status', stage: 'search-skipped', message: 'Search unavailable, using existing knowledge' })
      }
    } else if (!isConvo && !simpleCheck?.isSimple && isOpenRouterConfigured()) {
      // v1.3: Ambiguous message — let the model decide whether to search
      const modelDecision = await modelDecidesSearch(message)
      if (modelDecision.shouldSearch) {
        console.log('[TridentAI] web search triggered (model-decided) for:', modelDecision.searchQuery.slice(0, 80))
        if (requestId) addProgressEvent(requestId, { type: 'search', query: modelDecision.searchQuery.slice(0, 80) })
        const searchResult = await performWebSearch(modelDecision.searchQuery)
        if (searchResult) {
          webSearchContext = `\n\n[WEB SEARCH RESULTS — ${searchResult.engine}]\n${searchResult.results}\n[END WEB SEARCH RESULTS]\nCITATION RULES: Reference results by number like [1], [2]. Include source URLs as markdown links: [source name](URL). If results are inconclusive, say so. If no relevant results found, say you couldn't find current information rather than guessing.`
          webSearchEngine = searchResult.engine
          console.log(`[TridentAI] web search OK (${searchResult.engine}), ${searchResult.results.length} chars`)
        } else {
          if (requestId) addProgressEvent(requestId, { type: 'status', stage: 'search-skipped', message: 'Search unavailable, using existing knowledge' })
        }
      }
    }

    // ─── Model track resolution ────────────────────────────────────────────
    // Normal and Tritos are separate top-level models now, not points on one
    // thinking-level slider. Clients updated to the new UI send `model`
    // ('normal' | 'tritos') and `scale` explicitly. Older clients that only
    // send `thinkingLevel` are mapped for backward compatibility: level >= 85
    // still means "Tritos, standard scale" like it used to.
    const resolvedModel: 'normal' | 'tritos' = model ?? (
      (thinkingLevel ?? 0) >= 85 ? 'tritos' : 'normal'
    )

    if (resolvedModel === 'tritos') {
      const resolvedScale: TritosScale = scale ?? 'standard'

      // ─── v1.2: Tritos conversational handling ─────────────────────────
      // Skip PromptForge + game pipeline for conversational Tritos messages.
      // Same logic as Normal model — messages like "hi", "tell me about AI",
      // "do you like games" should get a natural response, not a game spec.
      if (isConvo) {
        console.log(`[TridentAI] Tritos conversational mode — skipping game pipeline`)
        try {
          const thinking = getThinkingParams(85)  // Tritos uses high thinking
          const convoMessages = buildBudgetedMessages(
            CONVERSATIONAL_SPECIALIST_SYSTEM,
            history || [],
            message,
            thinking.tier,
          )
          let content = ''
          // Try Groq first for speed
          if (servers.length > 0) {
            try {
              content = await callGroq(servers[0].key, SPECIALIST_MODEL, convoMessages, { ...thinking, maxTokens: Math.min(thinking.maxTokens, 2000) }, callBudgetMs(() => TIME_BUDGET_MS - (Date.now() - requestStartTime), 3000))
            } catch {
              // Fall through to OpenRouter
            }
          }
          if (!content && isOpenRouterConfigured()) {
            content = await callOpenRouter(OPENROUTER_FALLBACK_MODEL, convoMessages, {
              temperature: 0.6,
              maxTokens: 1500,
              topP: 0.9,
              timeoutMs: callBudgetMs(() => TIME_BUDGET_MS - (Date.now() - requestStartTime), 3000),
            })
          }
          // Strip <think> blocks
          content = content.replace(/<think>[\s\S]*?<\/think>\s*/gi, '').trim()
          if (!content) content = "I'm here to help! What would you like to work on?"

          return NextResponse.json({
            content,
            agent: 'conversational',
            tokensUsed: Math.round(content.split(/\s+/).length * 1.3),
            backend: servers.length > 0 ? 'groq' : 'openrouter-fallback',
            serverName: servers.length > 0 ? `${servers[0].name} (tritos-convo)` : 'OpenRouter (tritos-convo)',
            promptUpgraded: false,
            promptUpgradeReason: 'conversational mode (tritos)',
            testVerdict: 'skipped',
            testFixesApplied: 0,
            simplePath: false,
            tritosMode: true,
            model: 'tritos',
            scale: resolvedScale,
            isFollowUp: false,
            searchUsed: false,
            searchEngine: undefined,
          })
        } catch (e) {
          const errMsg = e instanceof Error ? e.message : String(e)
          console.warn('[TridentAI] Tritos conversational mode failed, falling back to game pipeline:', errMsg)
          // Fall through to full Tritos pipeline as last resort
        }
      }

      const hasPreviousCode = !!(projectFiles && projectFiles.length > 0)
      const followUpCheck = detectFollowUp(message, hasPreviousCode)
      console.log(`[TridentAI] Tritos follow-up detection: ${followUpCheck.isFollowUp ? 'FOLLOW-UP' : 'from-scratch'} (${followUpCheck.reason})`)

      const tritosUpgrade = forceOpenRouterSpecialist
        ? { message, upgraded: false, reason: 'skipped (backup model request)', original: message }
        : await upgradePromptTritos(message, servers, { skipIfFollowUp: followUpCheck.isFollowUp })

      // ─── v10 Quality Boosters: RAG + Plan + Game-Type ──────────────────
      let enhancedTritosMsg = tritosUpgrade.message
      let tritosPlan: Plan | null = null

      if (!followUpCheck.isFollowUp && !forceOpenRouterSpecialist) {
        // Detect game type
        const gameType = detectGameType(message)
        const gameRequirements = getGameTypeRequirements(gameType)
        console.log(`[TridentAI] Game type: ${getGameTypeDisplayName(gameType)}`)

        // Generate architecture plan (before coding)
        tritosPlan = await generatePlan(message, servers)
        if (tritosPlan.planText) {
          console.log(`[TridentAI] Plan generated (${tritosPlan.planText.length} chars)`)
        }

        // Build enhanced message: Visual mandate + RAG patterns + plan + game-type requirements + user message
        const parts: string[] = []
        parts.push(getVisualQualityMandate())
        if (shouldInjectPatterns(message)) {
          parts.push(getRelevantPatterns(message, 3))
        }
        if (tritosPlan.planText) {
          parts.push(formatPlanForContext(tritosPlan))
        }
        if (gameRequirements) {
          parts.push(`\n${gameRequirements}`)
        }
        parts.push(`\n[USER REQUEST]\n${tritosUpgrade.message}${webSearchContext}`)
        enhancedTritosMsg = parts.join('\n')
      } else if (webSearchContext) {
        enhancedTritosMsg += webSearchContext
      }

      const tritosResult = await runChatTritos(
        enhancedTritosMsg,
        agent ?? null,
        history || [],
        servers,
        resolvedScale,
        !!forceOpenRouterSpecialist,
        requestStartTime,
        projectFiles || [],
        followUpCheck.isFollowUp,
        requestId,
      )
      // ─── Progress: result ──────────────────────────────────────────────
      if (requestId) {
        addProgressEvent(requestId, { type: 'result', progress: 100 })
        markProgressComplete(requestId)
      }
      return NextResponse.json({
        ...tritosResult,
        requestId,
        promptUpgraded: tritosUpgrade.upgraded,
        promptUpgradeReason: tritosUpgrade.reason,
        simplePath: false,
        tritosMode: true,
        model: 'tritos',
        scale: resolvedScale,
        isFollowUp: followUpCheck.isFollowUp,
        searchUsed: !!webSearchEngine,
        searchEngine: webSearchEngine || undefined,
      })
    }

    // ─── Normal model — PromptForge, then the main pipeline ────────────────
    // Before we route / build messages / call the specialist model, we ask
    // the fast conductor model (openai/gpt-oss-20b, or OpenRouter if
    // configured) to AGGRESSIVELY rewrite the user's raw message into a
    // structured spec: Goal, Requirements, Constraints, Success Criteria,
    // Output Format — WITHOUT changing their intent. This is invisible to
    // the user: the upgraded prompt is sent to the specialist, but the user
    // only ever sees their own text in the UI. Failures here are non-fatal —
    // we fall back to the original message.
    //
    // Env vars:
    //   TRIDENT_PROMPT_UPGRADE_DISABLED=1   → turn the feature off entirely
    //   TRIDENT_PROMPT_UPGRADE_DEBUG=1      → verbose before/after logs
    //
    // Power users can also bypass the upgrade per-message by starting their
    // message with `//raw` (the prefix is stripped before the specialist sees it).
    //
    // Normal's own scale (draft/standard/extended/ultra) is still driven by
    // thinkingLevel internally — the UI maps its Model=Normal + Scale picker
    // to an equivalent thinkingLevel value when sending the request.
    const hasPreviousCode = !!(projectFiles && projectFiles.length > 0)
    const followUpCheck = detectFollowUp(message, hasPreviousCode)
    console.log(`[TridentAI] Normal follow-up detection: ${followUpCheck.isFollowUp ? 'FOLLOW-UP' : 'from-scratch'} (${followUpCheck.reason})`)

    // v1.1: Skip PromptForge for conversational messages — it rewrites them
    // into game specs which causes the "everything is a game request" bug.
    const upgrade = (forceOpenRouterSpecialist || isConvo)
      ? { message, upgraded: false, reason: isConvo ? 'skipped (conversational)' : 'skipped (backup model request)', original: message }
      : await upgradePrompt(message, servers, { skipIfFollowUp: followUpCheck.isFollowUp })

    // ─── v10 Quality Boosters: RAG + Plan + Game-Type ──────────────────
    // v1.1: Skip all quality boosters for conversational messages — they
    // inject game-type requirements, visual mandates, and architecture plans
    // that are inappropriate for casual conversation.
    let enhancedNormalMsg = upgrade.message
    let useConvoPrompt = isConvo  // v1.1: flag to use conversational system prompt

    if (!followUpCheck.isFollowUp && !forceOpenRouterSpecialist && !isConvo) {
      const gameType = detectGameType(message)
      const gameRequirements = getGameTypeRequirements(gameType)
      console.log(`[TridentAI] Game type: ${getGameTypeDisplayName(gameType)}`)

      const plan = await generatePlan(message, servers)
      if (plan.planText) {
        console.log(`[TridentAI] Plan generated (${plan.planText.length} chars)`)
      }

      const parts: string[] = []
      parts.push(getVisualQualityMandate())
      if (shouldInjectPatterns(message)) {
        parts.push(getRelevantPatterns(message, 3))
      }
      if (plan.planText) {
        parts.push(formatPlanForContext(plan))
      }
      if (gameRequirements) {
        parts.push(`\n${gameRequirements}`)
      }
      parts.push(`\n[USER REQUEST]\n${upgrade.message}${webSearchContext}`)
      enhancedNormalMsg = parts.join('\n')
    } else if (webSearchContext) {
      enhancedNormalMsg += webSearchContext
    }

    // v1.1: For conversational messages, use the conversational specialist
    // prompt and skip validation/test-agent entirely.
    if (useConvoPrompt) {
      console.log(`[TridentAI] Conversational mode — skipping game pipeline`)
      try {
        const thinking = getThinkingParams(thinkingLevel ?? 0)
        const convoMessages = buildBudgetedMessages(
          CONVERSATIONAL_SPECIALIST_SYSTEM,
          history || [],
          enhancedNormalMsg,
          thinking.tier,
        )
        let content = ''
        // Try Groq first for speed
        if (servers.length > 0) {
          try {
            content = await callGroq(servers[0].key, SPECIALIST_MODEL, convoMessages, { ...thinking, maxTokens: Math.min(thinking.maxTokens, 2000) }, callBudgetMs(() => TIME_BUDGET_MS - (Date.now() - requestStartTime), 3000))
          } catch {
            // Fall through to OpenRouter
          }
        }
        if (!content && isOpenRouterConfigured()) {
          content = await callOpenRouter(OPENROUTER_FALLBACK_MODEL, convoMessages, {
            temperature: 0.6,
            maxTokens: 1500,
            topP: 0.9,
            timeoutMs: callBudgetMs(() => TIME_BUDGET_MS - (Date.now() - requestStartTime), 3000),
          })
        }
        // Strip <think> blocks
        content = content.replace(/<think>[\s\S]*?<\/think>\s*/gi, '').trim()
        if (!content) content = "I'm here to help! What would you like to work on?"

        return NextResponse.json({
          content,
          agent: 'conversational',
          tokensUsed: Math.round(content.split(/\s+/).length * 1.3),
          backend: servers.length > 0 ? 'groq' : 'openrouter-fallback',
          serverName: servers.length > 0 ? `${servers[0].name} (convo)` : 'OpenRouter (convo)',
          promptUpgraded: false,
          promptUpgradeReason: 'conversational mode',
          testVerdict: 'skipped',
          testFixesApplied: 0,
          simplePath: false,
          tritosMode: false,
          model: 'normal',
          isFollowUp: false,
          searchUsed: !!webSearchEngine,
          searchEngine: webSearchEngine || undefined,
        })
      } catch (e) {
        const errMsg = e instanceof Error ? e.message : String(e)
        console.warn('[TridentAI] Conversational mode failed, falling back:', errMsg)
        // Fall through to normal pipeline as last resort
      }
    }

    const result = await runChat(
      enhancedNormalMsg,
      agent ?? null,
      history || [],
      thinkingLevel ?? 0,
      servers,
      !!forceOpenRouterSpecialist,
      requestStartTime,
      projectFiles || [],
      followUpCheck.isFollowUp,
      requestId,
    )

    // Surface upgrade + test metadata in the JSON response. The UI doesn't
    // render these fields, so the upgrade stays "secret" — but they're
    // visible in the browser DevTools Network tab for debugging / transparency.
    // ─── Progress: result ──────────────────────────────────────────────
    if (requestId) {
      addProgressEvent(requestId, { type: 'result', progress: 100 })
      markProgressComplete(requestId)
    }
    return NextResponse.json({
      ...result,
      requestId,
      promptUpgraded: upgrade.upgraded,
      promptUpgradeReason: upgrade.reason,
      simplePath: false,
      tritosMode: false,
      model: 'normal',
      isFollowUp: followUpCheck.isFollowUp,
      searchUsed: !!webSearchEngine,
      searchEngine: webSearchEngine || undefined,
    })
  } catch (e: unknown) {
    // ModelUnavailableError: instead of a hard failure, offer the user the
    // choice to switch to the OpenRouter backup model (if configured) rather
    // than just erroring out. Returned as a normal 200 response with a
    // distinct shape so the UI can render an inline "switch backend?" prompt.
    if (e instanceof ModelUnavailableError) {
      console.warn(`[TridentAI] ${e.modelTrack} unavailable (${e.failedModel}): ${e.message}`)
      // ─── Progress: error ──────────────────────────────────────────────
      if (requestId) {
        addProgressEvent(requestId, { type: 'error', message: e.message })
        markProgressComplete(requestId)
      }
      return NextResponse.json({
        needsModelSwitch: true,
        modelTrack: e.modelTrack,
        failedModel: e.failedModel,
        message: e.message,
        canSwitchToOpenRouter: isOpenRouterConfigured(),
      })
    }
    const errMsg = e instanceof Error ? e.message : 'Unknown error'
    console.error('[TridentAI] /api/trident-chat top-level error:', e)
    // ─── Progress: error ──────────────────────────────────────────────
    if (requestId) {
      addProgressEvent(requestId, { type: 'error', message: errMsg })
      markProgressComplete(requestId)
    }
    return NextResponse.json({ error: errMsg }, { status: 500 })
  }
}
