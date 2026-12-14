// Opt-in real-model check; ordinary tests never download weights or need network.
import assert from 'node:assert/strict'
import { cases } from './memory-eval-cases.mjs'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { loadSource } from './load-source.mjs'
const { LocalEmbedding } = await loadSource('src/main/memory/embedding.ts')
const { MemoryStore } = await loadSource('tests/memory-entry.ts')
const engine = new LocalEmbedding()
const start = performance.now()
await engine.load(
  resolve('.cache/memory-model/e5-small-v2-02af799'),
  process.argv.includes('--download'),
)
console.log(`Model loaded in ${Math.round(performance.now() - start)} ms`)
const directory = mkdtempSync(resolve('.cache/tests/memory-eval-'))
mkdirSync(join(directory, 'project'))
const store = new MemoryStore(join(directory, 'memory.sqlite'))
const project = store.addProject(join(directory, 'project'))
try {
  const saved = []
  const indexStart = performance.now()
  for (const [title, body] of cases) {
    const memory = store.save({ projectId: project.id, title, body, kind: 'decision' })
    const chunks = []
    for (const c of engine.chunks(title, body))
      chunks.push({ ...c, vector: await engine.embed(c.input) })
    assert(store.commitIndex({ id: memory.id, revision: memory.revision, chunks }))
    saved.push(memory)
  }
  let keyword = 0,
    hybrid = 0
  const latencies = []
  for (const [i, [, , query]] of cases.entries()) {
    const before = performance.now()
    const vector = await engine.embed(`query: ${query}`)
    const results = store.retrieve({ projectId: project.id, query, vector })
    latencies.push(Math.round(performance.now() - before))
    if (store.search({ projectId: project.id, query }).items[0]?.id === saved[i].id) keyword++
    if (results.items[0]?.id === saved[i].id) hybrid++
    console.log(
      `${results.items[0]?.id === saved[i].id ? 'HIT' : 'MISS'}: ${query} → ${results.items
        .slice(0, 3)
        .map((r) => r.title)
        .join(', ')}`,
    )
  }
  console.log(
    JSON.stringify({
      cases: cases.length,
      keywordTop1: keyword,
      hybridTop1: hybrid,
      indexingAndQueryMs: Math.round(performance.now() - indexStart),
      queryMs: latencies,
      rssMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
    }),
  )
  assert(
    hybrid >= 6,
    'Hybrid retrieval must find at least six of the eight representative memories first',
  )
  assert(hybrid >= keyword, 'Hybrid retrieval must not regress this baseline')
} finally {
  store.close()
  await engine.dispose()
  rmSync(directory, { recursive: true, force: true })
}
