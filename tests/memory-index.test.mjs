import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { loadSource } from './load-source.mjs'
const { MemoryStore } = await loadSource('tests/memory-entry.ts')
const vector = (axis = 0) => Array.from({ length: 384 }, (_, i) => Number(i === axis))
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'buddy-index-'))
  const path = join(dir, 'memory.sqlite')
  mkdirSync(join(dir, 'a'))
  mkdirSync(join(dir, 'b'))
  const db = new MemoryStore(path)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const a = db.addProject(join(dir, 'a')),
    b = db.addProject(join(dir, 'b'))
  const save = (project = a, body = 'Persist coding decisions locally') =>
    db.save({ projectId: project.id, title: 'Design', body, kind: 'note' })
  const index = (memory, axis = 0) =>
    db.commitIndex({
      id: memory.id,
      revision: memory.revision,
      chunks: [
        { start: 0, end: memory.body.length, heading: '', body: memory.body, vector: vector(axis) },
      ],
    })
  return { db, a, b, save, index, path }
}
test('index commits atomically for live revisions; edits, supersession and deletion invalidate it', (t) => {
  const { db, save, index, a, path } = fixture(t)
  const original = save(a, 'UniqueVectorSourceEvidence2026')
  assert.equal(db.indexNext().id, original.id)
  assert.equal(index(original), true)
  assert.equal(db.indexNext(), null)
  const changed = db.save({ ...original, body: 'Keep only the corrected decision' })
  assert.equal(index(original), false)
  assert.equal(db.indexNext().revision, changed.revision)
  assert.equal(index(changed), true)
  const superseded = db.save({ ...changed, superseded: true })
  assert.equal(index(superseded), false)
  db.forget({ projectId: a.id, id: changed.id })
  assert.equal(index(changed), false)
  assert(!readFileSync(path).includes(Buffer.from(original.body)))
  assert(!readFileSync(path).includes(Buffer.from(changed.body)))
})
test('hybrid retrieval finds semantic matches, preserves exact identifiers and enforces project scope', (t) => {
  const { db, save, index, a, b } = fixture(t)
  const semantic = save(a, 'Persist coding decisions locally')
  const lexical = save(a, 'Keep RequestBridge ownership validation')
  const foreign = save(b, 'RequestBridge private data')
  index(semantic)
  index(lexical, 1)
  index(foreign)
  const results = db.retrieve({ projectId: a.id, query: 'remember architecture', vector: vector() })
  assert.equal(results.items[0].id, semantic.id)
  assert(!results.items.some((i) => i.id === foreign.id))
  assert.equal(results.items[0].excerpt.sourceAt, semantic.createdAt)
  assert.equal(db.retrieve({ projectId: a.id, query: 'RequestBridge' }).items[0].id, lexical.id)
  assert.equal(db.retrieve({ projectId: b.id, query: 'RequestBridge' }).items[0].id, foreign.id)
})
test('invalid vectors and source ranges cannot corrupt or partially publish an index', (t) => {
  const { db, save } = fixture(t)
  const memory = save()
  const chunk = {
    start: 0,
    end: memory.body.length,
    heading: '',
    body: memory.body,
    vector: vector(),
  }
  for (const bad of [
    { ...chunk, body: 'forged' },
    { ...chunk, vector: [1] },
    { ...chunk, vector: vector().fill(NaN) },
    { ...chunk, vector: vector().fill(1e308) },
  ]) {
    assert.throws(() =>
      db.commitIndex({ id: memory.id, revision: memory.revision, chunks: [chunk, bad] }),
    )
    assert.equal(db.indexNext().id, memory.id)
  }
})

test('retention removes indexed reports and rejects their late embedding results', (t) => {
  const { db, a, index } = fixture(t)
  db.configure({ projectId: a.id, capture: true })
  const grant = db.captureGrants()[0]
  const captured = db.capture({
    ...grant,
    cwd: a.root,
    harness: 'claude-code',
    event: 'Stop',
    sessionId: 'session',
    eventId: 'event',
    at: Date.now() + 1,
    title: 'Handoff',
    body: 'A temporary assistant report',
  })
  index(captured)
  const now = Date.now
  try {
    Date.now = () => captured.createdAt + 31 * 86400000
    assert.equal(db.retrieve({ projectId: a.id, query: 'report', vector: vector() }).total, 0)
    assert.equal(index(captured), false)
    assert.equal(db.indexNext(), null)
  } finally {
    Date.now = now
  }
})
test('restart resumes missing work and indexed memory stays searchable', (t) => {
  const { db, save, index, path, a } = fixture(t)
  const ready = save()
  index(ready)
  const pending = save(a, 'Pending indexing after restart')
  db.close()
  const reopened = new MemoryStore(path)
  try {
    assert.equal(reopened.indexNext().id, pending.id)
    assert.equal(
      reopened.retrieve({ projectId: a.id, query: 'recall architecture', vector: vector() })
        .items[0].id,
      ready.id,
    )
  } finally {
    reopened.close()
  }
})

test('keyword fallback preserves all matches and pagination when inference is unavailable', (t) => {
  const { db, save, a } = fixture(t)
  for (let i = 0; i < 27; i++) save(a, `Ownership decision ${i}`)
  const first = db.retrieve({ projectId: a.id, query: 'ownership' })
  const second = db.retrieve({ projectId: a.id, query: 'ownership', offset: 20 })
  assert.equal(first.total, 27)
  assert.equal(second.total, 27)
  assert.equal(second.items.length, 7)
})

test('a v1 database migrates without changing sources or agent grants; incompatible indexes rebuild', (t) => {
  const { db, save, path, a } = fixture(t)
  const memory = save(),
    credential = db.grantAgent(a.id)
  db.close()
  const old = new DatabaseSync(path)
  old.exec(`DROP TRIGGER invalidate_memory_index; DROP TRIGGER chunk_insert; DROP TRIGGER chunk_delete;
    DROP TABLE chunk_search; DROP TABLE memory_chunks; DROP TABLE memory_indexed; DROP TABLE memory_settings;
    PRAGMA user_version=1;`)
  old.close()
  const migrated = new MemoryStore(path)
  try {
    assert.equal(migrated.authorize(credential), a.id)
    assert.equal(migrated.read({ projectId: a.id, id: memory.id }).source.body, memory.body)
    assert.equal(migrated.indexNext().id, memory.id)
    migrated.commitIndex({
      id: memory.id,
      revision: 1,
      chunks: [
        { start: 0, end: memory.body.length, heading: '', body: memory.body, vector: vector() },
      ],
    })
    const changed = new DatabaseSync(path)
    changed.exec(
      "UPDATE memory_indexed SET model='different-model'; UPDATE memory_chunks SET model='different-model';",
    )
    changed.close()
    assert.equal(migrated.indexNext().id, memory.id)
    assert.equal(
      migrated.retrieve({ projectId: a.id, query: 'unrelated terms', vector: vector() }).total,
      0,
    )
  } finally {
    migrated.close()
  }
})

test('sharing filters whole memories before semantic ranking and limits workflow recall to confirmed notes', (t) => {
  const { db, a, index, save } = fixture(t)
  const hidden = save(a, 'password=some-private-data')
  const pending = db.workflowNote({
    projectId: a.id,
    title: 'Ownership',
    body: 'Unconfirmed handoff',
    sessionId: 's',
    eventId: 'e',
    harness: 'codex',
    selected: true,
  })
  index(hidden)
  index(pending)
  const query = { projectId: a.id, query: 'architecture', vector: vector(), forAgent: true }
  assert.deepEqual(
    db.retrieve(query).items.map((i) => i.id),
    [pending.id],
  )
  assert.equal(db.retrieve({ ...query, confirmedOnly: true }).total, 0)
  assert.equal(db.retrieve({ ...query, forAgent: false }).total, 2)
})
