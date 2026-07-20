// ─── Shared SSE streaming utilities for OpenAI-compatible chat APIs ─────────
// Groq and OpenRouter both expose `stream: true` responses as Server-Sent
// Events (one `data: {...}` line per chunk, terminated by `data: [DONE]`).
// This module:
//   1. Parses a `ReadableStream<Uint8Array>` into a sequence of JSON chunk
//      objects, correctly handling chunks split across network read boundaries.
//   2. Splits each chunk's delta into "reasoning" vs "answer" text — handling
//      all three reasoning formats in the wild:
//        a) `<think>...</think>` tags embedded in `delta.content`
//           (Qwen3, DeepSeek-V3, many Groq/OpenRouter models).
//        b) A separate `delta.reasoning_content` field
//           (DeepSeek-R1 on OpenRouter).
//        c) No reasoning at all (most non-reasoning models).
//   3. Calls back per-chunk so callers can forward text to the progress-store
//      without buffering the whole response.

/** A parsed reasoning/answer split for a single streamed chunk. */
export interface DeltaSplit {
  /** Text to treat as the model's visible answer. */
  answer: string
  /** Text to treat as the model's private reasoning. */
  reasoning: string
}

/**
 * Streaming `<think>`-tag state machine. Feed it each `delta.content` chunk in
 * arrival order; it returns how much of THIS chunk is reasoning vs answer.
 * Resumable across chunks (keep the same ThinkParser instance for a response).
 */
export class ThinkParser {
  private inThink = false
  // Carries leftover text that didn't end on a tag boundary, so we can match
  // a `<think>` or `</think>` that arrives split across two chunks.
  private pending = ''

  /** Feed one content delta; get the reasoning/answer split for it. */
  push(chunk: string): DeltaSplit {
    if (!chunk) return { answer: '', reasoning: '' }
    this.pending += chunk
    let answer = ''
    let reasoning = ''

    // Loop: consume tag-boundary substrings until none remain in the buffer.
    // We scan for whichever tag (`<think>` or `</think>`) is relevant to the
    // current state, emit the text before it, and flip state.
    while (this.pending.length > 0) {
      if (!this.inThink) {
        // Looking for opening <think> (case-insensitive). Everything before it
        // is answer text; everything after flips into reasoning.
        const openIdx = this.pending.toLowerCase().indexOf('<think>')
        if (openIdx === -1) {
          // No opening tag — but guard against a partial "<thi" at the end
          // that might complete on the next chunk. Hold back the last 7 chars
          // (length of '<think>') if they look like a potential tag prefix.
          const safe = this.safeAnswerSlice(this.pending)
          answer += safe.kept
          this.pending = safe.held
          break
        }
        answer += this.pending.slice(0, openIdx)
        this.pending = this.pending.slice(openIdx + '<think>'.length)
        this.inThink = true
      } else {
        // Inside a think block — looking for closing </think>.
        const closeIdx = this.pending.toLowerCase().indexOf('</think>')
        if (closeIdx === -1) {
          // Hold back the last 8 chars ('</think>'.length) in case the closer
          // is split across chunks.
          const holdLen = Math.min(this.pending.length, 8)
          const emitLen = this.pending.length - holdLen
          reasoning += this.pending.slice(0, emitLen)
          this.pending = this.pending.slice(emitLen)
          break
        }
        reasoning += this.pending.slice(0, closeIdx)
        this.pending = this.pending.slice(closeIdx + '</think>'.length)
        this.inThink = false
      }
    }

    return { answer, reasoning }
  }

  /** For non-think content, emit everything except a possible tag prefix. */
  private safeAnswerSlice(buf: string): { kept: string; held: string } {
    const tagLen = '<think>'.length // 7
    if (buf.length <= tagLen) return { kept: '', held: buf }
    // If the tail looks like it could be the start of '<think>', hold it.
    const lower = buf.toLowerCase()
    for (let i = Math.max(0, buf.length - tagLen); i < buf.length; i++) {
      if (lower.slice(i) === '<think>'.slice(0, buf.length - i)) {
        return { kept: buf.slice(0, i), held: buf.slice(i) }
      }
    }
    return { kept: buf, held: '' }
  }
}

/**
 * Iterate SSE `data:` lines from an OpenAI-compatible streaming response body,
 * yielding each parsed JSON chunk. Handles partial lines split across reads.
 *
 * Usage:
 *   for await (const chunk of parseSseStream(res.body!)) {
 *     const delta = chunk.choices?.[0]?.delta
 *     ...
 *   }
 */
export async function* parseSseStream(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<Record<string, any>, void, unknown> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })

      // SSE events are separated by double newlines, but OpenAI-compatible
      // streams emit one `data: ...\n\n` per chunk. Process complete lines.
      let newlineIdx: number
      while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
        const rawLine = buffer.slice(0, newlineIdx)
        buffer = buffer.slice(newlineIdx + 1)
        const line = rawLine.replace(/\r$/, '').trim()
        if (!line) continue
        if (!line.startsWith('data:')) continue
        const payload = line.slice(5).trim()
        if (payload === '[DONE]') return
        try {
          yield JSON.parse(payload)
        } catch {
          // Malformed JSON line — skip. Shouldn't happen with well-behaved
          // providers, but we'd rather drop one chunk than abort the stream.
        }
      }
    }
  } finally {
    reader.releaseLock()
  }
}

/** Pull a content delta out of an OpenAI-style chunk, regardless of provider. */
export function getContentDelta(chunk: Record<string, any>): string {
  return chunk?.choices?.[0]?.delta?.content ?? ''
}

/** Pull a reasoning delta out of an OpenAI-style chunk. Returns '' when the
 *  provider/model doesn't separate reasoning into its own field. */
export function getReasoningDelta(chunk: Record<string, any>): string {
  const delta = chunk?.choices?.[0]?.delta
  if (!delta) return ''
  // DeepSeek-R1 and some others use `reasoning_content`. OpenRouter also
  // surfaces `reasoning` on some models.
  return delta.reasoning_content ?? delta.reasoning ?? ''
}
