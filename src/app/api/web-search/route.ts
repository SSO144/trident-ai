import { NextRequest, NextResponse } from 'next/server'

export const maxDuration = 30

/**
 * Simple web search endpoint.
 * v1.1: Supports SERPER_API_KEY, BRAVE_SEARCH_API_KEY, z-ai-web-dev-sdk, then DuckDuckGo as fallback.
 * All searches have timeout protection.
 */
export async function POST(req: NextRequest) {
  const { query } = await req.json()
  if (!query || typeof query !== 'string') {
    return NextResponse.json({ error: 'Missing query' }, { status: 400 })
  }

  const serperKey = process.env.SERPER_API_KEY
  const braveKey = process.env.BRAVE_SEARCH_API_KEY

  try {
    // ─── Serper (Google results) ──────────────────────────────────────────
    if (serperKey) {
      try {
        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), 8000)
        const res = await fetch('https://google.serper.dev/search', {
          method: 'POST',
          signal: controller.signal,
          headers: { 'X-API-KEY': serperKey, 'Content-Type': 'application/json' },
          body: JSON.stringify({ q: query, num: 5 }),
        }).finally(() => clearTimeout(timeout))
        if (res.ok) {
          const data = await res.json()
          const results = (data.organic || []).slice(0, 5).map((r: { title: string; link: string; snippet: string }) => ({
            title: r.title,
            url: r.link,
            snippet: r.snippet,
          }))
          if (results.length > 0) return NextResponse.json({ results, engine: 'serper' })
        }
      } catch {
        // Timeout or error — try next provider
      }
    }

    // ─── Brave Search ────────────────────────────────────────────────────
    if (braveKey) {
      try {
        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), 8000)
        const res = await fetch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=5`, {
          signal: controller.signal,
          headers: { 'Accept': 'application/json', 'Accept-Encoding': 'gzip', 'X-Subscription-Token': braveKey },
        }).finally(() => clearTimeout(timeout))
        if (res.ok) {
          const data = await res.json()
          const results = (data.web?.results || []).slice(0, 5).map((r: { title: string; url: string; description: string }) => ({
            title: r.title,
            url: r.url,
            snippet: r.description,
          }))
          if (results.length > 0) return NextResponse.json({ results, engine: 'brave' })
        }
      } catch {
        // Timeout or error — try next provider
      }
    }

    // ─── z-ai-web-dev-sdk ────────────────────────────────────────────────
    try {
      const ZAI = (await import('z-ai-web-dev-sdk')).default
      const zai = await ZAI.create()
      const searchResults = await zai.functions.invoke('web_search', {
        query: query,
        num: 5,
      })
      if (searchResults && searchResults.length > 0) {
        const results = searchResults.map((r: { name?: string; url?: string; snippet?: string; host_name?: string }) => ({
          title: r.name || 'Result',
          url: r.url || '',
          snippet: r.snippet || '',
        })).filter((r: { title: string; url: string; snippet: string }) => r.url || r.snippet)
        if (results.length > 0) return NextResponse.json({ results, engine: 'zai-search' })
      }
    } catch {
      // z-ai-web-dev-sdk may not be configured
    }

    // ─── DuckDuckGo Instant Answers (no key required) ────────────────────
    try {
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), 8000)
      const ddgRes = await fetch(
        `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`,
        { signal: controller.signal, headers: { 'User-Agent': 'TridentAI/1.0' } },
      ).finally(() => clearTimeout(timeout))
      if (ddgRes.ok) {
        const ddg = await ddgRes.json()
        const results: { title: string; url: string; snippet: string }[] = []
        if (ddg.AbstractText) {
          results.push({ title: ddg.Heading || query, url: ddg.AbstractURL || '', snippet: ddg.AbstractText })
        }
        for (const rel of (ddg.RelatedTopics || []).slice(0, 4)) {
          if (rel.Text && rel.FirstURL) {
            results.push({ title: rel.Text.split(' - ')[0] || '', url: rel.FirstURL, snippet: rel.Text })
          }
        }
        return NextResponse.json({ results, engine: 'duckduckgo', note: results.length === 0 ? 'No results — set SERPER_API_KEY or BRAVE_SEARCH_API_KEY for full web search' : undefined })
      }
    } catch {
      // DuckDuckGo timeout
    }

    return NextResponse.json({ results: [], engine: 'none', note: 'No search providers available. Set SERPER_API_KEY, BRAVE_SEARCH_API_KEY, or configure z-ai-web-dev-sdk.' })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return NextResponse.json({ error: `Search failed: ${msg}` }, { status: 500 })
  }
}
