import type { MemoryResults } from '../../shared/memory'

export function queryTerms(query: string): string[] {
  const stopWords = new Set(
    'a an the why how what where when which did do does is are was were should we i you our for to of in and or if can could would will it its this that these those on at as be by with without from have has still'.split(
      ' ',
    ),
  )
  return [...new Set(query.match(/[\p{L}\p{N}_]+/gu) ?? [])]
    .filter((word) => !stopWords.has(word.toLowerCase()))
    .slice(0, 24)
}

export interface MemoryChunk {
  start: number
  end: number
  heading: string
  body: string
  input: string
}

// Offsets refer to the current memory revision, never the immutable original.
// The supplied counter is the embedding model's tokenizer, including specials.
export function chunkMemory(
  title: string,
  body: string,
  count: (text: string) => number,
  limit = 320,
  overlap = 48,
): MemoryChunk[] {
  const chunks: MemoryChunk[] = []
  const blocks: { start: number; end: number; heading: string }[] = []
  let start = 0,
    offset = 0,
    heading = '',
    fence = ''
  const flush = (end: number) => {
    if (body.slice(start, end).trim()) blocks.push({ start, end, heading })
    start = end
  }
  for (const line of body.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const h = !fence && /^(#{1,6})\s+(.+?)\s*$/.exec(line)
    if (h) {
      flush(offset)
      heading = Array.from(h[2]!).slice(0, 120).join('')
    }
    const f = /^\s*(`{3,}|~{3,})/.exec(line)
    if (f) {
      if (!fence) fence = f[1]![0]!
      else if (f[1]![0] === fence) fence = ''
    }
    offset += line.length
    if (!fence && !line.trim()) flush(offset)
  }
  flush(body.length)
  let current: { start: number; end: number; heading: string } | null = null
  const prefixes = new Map<string, string>()
  const input = (section: string, text: string) => {
    if (!prefixes.has(section)) {
      const context = Array.from(`${title}\n${section}`)
      while (count(`passage: ${context.join('')}\n`) > Math.floor(limit / 3) && context.length)
        context.pop()
      prefixes.set(section, `passage: ${context.join('')}\n`)
    }
    return prefixes.get(section)! + text
  }
  const emit = (s: number, e: number, h: string) => {
    const text = body.slice(s, e)
    chunks.push({ start: s, end: e, heading: h, body: text, input: input(h, text) })
  }
  for (const block of blocks) {
    if (count(input(block.heading, '')) >= limit - overlap)
      throw new Error('Memory heading exceeds the embedding budget.')
    if (
      current &&
      current.heading === block.heading &&
      count(input(block.heading, body.slice(current.start, block.end))) <= limit
    ) {
      current.end = block.end
      continue
    }
    if (current) {
      emit(current.start, current.end, current.heading)
      current = null
    }
    if (count(input(block.heading, body.slice(block.start, block.end))) <= limit) {
      current = { ...block }
      continue
    }
    let from = block.start
    while (from < block.end) {
      const points = [from]
      for (const c of body.slice(from, block.end)) points.push(points.at(-1)! + c.length)
      let low = 1,
        high = points.length - 1,
        best = 0
      while (low <= high) {
        const mid = Math.floor((low + high) / 2)
        if (count(input(block.heading, body.slice(from, points[mid]))) <= limit) {
          best = mid
          low = mid + 1
        } else high = mid - 1
      }
      if (!best) throw new Error('Memory chunk exceeds the embedding budget.')
      let end = points[best]!
      if (end < block.end) {
        const section = body.slice(from, end)
        const boundary = Math.max(section.lastIndexOf('\n'), section.lastIndexOf(' '))
        if (boundary > section.length / 2) end = from + boundary + 1
      }
      emit(from, end, block.heading)
      if (end === block.end) break
      // Overlap only within a split block. Advance even with unusual tokenizers.
      const tail = points.filter((p) => p > from && p < end)
      const next = tail.find((p) => count(body.slice(p, end)) <= overlap)
      from = next ?? end
    }
  }
  if (current) emit(current.start, current.end, current.heading)
  return chunks
}

export function fuseRanks(lists: readonly (readonly string[])[]): string[] {
  const scores = new Map<string, number>()
  for (const list of lists) {
    for (const [rank, id] of [...new Set(list)].entries())
      scores.set(id, (scores.get(id) ?? 0) + 1 / (60 + rank + 1))
  }
  return [...scores].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([id]) => id)
}

// A byte budget is conservative across unknown agent tokenizers. Never claim
// these are exact generation tokens; the receiving agent chooses its context.
export function packContext(results: MemoryResults, budget = 16_000, offset = 0): MemoryResults {
  const packed: MemoryResults = { ...results, items: [] }
  const bodies = new Set<string>()
  let consumed = 0
  for (const original of results.items) {
    const key = original.body.trim()
    if (bodies.has(key)) {
      consumed++
      continue
    }
    const item = { ...original }
    const remaining =
      budget -
      Buffer.byteLength(JSON.stringify(packed)) -
      Buffer.byteLength(JSON.stringify({ ...item, body: '' })) -
      64
    if (remaining < 256) break
    let text = '',
      bytes = 0
    for (const c of item.body) {
      // JSON escaping can take more bytes than UTF-8 (quotes, control chars).
      const size = Buffer.byteLength(JSON.stringify(c)) - 2
      if (bytes + size > remaining) break
      bytes += size
      text += c
    }
    item.body = text
    if (text.length < original.body.length) item.bodyTruncated = true
    if (item.excerpt) item.excerpt = { ...item.excerpt, end: item.excerpt.start + text.length }
    packed.items.push(item)
    consumed++
    bodies.add(key)
    if (packed.items.length >= 8) break
  }
  if (consumed && offset + consumed < results.total) packed.nextOffset = offset + consumed
  return packed
}
