import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadSource } from './load-source.mjs'

const { chunkMemory, fuseRanks, packContext } = await loadSource('src/main/memory/retrieval.ts')
const count = (s) => Array.from(s).length
const { poolEmbedding } = await loadSource('src/main/memory/model.ts')

test('embedding pooling excludes padding and normalizes the document and query vector identically', () => {
  const output = poolEmbedding([1, 0, 0, 1, 100, 100], [1, 1, 0], 2)
  assert(Math.abs(output[0] - Math.SQRT1_2) < 1e-7)
  assert.deepEqual(output, poolEmbedding([1, 0, 0, 1], [1, 1], 2))
  assert.throws(() => poolEmbedding([0, 0], [0], 2))
  assert.throws(() => poolEmbedding([NaN, 1], [1], 2))
})

test('chunks retain exact source ranges, headings and whole small code blocks', () => {
  const body =
    '# Decisions\n\nUse SQLite for local storage.\n\n## Example\n\n```ts\nconst db = open()\n```\n\nKeep data local.'
  const chunks = chunkMemory('Design', body, count, 100, 12)
  assert(chunks.length > 1)
  for (const chunk of chunks) {
    assert.equal(chunk.body, body.slice(chunk.start, chunk.end))
    assert(count(chunk.input) <= 100)
    assert(chunk.input.startsWith('passage: Design'))
  }
  assert(chunks.some((c) => c.body.includes('```ts\nconst db = open()\n```')))
  assert(chunks.some((c) => c.heading === 'Example'))
})

test('oversized sections split with overlap, bounded input and no broken Unicode', () => {
  const body = '# Work\n\n' + 'function api() { return "🧑‍💻"; }\n'.repeat(80)
  const chunks = chunkMemory('Progress', body, count, 100, 12)
  assert(chunks.length > 10)
  assert(chunks.some((c, i) => i && c.start < chunks[i - 1].end))
  const coverage = new Set()
  for (const c of chunks) {
    assert.equal(c.body, body.slice(c.start, c.end))
    assert(count(c.input) <= 100)
    assert.equal(c.body, c.body.toWellFormed())
    for (let i = c.start; i < c.end; i++) coverage.add(i)
  }
  for (let i = 0; i < body.length; i++) if (body[i].trim()) assert(coverage.has(i))
})

test('rank fusion uses ranks, deduplicates candidates and breaks ties deterministically', () => {
  assert.deepEqual(
    fuseRanks([
      ['a', 'b', 'a'],
      ['b', 'c'],
    ]),
    ['b', 'a', 'c'],
  )
  assert.deepEqual(fuseRanks([['b'], ['a']]), ['a', 'b'])
})

test('context has a byte budget, source attribution and diversity without duplicate excerpts', () => {
  const items = Array.from({ length: 20 }, (_, i) => ({
    id: String(i),
    title: 'Decision',
    body: '🧑‍💻'.repeat(500),
    revision: 1,
    projectId: 'p',
    kind: 'decision',
    confirmed: i % 2 === 0,
    createdAt: 1,
    updatedAt: 2,
    origin: 'user',
    superseded: false,
    excerpt: { start: 0, end: 2500, heading: '', sourceAt: 1 },
  }))
  const packed = packContext({ items, total: 20 }, 6000)
  assert(Buffer.byteLength(JSON.stringify(packed)) <= 6000)
  assert(packed.items.length > 0)
  for (const item of packed.items) {
    assert.equal(item.body, item.body.toWellFormed())
    assert.equal(item.revision, 1)
    assert(item.excerpt)
  }
  assert.equal(new Set(packed.items.map((i) => i.body)).size, packed.items.length)
})

test('bounded context pages expose the actual next offset instead of skipping omitted results', () => {
  const items = Array.from({ length: 20 }, (_, i) => ({
    id: String(i),
    projectId: 'p',
    title: 'Decision',
    body: `Decision ${i}: ` + 'Details '.repeat(200),
    revision: 1,
    kind: 'decision',
    origin: 'user',
    confirmed: true,
    superseded: false,
    createdAt: 1,
    updatedAt: 1,
  }))
  const page = packContext({ items, total: 25 }, 5000, 0)
  assert(page.items.length < 20)
  assert.equal(page.nextOffset, page.items.length)
  assert(page.items.at(-1).bodyTruncated)
  const next = packContext(
    { items: items.slice(page.nextOffset), total: 25 },
    5000,
    page.nextOffset,
  )
  assert.equal(next.items[0].id, String(page.nextOffset))
})
