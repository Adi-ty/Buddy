import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { loadSource } from './load-source.mjs'
const { MemoryStore, agentRequest } = await loadSource('tests/memory-entry.ts')
test('MCP tools require a live project grant, reject caller scope overrides, and return source attribution', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'buddy-memory-tools-'))
  mkdirSync(join(dir, 'a'))
  mkdirSync(join(dir, 'b'))
  const db = new MemoryStore(join(dir, 'memory.sqlite'))
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const p = db.addProject(join(dir, 'a')),
    q = db.addProject(join(dir, 'b'))
  const saved = db.save({
    projectId: p.id,
    title: 'Request service',
    body: 'Use shared ownership validation.',
    kind: 'decision',
  })
  const foreign = db.save({
    projectId: q.id,
    title: 'Private',
    body: 'Other project.',
    kind: 'note',
  })
  const credential = db.grantAgent(p.id)
  const call = (name, args = {}, grant = credential) =>
    agentRequest(db, { credential: grant, name, arguments: args })
  assert.equal(call('search_project_memory', { query: 'ownership' }).items[0].id, saved.id)
  assert.equal(call('read_memory_source', { id: saved.id }).source.body, saved.body)
  assert.throws(() => call('search_project_memory', { query: '', projectId: q.id }), /argument/i)
  assert.throws(() => call('read_memory_source', { id: foreign.id }), /not found/i)
  assert.throws(() => call('save_memory'), /tool/i)
  assert.throws(
    () => call('search_project_memory', { query: '' }, { ...credential, token: 'bad' }),
    /authorized/i,
  )
  db.revokeAgent(p.id)
  assert.throws(() => call('get_project_handoff'), /authorized/i)
})
