// ─── Follow-up detection ────────────────────────────────────────────────────
// Determines whether a user message is a "follow-up" (modify existing code)
// vs. a "from-scratch" request (build something new).
//
// WHY:
//   When the user says "add a power-up" after building a game, PromptForge
//   rewrites it as "Build a 2D game with power-up mechanics..." — losing the
//   modification intent. The specialist then builds a NEW game instead of
//   modifying the existing one.
//
//   By detecting follow-ups, we:
//     1. Skip PromptForge (preserve the user's modification intent)
//     2. Send the current project files as explicit context
//     3. Append "modification mode" guidance to the system prompt
//
//   This is CONSERVATIVE — when in doubt, treat as from-scratch (run
//   PromptForge). A false positive (treating a from-scratch request as a
//   follow-up) would skip PromptForge and send unnecessary file context,
//   which is wasteful but not broken. A false negative (treating a follow-up
//   as from-scratch) reproduces the current "new game instead of follow-up"
//   bug — which is what we're fixing.

export interface FollowUpDetection {
  isFollowUp: boolean
  reason: string
  confidence: number  // 0-1, how confident we are this is a follow-up
}

// Modification verbs — strong signal the user wants to change existing code
const MODIFICATION_VERBS = [
  /\b(add|insert|append|include|put in|throw in|toss in|stick in)\b/i,
  /\b(remove|delete|take out|drop|strip out|get rid of)\b/i,
  /\b(change|modify|alter|adjust|tweak|update|edit|replace|swap)\b/i,
  /\b(fix|repair|patch|correct|debug)\b/i,
  /\b(make it|make the|make this)\b/i,
  /\b(rename|refactor|reorganize|restructure)\b/i,
  /\b(also|now|next|then|instead|additionally)\b/i,
  /\b(make sure|ensure that)\b/i,
]

// From-scratch verbs — strong signal the user wants something new
const FROM_SCRATCH_VERBS = [
  /\b(build|create|generate|produce|develop|construct)\b/i,
  /\b(make a|make an|make me)\b/i,  // "make a game" vs "make it red"
  /\b(start|begin|initiate|set up|scaffold)\b/i,
  /\b(design|prototype|draft|outline)\b/i,
]

// From-scratch nouns — if paired with "build/make/create", definitely new
const FROM_SCRATCH_NOUNS = [
  /\b(game|app|application|website|webpage|web page|page|site|program|script|tool)\b/i,
  /\b(menu|hud|dashboard|landing page|landing|form|navbar|sidebar|hero|banner)\b/i,
  /\b(system|engine|framework|library|component|module|feature)\b/i,
]

// References to existing elements — strong follow-up signal
const EXISTING_REFS = [
  /\b(the|this|that|it|its)\b/i,
  /\b(existing|current|previous|last|already)\b/i,
  /\b(player|enemy|score|menu|game|character|level|background|canvas)\b/i,
  /\b(button|input|form|card|modal|popup|tooltip|toast)\b/i,
  /\b(function|variable|class|method|property|variable)\b/i,
  /\b(line \d+|the code|the file|the html|the css|the js|the script)\b/i,
]

// Conversational continuations — clearly follow-ups
const CONTINUATION_PATTERNS = [
  /^(ok|okay|sure|yes|yeah|yep|please|pls)\b/i,
  /^(now|then|next|also|additionally)\b/i,
  /^(can you|could you|would you)\b/i,
  /^(try|let's|lets)\b/i,
]

/**
 * Detect whether a message is a follow-up (modification) or from-scratch.
 *
 * REQUIRES a previous assistant response to exist — if there's no prior
 * code in the conversation, it's always from-scratch.
 */
export function detectFollowUp(
  message: string,
  hasPreviousCode: boolean,
): FollowUpDetection {
  const trimmed = message.trim()

  if (!trimmed) return { isFollowUp: false, reason: 'empty', confidence: 1 }
  if (!hasPreviousCode) return { isFollowUp: false, reason: 'no previous code', confidence: 1 }

  const lower = trimmed.toLowerCase()

  // ─── Strong from-scratch signal: "make a game" / "build an app" ────────
  // "make a [noun]" or "build a [noun]" is almost always from-scratch.
  for (const verbRe of FROM_SCRATCH_VERBS) {
    if (verbRe.test(lower)) {
      // Check if followed by a from-scratch noun
      for (const nounRe of FROM_SCRATCH_NOUNS) {
        // Look for the pattern within 30 chars of the verb
        const verbMatch = lower.match(verbRe)
        if (verbMatch && verbMatch.index !== undefined) {
          const afterVerb = lower.slice(verbMatch.index, verbMatch.index + 30)
          if (nounRe.test(afterVerb)) {
            return {
              isFollowUp: false,
              reason: `from-scratch pattern: "${verbMatch[0]}" + noun`,
              confidence: 0.9,
            }
          }
        }
      }
    }
  }

  // ─── Strong follow-up signal: very short messages with modification verbs ─
  // "add a power-up" (15 chars), "fix the jump" (13 chars), "make it harder"
  if (trimmed.length < 200) {
    const hasModVerb = MODIFICATION_VERBS.some(re => re.test(lower))
    if (hasModVerb) {
      // Check for existing-element references
      const hasExistingRef = EXISTING_REFS.some(re => re.test(lower))
      if (hasExistingRef) {
        return {
          isFollowUp: true,
          reason: `short modification with existing reference (${trimmed.length} chars)`,
          confidence: 0.85,
        }
      }
      // Short + mod verb but no explicit "the/this/it" — still likely follow-up
      // e.g. "add power-ups", "fix collision", "increase speed"
      return {
        isFollowUp: true,
        reason: `short modification request (${trimmed.length} chars)`,
        confidence: 0.7,
      }
    }
  }

  // ─── Conversational continuation ────────────────────────────────────────
  for (const re of CONTINUATION_PATTERNS) {
    if (re.test(trimmed)) {
      return {
        isFollowUp: true,
        reason: 'conversational continuation pattern',
        confidence: 0.8,
      }
    }
  }

  // ─── Medium-length with modification verb + existing ref ───────────────
  if (trimmed.length < 500) {
    const hasModVerb = MODIFICATION_VERBS.some(re => re.test(lower))
    const hasExistingRef = EXISTING_REFS.some(re => re.test(lower))
    if (hasModVerb && hasExistingRef) {
      return {
        isFollowUp: true,
        reason: 'modification verb + existing reference',
        confidence: 0.75,
      }
    }
  }

  // ─── Default: treat as from-scratch (conservative) ──────────────────────
  // When in doubt, run PromptForge. The cost of a false positive (treating
  // from-scratch as follow-up) is skipping PromptForge + sending unnecessary
  // file context. The cost of a false negative (treating follow-up as
  // from-scratch) is the current "new game instead of follow-up" bug.
  // We bias toward false negatives to avoid breaking from-scratch requests.
  return {
    isFollowUp: false,
    reason: 'no strong follow-up signal (conservative default)',
    confidence: 0.5,
  }
}
