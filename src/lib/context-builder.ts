// ─── Context builder for follow-up requests ────────────────────────────────
// Extracts code files from a previous AI response and formats them as
// explicit context for the next request. This gives the AI the actual
// current state of the project, instead of relying on truncated history.
//
// WHY:
//   The client already extracts files from each AI response (for the preview
//   pane). But those files are never sent back to the AI on follow-up. The
//   AI has no access to the actual current code — only to a 1,000-char
//   fragment of the previous response (via history). This is why "add a
//   power-up" produces a completely different game.
//
//   This module formats the extracted files as a structured context block
//   that the specialist sees BEFORE the user's new request:
//
//   [CURRENT PROJECT FILES]
//   **index.html**
//   ```html
//   ...full code...
//   ```
//
//   [USER REQUEST]
//   add a power-up

export interface ProjectFile {
  name: string
  code: string
  lang: string
}

export interface BuiltContext {
  /** The formatted context block to prepend to the user message. */
  contextBlock: string
  /** The files that were included (for logging). */
  includedFiles: ProjectFile[]
  /** True if any file was truncated to fit the budget. */
  truncated: boolean
  /** Total characters of the context block. */
  totalChars: number
}

// Per-tier character budgets for the file context block.
// Extended/Ultra get full files (OpenRouter has 128K context).
// Standard gets a smart truncation (Groq TPM cap is tight).
// Draft gets minimal context (speed over completeness).
const CONTEXT_BUDGET_BY_TIER: Record<string, number> = {
  draft: 2000,
  standard: 6000,
  extended: 30000,   // effectively unlimited for typical games
  ultracode: 50000,  // effectively unlimited
  // Tritos scales map to the same budgets
  'tritos-standard': 6000,
  'tritos-extended': 30000,
  'tritos-ultra': 50000,
}

/**
 * Build a context block from the previous AI response's extracted files.
 *
 * @param files The files extracted from the previous AI response (from the client)
 * @param tier The quality tier being used (controls budget)
 * @returns The formatted context block, or empty string if no files
 */
export function buildFileContext(
  files: ProjectFile[],
  tier: string,
): BuiltContext {
  if (!files || files.length === 0) {
    return { contextBlock: '', includedFiles: [], truncated: false, totalChars: 0 }
  }

  const budget = CONTEXT_BUDGET_BY_TIER[tier] ?? 6000

  // Sort files by importance: HTML first (usually the main game), then JS, then CSS, then others
  const sortedFiles = [...files].sort((a, b) => {
    const score = (f: ProjectFile) => {
      const name = f.name.toLowerCase()
      if (name === 'index.html' || name.endsWith('.html')) return 0
      if (name.endsWith('.js') || name.endsWith('.jsx') || name.endsWith('.ts')) return 1
      if (name.endsWith('.css')) return 2
      if (name.endsWith('.cs') || name.endsWith('.cpp') || name.endsWith('.h')) return 3
      if (name.endsWith('.py')) return 4
      if (name.endsWith('.vert') || name.endsWith('.frag') || name.endsWith('.shader')) return 5
      return 6
    }
    return score(a) - score(b)
  })

  const includedFiles: ProjectFile[] = []
  let totalChars = 0
  let truncated = false
  const parts: string[] = ['[CURRENT PROJECT FILES — preserve and modify these, do NOT rebuild from scratch]']

  for (const file of sortedFiles) {
    const header = `\n\n**${file.name}**\n\`\`\`${file.lang || ''}\n`
    const footer = '\n```\n'
    const overhead = header.length + footer.length

    // If this file would push us over budget, truncate it
    const remaining = budget - totalChars - overhead
    if (remaining <= 200) {
      // No room for this file — skip it but note in context
      truncated = true
      parts.push(`\n\n**${file.name}** [omitted to fit context budget — see previous response]`)
      continue
    }

    let code = file.code
    if (code.length > remaining) {
      // Smart truncation: keep head + tail (head has structure/imports/setup,
      // tail has the main loop / final code block which is usually what matters)
      const headLen = Math.floor(remaining * 0.55)
      const tailLen = remaining - headLen
      const head = code.slice(0, headLen)
      const tail = code.slice(code.length - tailLen)
      code = `${head}\n\n…[truncated ${code.length - remaining} chars to fit context — middle section omitted]…\n\n${tail}`
      truncated = true
    }

    parts.push(header + code + footer)
    includedFiles.push({ ...file, code })
    totalChars += overhead + code.length

    // If we've used 90% of budget, stop adding more files
    if (totalChars > budget * 0.9) {
      // Mark remaining files as omitted
      for (const remaining of sortedFiles.slice(sortedFiles.indexOf(file) + 1)) {
        truncated = true
        parts.push(`\n\n**${remaining.name}** [omitted to fit context budget]`)
      }
      break
    }
  }

  return {
    contextBlock: parts.join(''),
    includedFiles,
    truncated,
    totalChars,
  }
}

/**
 * The "modification mode" addendum appended to the system prompt when the
 * user is asking to modify existing code. Gives the AI clear guidance:
 * preserve what works, apply targeted changes, output the complete file.
 */
export const MODIFICATION_MODE_PROMPT = `

MODIFICATION MODE (user is requesting changes to existing code)
- The user's current project files are provided in [CURRENT PROJECT FILES] below.
- PRESERVE everything that works. Apply the MINIMUM change needed to satisfy the request.
- Do NOT rebuild from scratch. Do NOT change the game type, art style, or core mechanics unless explicitly asked.
- Output the COMPLETE file(s) with the modification applied — not just the changed section.
- If the user asks for a major redesign ("redo the combat system", "make it completely different"), a full rewrite is appropriate — use your judgment.
- Keep the same file names unless the user asks to rename.`
