import { NextRequest, NextResponse } from 'next/server'

export const maxDuration = 30

/**
 * Simple web search endpoint.
 * v16.1: ZAI Search is now the PRIMARY provider (always available, high quality).
 * Falls back to: SERPER_API_KEY > BRAVE_SEARCH_API_KEY > DuckDuckGo.
 * All searches have timeout protection. Current-events queries use recency_days.
 */
export async function POST(req: NextRequest) {
  const { query } = await req.json()
  if (!query || typeof query !== 'string') {
    return NextResponse.json({ error: 'Missing query' }, { status: 400 })
  }

  // Detect current-events for recency filtering
  const isCurrentEvents = /\b(today|tonight|latest|recent|current|live|now|score|result|winner|this (week|month|year)|202[4-9]|last (game|match|night|week))\b/i.test(query)
  const recencyDays = isCurrentEvents ? 7 : undefined

  try {
    // ─── ZAI Search (PRIMARY — always available, high quality) ──────────
    try {
      const ZAI = (await import('z-ai-web-dev-sdk')).default
      const zai = await ZAI.create()
      const searchArgs: Record<string, unknown> = { query, num: 8 }
      if (recencyDays) searchArgs.recency_days = recencyDays
      const searchResults = await Promise.race([
        zai.functions.invoke('web_search', searchArgs),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('ZAI search timeout')), 10000)),
      ])
      if (searchResults && searchResults.length > 0) {
        const results = searchResults.map((r: { name?: string; url?: string; snippet?: string; host_name?: string; date?: string }) => ({
          title: r.name || 'Result',
          url: r.url || '',
          snippet: r.snippet || '',
          date: r.date,
        })).filter((r: { title: string; url: string; snippet: string }) => r.url || r.snippet)
        if (results.length > 0) return NextResponse.json({ results, engine: 'zai-search' })
      }
    } catch {
      // ZAI search failed — try next provider
    }

    // ─── Serper (Google results) ──────────────────────────────────────────
    const serperKey = process.env.SERPER_API_KEY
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
    const braveKey = process.env.BRAVE_SEARCH_API_KEY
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
        return NextResponse.json({ results, engine: 'duckduckgo', note: results.length === 0 ? 'No results found' : undefined })
      }
    } catch {
      // DuckDuckGo timeout
    }

    return NextResponse.json({ results: [], engine: 'none', note: 'No search providers returned results.' })
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return NextResponse.json({ error: `Search failed: ${msg}` }, { status: 500 })
  }
}
