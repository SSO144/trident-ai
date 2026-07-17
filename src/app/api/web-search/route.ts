import { NextRequest, NextResponse } from 'next/server'

export const maxDuration = 30

/**
 * Simple web search endpoint.
 * Supports SERPER_API_KEY (serper.dev) if set, otherwise uses DuckDuckGo.
 */
export async function POST(req: NextRequest) {
  const { query } = await req.json()
  if (!query || typeof query !== 'string') {
    return NextResponse.json({ error: 'Missing query' }, { status: 400 })
  }

  const serperKey = process.env.SERPER_API_KEY
  const braveKey = process.env.BRAVE_SEARCH_API_KEY

  try {
    if (serperKey) {
      const res = await fetch('https://google.serper.dev/search', {
        method: 'POST',
        headers: { 'X-API-KEY': serperKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ q: query, num: 5 }),
      })
      const data = await res.json()
      const results = (data.organic || []).slice(0, 5).map((r: { title: string; link: string; snippet: string }) => ({
        title: r.title,
        url: r.link,
        snippet: r.snippet,
      }))
      return NextResponse.json({ results, engine: 'serper' })
    }

    if (braveKey) {
      const res = await fetch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=5`, {
        headers: { 'Accept': 'application/json', 'Accept-Encoding': 'gzip', 'X-Subscription-Token': braveKey },
      })
      const data = await res.json()
      const results = (data.web?.results || []).slice(0, 5).map((r: { title: string; url: string; description: string }) => ({
        title: r.title,
        url: r.url,
        snippet: r.description,
      }))
      return NextResponse.json({ results, engine: 'brave' })
    }

    // Fallback: DuckDuckGo Instant Answers (no key required)
    const ddgRes = await fetch(
      `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`,
      { headers: { 'User-Agent': 'TridentAI/1.0' } }
    )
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
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return NextResponse.json({ error: `Search failed: ${msg}` }, { status: 500 })
  }
}
