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

test('one read-only connection discovers current and future projects with explicit scope and safe sources', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'buddy-shared-'))
  const db = new MemoryStore(join(dir, 'memory.sqlite'))
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const add = (name) => {
    const path = join(dir, name)
    mkdirSync(path)
    return db.addProject(path)
  }
  const a = add('first')
  const credential = db.grantAgent('all')
  const call = (name, args = {}, cwd = a.root) =>
    agentRequest(db, { name, credential, cwd, arguments: args })
  assert.equal(db.globalAccess(), true)
  const b = add('second')
  const listed = call('list_memory_projects')
  assert.deepEqual(listed, [
    { id: a.id, name: a.name, isDefault: true },
    { id: b.id, name: b.name, isDefault: false },
  ])
  assert.throws(() => call('search_project_memory', { query: '' }, dir), /project argument/)
  const projectId = b.id
  const original = db.save({
    projectId,
    title: 'Previous title',
    kind: 'handoff',
    body: 'Remove this private line',
  })
  const current = db.save({ ...original, title: 'Design', body: 'Keep ownership local' })
  const hidden = db.save({
    projectId,
    title: 'Design',
    kind: 'handoff',
    body: 'Authorization: Bearer sample-token-123',
  })
  assert.equal(call('get_project_handoff').total, 0)
  assert.equal(call('get_project_handoff', { projectId }).total, 1)
  assert.equal(
    call('search_project_memory', { projectId, query: 'ownership' }).items[0].id,
    current.id,
  )
  const detail = call('read_memory_source', { projectId, id: current.id })
  assert.equal(detail.body, current.body)
  assert.equal(detail.source.originalWithheld, true)
  assert.doesNotMatch(JSON.stringify(detail), /Previous title|private line/)
  assert.throws(() => call('read_memory_source', { projectId, id: hidden.id }), /not found/)
  db.save({ ...current, superseded: true })
  assert.throws(() => call('read_memory_source', { projectId, id: current.id }), /not found/)
  assert.throws(() => call('save_memory', { projectId }), /tool/)
  db.removeProject(projectId)
  assert.equal(call('list_memory_projects').length, 1)
  assert.throws(() => call('get_project_handoff', { projectId }), /project argument/)
  db.revokeAgent('all')
  assert.equal(db.globalAccess(), false)
  assert.throws(() => call('list_memory_projects'), /authorized/)
})
