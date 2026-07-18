// ─── Simple-question fast path ──────────────────────────────────────────────
// Detects messages that are OBVIOUSLY conversational / non-technical and
// routes them directly to the fast 20b model, skipping PromptForge, the
// specialist 120b model, and the test agent entirely.
//
// Why: a user saying "hello" or "thanks" should not wait 8 seconds for a
// 120b specialist call + a 20b upgrade call + a 20b test call. They should
// get an instant response from the cheap fast model.
//
// v1.1: Expanded significantly to fix the "normal model treats everything as
// a game request" bug. The original was EXTREMELY CONSERVATIVE — too
// conservative. Now we also detect:
//   - Casual conversation that isn't strictly a greeting
//   - General knowledge questions that don't need code
//   - Messages with no game/coding intent at all
// We still guard against misrouting real coding questions — task-intent and
// technical indicators still block the simple path.

// ─── Conversational context overrides ────────────────────────────────────
// Messages that contain game/coding words BUT are clearly conversational
// (asking about, expressing interest, discussing). These OVERRIDE the
// task-intent check in isConversationalMessage(). They catch things like:
//   "do you like games?"   → NOT a game request
//   "what's your favorite game?" → NOT a game request
//   "what is a game engine?" → NOT a game request
//   "tell me about AI" → NOT a code request
//   "have you played Minecraft?" → NOT a game request
const CONVERSATIONAL_OVERRIDE_PATTERNS = [
  // Asking about preferences / opinions (mentions game/coding words casually)
  /\b(what('s| is) (your |a |an )?(favou?rite|best|worst))\b/i,
  /\b(do you (like|play|enjoy|prefer|think about|know about))\b/i,
  /\b(have you (played|heard of|tried|used|seen))\b/i,
  // Asking about / defining things (not requesting them)
  /\b(what is (a |an |the )?)\b.*\b(game|engine|app|code|program|shader|script|function|class|component|api|framework|language)\b/i,
  /\b(what are (the |some )?)\b.*\b(games|apps|codes|programs|shaders|scripts|functions|engines|frameworks|languages)\b/i,
  /\b(what('s| is) .+ (used for|for|about|mean))\b/i,
  // "tell me about X" is conversational, not a task request
  /\b(tell me about)\b/i,
  // "can you explain X" is conversational
  /\b(can you explain|could you explain)\b/i,
  // "how does X work" is conversational (curiosity, not a task)
  /\b(how does .+ work)\b/i,
  // "do you know about X" / "have you heard of X"
  /\b(do you know (about|anything about|of))\b/i,
  /\b(have you heard (of|about))\b/i,
  // Opinion / feeling statements
  /\b(I (like|love|hate|don't like|don'?t like|enjoy|prefer|think|believe|feel|wish|want to know|wonder))\b/i,
  // Reactive expressions (agreeing, acknowledging)
  /\b(that('s| is) (cool|interesting|nice|awesome|great|neat|amazing|funny|wild|crazy|true|right|wrong|fair|unfair))\b/i,
]

// ─── Task verbs only (imperative mood = user wants something DONE) ────────
// Separated from task nouns so that isConversationalMessage() can check
// verbs independently — a message with no imperative verbs but with task
// nouns might still be conversational ("I like games" vs "make a game").
const TASK_VERB_INDICATORS = [
  /\b(make|build|create|design|write|fix|debug|implement|add|remove|update|change|generate|produce|develop|code|program|draw|paint|render|animate|simulate|test|review|refactor|optimize|convert|translate|compile|run|execute|deploy|install|setup|configure)\b/i,
]

// ─── Tier 1: Strict conversational patterns (exact/anchored matches) ──────
// These are messages that are CLEARLY just social/conversational with zero
// task intent. Anchored to cover the WHOLE message.
const STRICT_CONVERSATIONAL_PATTERNS = [
  // Pure greetings — message is JUST a greeting, maybe with a name/punctuation.
  /^(hi|hey|hello|yo|sup|howdy|hola|greetings|good (morning|afternoon|evening))\b[!.?,;\s]*$/i,
  // Thanks — message is JUST thanks, nothing else.
  /^(thanks|thank you|thx|ty|appreciate it|cheers)\b[!.?,;\s]*$/i,
  // Farewells
  /^(bye|goodbye|see ya|see you|cya|later|good night)\b[!.?,;\s]*$/i,
  // Meta questions about the AI itself
  /^(who are you|what are you|what can you do|what do you do|how do you work|are you (an? )?ai|are you (a )?bot|what's your name|what is your name)\??\s*$/i,
  // Wellbeing
  /^(how are you|how's it going|how are things|what's up|how do you do|how are you doing)\??\s*$/i,
  // Simple acknowledgments — EXACT match only, no additional content.
  /^(ok|okay|sure|yes|yeah|yep|no|nope|got it|understood|sounds good|will do|cool|nice|awesome|perfect)\s*[.!?]?$/,
  // Help / capabilities — short form only
  /^(help|what can you help with)\??\s*$/i,
]

// ─── Tier 2: Broad conversational patterns (covers casual conversation) ───
// These match messages that are PRIMARILY conversational but may have extra
// words. They're less strict than Tier 1 but still clearly non-technical.
const BROAD_CONVERSATIONAL_PATTERNS = [
  // Greetings with extra casual text: "hi there", "hey what's up", "hello!"
  /^(hi|hey|hello|yo|sup|howdy|hola|greetings)\b/i,
  // Thanks with extra: "thanks a lot", "thank you so much"
  /^(thanks|thank you|thx|ty|appreciate it|cheers)\b/i,
  // Farewells with extra: "bye for now", "see you later"
  /^(bye|goodbye|see ya|see you|cya|later|good night)\b/i,
  // Wellbeing questions: "how are you doing today?"
  /^(how are you|how's it going|how are things|what's up|how do you do)\b/i,
  // Meta identity: "who are you?", "are you an AI?"
  /^(who are you|what are you|are you (an? )?(ai|bot|robot|assistant))\b/i,
  // Casual conversation starters
  /^(what's up|whats up|sup|wassup)\b/i,
]

// Task-intent indicators — if ANY of these appear, do NOT route to simple.
// These catch requests that look conversational but are actually tasks.
//
// v1.2: Removed "explain" from task verbs ("explain X" is conversational).
// Added TASK_VERB_INDICATORS above for use in isConversationalMessage()
// where we need to check verbs separately from nouns.
const TASK_INTENT_INDICATORS = [
  // Request verbs (imperative mood = user wants something done)
  // NOTE: "explain" removed — "can you explain X" is conversational
  /\b(make|build|create|design|write|fix|debug|implement|add|remove|update|change|generate|produce|develop|code|program|draw|paint|render|animate|simulate|test|review|refactor|optimize|convert|translate|compile|run|execute|deploy|install|setup|configure)\b/i,
  // Task nouns (user is naming a thing they want)
  /\b(game|app|application|website|webpage|web page|page|site|program|script|tool|function|class|component|feature|system|menu|hud|ui|interface|dashboard|landing|form|button|popup|modal|card|screen|layout|shader|model|mesh|texture|animation|particle|effect|vfx|sprite|tilemap|level|character|enemy|player|weapon|item|inventory|quest|dialogue|cutscene|save|load|score|leaderboard|achievement|settings|options|pause|main menu|game over)\b/i,
  // Question forms that imply a task (but NOT "can you" alone — that's too broad)
  /\b(how (do|to|can) (i|you|we)|what's the (best|right|correct)|show me|give me|would you (please |kindly )?(make|build|create|write|fix|add))\b/i,
  // Engine / tech keywords (strong signal)
  /\b(unity|unreal|godot|blender|opengl|webgl|directx|vulkan|html|css|javascript|typescript|python|c\+\+|c#|java|rust|go|php|ruby|swift|kotlin|glsl|hlsl|shader|api|endpoint|json|sql|database)\b/i,
]

// Technical indicators (code-like patterns)
const TECHNICAL_INDICATORS = [
  /```/,                            // code block
  /\bfunction\s+\w+/i,              // function declaration
  /\bclass\s+\w+/i,                 // class declaration
  /\b(def|var|let|const|import|export|include|using|namespace)\b/i,
  /[{};=]{2,}/,                    // code-like punctuation clusters
  /\b\d+\s*(px|em|rem|vh|vw|%|ms|s|fps|hz)\b/i,  // CSS/timing units
  /[a-z_]+\.(cs|cpp|h|py|js|ts|html|css|glsl|hlsl|gd|shader)\b/i, // file references
]

export interface SimpleRouteResult {
  /** True if this message should bypass the full pipeline and go to the 20b model. */
  isSimple: boolean
  /** Reason for the decision (logged, not surfaced in UI). */
  reason: string
  /** Confidence level: 'high' for strict patterns, 'medium' for broad patterns */
  confidence: 'high' | 'medium'
}

/**
 * Decide whether a message is "simple" — a greeting, thanks, meta question,
 * casual conversation, or short acknowledgment that doesn't need the full
 * specialist pipeline.
 *
 * Two-tier detection:
 *   Tier 1 (strict): Exact pattern matches with no task/tech indicators.
 *     → Always treated as simple (high confidence).
 *   Tier 2 (broad): Starts with a conversational opener AND is short AND has
 *     no task/tech indicators. Catches "hi there!", "hey what's up?", etc.
 *     → Treated as simple (medium confidence).
 *
 * Guards (both tiers):
 *   - NO task-intent indicators (no "make", "build", "game", etc.)
 *   - NO technical indicators (no code, no engine names)
 *   - Must be reasonably short
 */
export function detectSimpleMessage(message: string): SimpleRouteResult {
  const trimmed = message.trim()

  if (!trimmed) return { isSimple: false, reason: 'empty', confidence: 'high' }

  // Length guard — simple messages are reasonably short.
  if (trimmed.length > 200) {
    return { isSimple: false, reason: 'too long for simple path', confidence: 'high' }
  }

  // Word count guard.
  const wordCount = trimmed.split(/\s+/).length
  if (wordCount > 30) {
    return { isSimple: false, reason: 'too many words for simple path', confidence: 'high' }
  }

  // Task-intent guard — if ANY task verb or task noun appears, NOT simple.
  for (const re of TASK_INTENT_INDICATORS) {
    if (re.test(trimmed)) {
      return { isSimple: false, reason: 'contains task-intent indicator', confidence: 'high' }
    }
  }

  // Technical indicator guard — code-like patterns.
  for (const re of TECHNICAL_INDICATORS) {
    if (re.test(trimmed)) {
      return { isSimple: false, reason: 'contains technical indicator', confidence: 'high' }
    }
  }

  // ─── Tier 1: Strict conversational pattern match ─────────────────────
  // Patterns anchored to cover the WHOLE message.
  for (const re of STRICT_CONVERSATIONAL_PATTERNS) {
    if (re.test(trimmed)) {
      return { isSimple: true, reason: 'matched strict conversational pattern', confidence: 'high' }
    }
  }

  // ─── Tier 2: Broad conversational pattern match ──────────────────────
  // Message STARTS with a conversational opener, is short, and has no
  // task/tech indicators (checked above). This catches "hi there!",
  // "hey what's going on?", "hello, how are you doing?", etc.
  if (trimmed.length <= 120 && wordCount <= 15) {
    for (const re of BROAD_CONVERSATIONAL_PATTERNS) {
      if (re.test(trimmed)) {
        return { isSimple: true, reason: 'matched broad conversational pattern', confidence: 'medium' }
      }
    }
  }

  return { isSimple: false, reason: 'no conversational pattern matched', confidence: 'high' }
}

/**
 * Detect whether a message is clearly conversational/non-technical even if
 * it's too long or complex for the simple path. This is used to skip
 * PromptForge and the game-generation pipeline for messages that should
 * receive a natural conversational response rather than being restructured
 * into a game spec.
 *
 * This is a broader check than detectSimpleMessage — it doesn't route to
 * the fast 20b model, but it prevents PromptForge from rewriting the message
 * and prevents the game-type detector / plan generator from running.
 *
 * v1.2: Major expansion — now catches:
 *   - Messages with task nouns in conversational context ("do you like games?")
 *   - General knowledge questions ("tell me about AI", "how does X work")
 *   - Casual chat/opinion messages ("I think...", "that's cool")
 *   - Short messages with no imperative verbs and no technical indicators
 * The key insight: a message is conversational if it has NO imperative task
 * verbs AND NO technical indicators, regardless of whether it mentions
 * task nouns like "game" or "app" in a casual way.
 */
export function isConversationalMessage(message: string): boolean {
  const trimmed = message.trim()
  if (!trimmed) return false

  // ─── Step 1: Conversational override patterns ───────────────────────
  // These patterns catch messages that contain task-intent words (like
  // "game", "app", "code") BUT are clearly conversational. They override
  // the task-intent check below. Checked FIRST so they take priority.
  for (const re of CONVERSATIONAL_OVERRIDE_PATTERNS) {
    if (re.test(trimmed)) {
      // Even with an override, technical indicators (code blocks, syntax)
      // still block — you can't be casually chatting if you pasted code.
      let hasTech = false
      for (const techRe of TECHNICAL_INDICATORS) {
        if (techRe.test(trimmed)) { hasTech = true; break }
      }
      if (!hasTech) return true
    }
  }

  // ─── Step 2: Task-intent + technical indicator guard ────────────────
  // If it has imperative task verbs or technical indicators, it's NOT
  // purely conversational. (Task nouns alone are OK — see override above.)
  for (const re of TASK_VERB_INDICATORS) {
    if (re.test(trimmed)) return false
  }
  for (const re of TECHNICAL_INDICATORS) {
    if (re.test(trimmed)) return false
  }
  // Also check the "task question" and "engine/tech keyword" patterns
  // from TASK_INTENT_INDICATORS (indices 2 and 3) — these are strong
  // signals regardless of context.
  if (TASK_INTENT_INDICATORS[2].test(trimmed)) return false
  if (TASK_INTENT_INDICATORS[3].test(trimmed)) return false

  // ─── Step 3: Check known conversational patterns ────────────────────
  // Check if it starts with a conversational opener
  for (const re of BROAD_CONVERSATIONAL_PATTERNS) {
    if (re.test(trimmed)) return true
  }

  // Check strict patterns too (they're a subset but some are different)
  for (const re of STRICT_CONVERSATIONAL_PATTERNS) {
    if (re.test(trimmed)) return true
  }

  // ─── Step 4: General knowledge questions (broad detection) ──────────
  // Questions starting with what/who/where/when/why/how that don't
  // contain imperative verbs or technical indicators (already checked above).
  // This catches "tell me about AI", "how does machine learning work",
  // "what are neural networks", etc.
  if (/^(what|who|where|when|why|how|can you|could you|tell me|explain)\b/i.test(trimmed)) {
    // Already passed task-verb and tech-indicator checks above, so
    // this is a genuine knowledge question, not a task request.
    return true
  }

  // ─── Step 5: Short opinion/chat messages ────────────────────────────
  // "that's cool", "I like that", "interesting", "nice one"
  if (/^(that's|thats|this is|it's|its|I|i'm|im|i love|i like|i hate|i think|i feel|i believe|interesting|nice|cool|wow|lol|haha|😊|👍|🎉|good|great|awesome|fair|true|right|wrong)\b/i.test(trimmed) && trimmed.length <= 150) {
    return true
  }

  // ─── Step 6: Heuristic — short message with no task intent ──────────
  // If a message is reasonably short, has no imperative verbs, no
  // technical indicators, and no strong task nouns, it's probably
  // conversational. This catches things like "hi", "I like cats",
  // "tell me about AI", "what do you think about X", etc. that don't
  // match any specific pattern above.
  const wordCount = trimmed.split(/\s+/).length
  if (trimmed.length <= 200 && wordCount <= 25) {
    // Check for task nouns — if present without an override pattern,
    // be cautious (e.g., "game" alone could be ambiguous)
    const taskNounRe = TASK_INTENT_INDICATORS[1]  // task nouns regex
    if (!taskNounRe.test(trimmed)) {
      // No task nouns, no task verbs, no tech indicators, short → conversational
      return true
    }
  }

  return false
}

/**
 * System prompt for the simple-path 20b call. Friendly, brief, identifies
 * as TridentAI. Does NOT impose the tier system or pipeline markers — those
 * are for code generation, not chitchat.
 */
export const SIMPLE_PATH_SYSTEM = `You are TridentAI, a friendly AI assistant. The user sent a conversational message. Respond warmly and naturally (1-3 sentences). 

Key rules:
- If they greet you, greet back warmly and ask what they're working on or how you can help.
- If they ask who you are, say you're TridentAI — you help with coding, game development, UI design, shaders, and general programming.
- If they thank you, acknowledge and offer to help with anything else.
- If they ask a general question, answer it concisely and naturally.
- Do NOT produce code unless explicitly asked.
- Do NOT use markdown headers or code blocks for simple replies — just plain conversational text.
- Do NOT start a game or project unless the user explicitly asks you to.
- Keep responses brief and friendly.`

/**
 * System prompt for conversational messages that go through the specialist
 * pipeline (not the simple fast path) but should receive a natural response
 * rather than a game/code output. Used when isConversationalMessage() is true
 * but detectSimpleMessage() returns false (e.g., longer conversational messages).
 */
export const CONVERSATIONAL_SPECIALIST_SYSTEM = `You are TridentAI, a friendly and knowledgeable AI assistant. You help with coding, game development, UI design, shaders, and general programming.

The user sent a conversational or general-knowledge message. Respond naturally and helpfully:
- Answer questions clearly and concisely.
- If they're making casual conversation, be warm and engaging.
- Only produce code if the user explicitly asks for it.
- Do NOT start building a game, project, or code unless specifically requested.
- If the user's intent is ambiguous, ask for clarification rather than assuming they want code.
- Use markdown formatting only when it helps clarity (e.g., lists, emphasis), not as a code generation template.`
