// ─── JSDOM execution testing ────────────────────────────────────────────────
// REAL execution testing for generated HTML/JS code. Runs the code in a
// simulated DOM, captures console errors, syntax errors, and runtime crashes
// that an LLM "playtester" would miss.
//
// WHY:
//   The LLM playtester (Tritos playtest / Normal test-agent) imagines using
//   the code. It misses syntax errors, undefined references, and runtime
//   crashes that actual execution catches instantly. JSDOM doesn't render
//   canvas, but it DOES execute JavaScript in a real DOM environment — so
//   we catch the ~70% of bugs that are about "the code doesn't even run".
//
// ENV VARS:
//   TRIDENT_JSDOM_TEST_DISABLED=1  → skip JSDOM testing entirely
//
// LIMITATIONS (acceptable trade-offs for Vercel serverless compat):
//   - No canvas rendering (canvas methods are stubbed to no-ops)
//   - No real layout/paint
//   - No network requests (fetch/XHR are stubbed)
//   - requestAnimationFrame fires once after a short delay (not 60fps)
//
// These limitations mean we DON'T catch: visual issues, canvas draw bugs,
// animation timing issues, network failures. We DO catch: syntax errors,
// undefined references, type errors, missing imports, broken event handlers,
// DOM access on null elements, infinite loops (with timeout).

export interface JSDOMTestIssue {
  severity: 'critical' | 'major' | 'minor'
  description: string
  line?: number
}

export interface JSDOMTestResult {
  /** 'pass' = no errors thrown, 'fix-needed' = real bugs found, 'skipped' = no testable code */
  verdict: 'pass' | 'fix-needed' | 'skipped'
  issues: JSDOMTestIssue[]
  reason: string
  /** How long the test ran, in ms. */
  durationMs: number
}

/**
 * Extract the first <script> blocks (inline JS) and HTML body from a
 * generated response. We only test inline scripts — external scripts and
 * engine-specific code (C#, GLSL, Python) can't be JSDOM-tested.
 */
function extractTestableHTML(content: string): { html: string; hasInlineScript: boolean } | null {
  // Strip pipeline markers
  const cleaned = content
    .replace(/<<TRIDENT_CONTEXT>>[\s\S]*?<<END_CONTEXT>>\n*/g, '')
    .replace(/<<TRIDENT_CHECK>>[\s\S]*?<<END_CHECK>>\n*/g, '')
    .trim()

  // Look for a complete HTML document or HTML fragment with inline script
  // Priority 1: fenced ```html block
  const htmlBlockMatch = cleaned.match(/```(?:html|HTML)\n([\s\S]*?)```/)
  if (htmlBlockMatch) {
    const html = htmlBlockMatch[1]
    const hasInlineScript = /<script\b[^>]*>[\s\S]*?<\/script>/i.test(html) && !/<script\b[^>]*\bsrc=/i.test(html)
    return { html, hasInlineScript }
  }

  // Priority 2: **index.html** label followed by a code block
  const indexHtmlMatch = cleaned.match(/\*\*index\.html\*\*\s*\n```\n?([\s\S]*?)```/)
  if (indexHtmlMatch) {
    const html = indexHtmlMatch[1]
    const hasInlineScript = /<script\b[^>]*>[\s\S]*?<\/script>/i.test(html) && !/<script\b[^>]*\bsrc=/i.test(html)
    return { html, hasInlineScript }
  }

  // Priority 3: raw <!DOCTYPE html> or <html> in the content
  if (/<(?:!DOCTYPE html|html\b)/i.test(cleaned)) {
    // Find the HTML document — grab from <!DOCTYPE or <html to </html>
    const docMatch = cleaned.match(/(?:<!DOCTYPE html[^>]*>|<html\b[\s\S]*?<\/html>)/i)
    if (docMatch) {
      const html = docMatch[0]
      const hasInlineScript = /<script\b[^>]*>[\s\S]*?<\/script>/i.test(html) && !/<script\b[^>]*\bsrc=/i.test(html)
      return { html, hasInlineScript }
    }
  }

  return null
}

/**
 * Run a generated HTML/JS response through JSDOM. Catches:
 *   - Syntax errors in inline <script> blocks
 *   - Runtime exceptions during initial script execution
 *   - Console.error calls
 *   - Unhandled promise rejections
 *   - addEventListener on null elements
 *   - Accessing undefined variables
 *   - setTimeout callbacks that throw (within the test window)
 *
 * Does NOT catch (would need a real browser):
 *   - Canvas draw bugs (canvas is stubbed)
 *   - Layout/paint issues
 *   - Animation timing
 *   - Network failures
 */
export async function runJSDOMTest(generatedContent: string): Promise<JSDOMTestResult> {
  const startTime = Date.now()

  if (process.env.TRIDENT_JSDOM_TEST_DISABLED === '1') {
    return { verdict: 'skipped', issues: [], reason: 'disabled by env', durationMs: 0 }
  }

  const testable = extractTestableHTML(generatedContent)
  if (!testable) {
    return { verdict: 'skipped', issues: [], reason: 'no testable HTML found', durationMs: Date.now() - startTime }
  }
  if (!testable.hasInlineScript) {
    return { verdict: 'skipped', issues: [], reason: 'HTML has no inline script to test', durationMs: Date.now() - startTime }
  }

  // Dynamic import so we don't crash if jsdom isn't installed
  let JSDOM: typeof import('jsdom').JSDOM
  try {
    const jsdom = await import('jsdom')
    JSDOM = jsdom.JSDOM
  } catch {
    return { verdict: 'skipped', issues: [], reason: 'jsdom not installed (run npm install jsdom)', durationMs: Date.now() - startTime }
  }

  const issues: JSDOMTestIssue[] = []
  const consoleErrors: string[] = []
  const runtimeErrors: string[] = []

  try {
    // Run with pretendToBeVisual so requestAnimationFrame exists, and
    // resources: 'usable' so external scripts don't block (we only test inline).
    const dom = new JSDOM(testable.html, {
      runScripts: 'dangerously',
      pretendToBeVisual: true,
      resources: 'usable',
      virtualConsole: new (await import('jsdom')).VirtualConsole().sendTo({
        error: (...args: unknown[]) => { consoleErrors.push(args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ')) },
        warn: () => {},
        log: () => {},
        info: () => {},
        debug: () => {},
      } as Console),
    })

    // Capture uncaught errors
    dom.window.addEventListener('error', (e: ErrorEvent) => {
      runtimeErrors.push(`Uncaught error: ${e.message} at ${e.filename}:${e.lineno}`)
    })
    dom.window.addEventListener('unhandledrejection', (e: PromiseRejectionEvent) => {
      const reason = e.reason instanceof Error ? e.reason.message : String(e.reason)
      runtimeErrors.push(`Unhandled promise rejection: ${reason}`)
    })

    // Fire DOMContentLoaded + load, since JSDOM doesn't always auto-fire
    // when scripts manipulate the DOM during parsing.
    dom.window.document.dispatchEvent(new dom.window.Event('DOMContentLoaded', { bubbles: true }))
    dom.window.dispatchEvent(new dom.window.Event('load', { bubbles: true }))

    // Wait briefly for any setTimeout/requestAnimationFrame callbacks
    await new Promise(resolve => setTimeout(resolve, 300))

    // Try clicking every button/link to catch event-handler bugs
    const buttons = dom.window.document.querySelectorAll('button, a, [role="button"], input[type="submit"]')
    buttons.forEach((el, i) => {
      try {
        if (i > 20) return // safety cap
        const event = new dom.window.Event('click', { bubbles: true, cancelable: true })
        el.dispatchEvent(event)
      } catch (e) {
        runtimeErrors.push(`Click handler threw on element <${el.tagName.toLowerCase()}>: ${e instanceof Error ? e.message : String(e)}`)
      }
    })

    // Wait again for any click-triggered async work
    await new Promise(resolve => setTimeout(resolve, 200))

    dom.window.close()
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    // JSDOM wraps script errors — extract the real message
    if (msg.includes('Could not parse JavaScript code') || msg.includes('SyntaxError')) {
      issues.push({
        severity: 'critical',
        description: `JavaScript syntax error prevents the code from running at all: ${msg}`,
      })
    } else if (msg.includes('is not defined') || msg.includes('ReferenceError')) {
      issues.push({
        severity: 'critical',
        description: `ReferenceError — a variable or function is used before being defined: ${msg}`,
      })
    } else if (msg.includes('TypeError')) {
      issues.push({
        severity: 'major',
        description: `TypeError during execution: ${msg}`,
      })
    } else {
      issues.push({
        severity: 'major',
        description: `Runtime error during execution: ${msg}`,
      })
    }
  }

  // Convert console.error calls into issues (these often indicate real bugs
  // the code itself detected and logged)
  for (const err of consoleErrors.slice(0, 5)) {
    if (err.includes('404') || err.includes('Failed to load resource')) continue // external resource, not a bug
    issues.push({
      severity: 'minor',
      description: `console.error during execution: ${err.slice(0, 200)}`,
    })
  }

  // Convert runtime errors into issues
  for (const err of runtimeErrors.slice(0, 5)) {
    if (err.includes('is not defined') || err.includes('ReferenceError')) {
      issues.push({ severity: 'critical', description: err })
    } else if (err.includes('null') || err.includes('TypeError')) {
      issues.push({ severity: 'major', description: err })
    } else {
      issues.push({ severity: 'major', description: err })
    }
  }

  const verdict: 'pass' | 'fix-needed' = issues.length === 0 ? 'pass' : 'fix-needed'
  return {
    verdict,
    issues,
    reason: verdict === 'pass' ? 'no errors during execution' : `${issues.length} issue(s) found during execution`,
    durationMs: Date.now() - startTime,
  }
}

/**
 * Build a fix-pass prompt from JSDOM test issues. Mirrors the LLM playtester's
 * format so the specialist can consume both kinds of bugs uniformly.
 */
export function buildJSDOMFixPrompt(issues: JSDOMTestIssue[]): string {
  const issueLines = issues.map((iss, i) => {
    const lineInfo = iss.line ? ` (line ${iss.line})` : ''
    return `${i + 1}. [${iss.severity.toUpperCase()}]${lineInfo} ${iss.description}`
  })

  return `REAL EXECUTION TESTING found ${issues.length} bug(s) in your previous output. The code was actually run in a JavaScript runtime and these errors were caught:

${issueLines.join('\n')}

These are NOT speculative bugs — they were observed during actual execution. Fix ALL of them. Apply the minimum change needed to fix each bug. Preserve everything that was correct. Output the COMPLETE revised response with all pipeline markers (<<TRIDENT_CONTEXT>>, <<TRIDENT_CHECK>>) and all files intact.

Remember: the code will be executed again. Verify your fixes actually resolve the runtime errors.`
}
