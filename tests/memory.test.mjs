import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadSource } from './load-source.mjs'

const { MemoryStore } = await loadSource('tests/memory-entry.ts')
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'buddy-memory-'))
  const a = join(dir, 'a'),
    b = join(dir, 'b')
  mkdirSync(a)
  mkdirSync(b)
  const path = join(dir, 'memory.sqlite')
  const db = new MemoryStore(path)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { db, dir, path, a, b }
}
const note = (projectId, extra = {}) => ({
  projectId,
  title: 'Shared request service',
  body: 'Telegram and Buddy must validate ownership through RequestBridge.',
  kind: 'decision',
  ...extra,
})

test('project identity canonicalizes symlinks, separates equal names, and persists notes', (t) => {
  const { db, dir, path, a, b } = fixture(t)
  symlinkSync(a, join(dir, 'alias'))
  const p = db.addProject(a)
  assert.equal(db.addProject(join(dir, 'alias')).id, p.id)
  const q = db.addProject(b)
  assert.notEqual(q.id, p.id)
  const saved = db.save(note(p.id))
  assert.equal(saved.origin, 'user')
  assert.equal(saved.confirmed, true)
  db.close()
  const reopened = new MemoryStore(path)
  assert.equal(reopened.search({ projectId: p.id, query: 'RequestBridge' }).items[0].id, saved.id)
  reopened.close()
})

test('search is project scoped, safe for FTS punctuation, paginated, and source backed', (t) => {
  const { db, a, b } = fixture(t)
  const p = db.addProject(a),
    q = db.addProject(b)
  const saved = db.save(note(p.id))
  db.save(note(q.id, { title: 'Other project secret' }))
  assert.deepEqual(
    db.search({ projectId: p.id, query: 'RequestBridge' }).items.map((x) => x.id),
    [saved.id],
  )
  assert.equal(db.search({ projectId: p.id, query: '" OR * - :' }).items.length, 0)
  assert.throws(() => db.read({ projectId: q.id, id: saved.id }), /not found/i)
  const detail = db.read({ projectId: p.id, id: saved.id })
  assert.equal(detail.source.body, saved.body)
  for (let i = 0; i < 27; i++) db.save(note(p.id, { title: `Decision ${i}` }))
  const page = db.search({ projectId: p.id, query: '', offset: 0 })
  assert.equal(page.items.length, 20)
  assert.equal(page.total, 28)
  assert.equal(db.search({ projectId: p.id, query: '', offset: 20 }).items.length, 8)
})

test('revisions preserve evidence, require optimistic concurrency, and cannot cross projects', (t) => {
  const { db, a, b } = fixture(t)
  const p = db.addProject(a),
    q = db.addProject(b)
  const saved = db.save(note(p.id))
  const updated = db.save(
    note(p.id, {
      id: saved.id,
      revision: saved.revision,
      body: 'Use the shared service for every answer.',
    }),
  )
  assert.equal(updated.revision, 2)
  assert.equal(db.read({ projectId: p.id, id: saved.id }).source.body, saved.body)
  assert.throws(() => db.save(note(p.id, { id: saved.id, revision: 1 })), /changed/i)
  assert.throws(() => db.save(note(q.id, { id: saved.id, revision: 2 })), /not found/i)
})

test('capture requires opt in, exact live grant, valid observed source and bounded text', (t) => {
  const { db, a } = fixture(t),
    p = db.addProject(a)
  const at = Date.now() + 1
  const capture = {
    projectId: p.id,
    token: 'bad',
    sessionId: 'session',
    eventId: 'event',
    cwd: a,
    at,
    title: 'Build Buddy',
    body: 'Implemented the shared response service.',
    harness: 'claude-code',
    event: 'Stop',
  }
  assert.equal(db.capture(capture), null)
  db.configure({ projectId: p.id, capture: true })
  const grant = db.captureGrants()[0]
  assert.equal(db.capture({ ...capture, token: 'bad' }), null)
  const good = { ...capture, token: grant.token, at: Date.now() + 1 }
  assert.equal(db.capture({ ...good, harness: 'codex' }), null)
  assert.equal(db.capture({ ...good, event: 'SubagentStop' }), null)
  assert.equal(db.capture({ ...good, cwd: '/another-project' }), null)
  const saved = db.capture(good)
  assert.equal(saved.origin, 'claude-code')
  assert.equal(saved.confirmed, false)
  assert.equal(saved.kind, 'handoff')
  assert.equal(db.read({ projectId: p.id, id: saved.id }).source.body, capture.body)
  assert.equal(db.capture(good).id, saved.id)
  assert.equal(db.search({ projectId: p.id, query: '' }).total, 1)
  db.configure({ projectId: p.id, capture: false })
  assert.equal(db.capture({ ...good, eventId: 'late' }), null)
  db.configure({ projectId: p.id, capture: true })
  assert.equal(db.capture({ ...good, eventId: 'after-resume' }), null)
})

test('forget removes search and sources, tombstones prevent replay, and project deletion revokes capture', (t) => {
  const { db, a } = fixture(t),
    p = db.addProject(a)
  db.configure({ projectId: p.id, capture: true })
  const grant = db.captureGrants()[0]
  const input = {
    projectId: p.id,
    token: grant.token,
    sessionId: 's',
    eventId: 'e',
    cwd: a,
    at: Date.now() + 1,
    title: 'Handoff',
    body: 'A remembered choice',
    harness: 'claude-code',
    event: 'Stop',
  }
  const saved = db.capture(input)
  db.forget({ projectId: p.id, id: saved.id })
  assert.equal(db.search({ projectId: p.id, query: 'remembered' }).total, 0)
  assert.throws(() => db.read({ projectId: p.id, id: saved.id }), /not found/i)
  assert.equal(db.capture(input), null)
  db.removeProject(p.id)
  assert.equal(db.capture({ ...input, eventId: 'late' }), null)
  const fresh = db.addProject(a)
  assert.notEqual(fresh.id, p.id)
})

test('input limits and unknown references fail without partial writes', (t) => {
  const { db, a } = fixture(t),
    p = db.addProject(a)
  assert.throws(() => db.save(note(p.id, { body: 'x'.repeat(24001) })), /body/i)
  assert.throws(() => db.save(note(p.id, { kind: 'invented' })), /kind/i)
  assert.throws(() => db.search({ projectId: p.id, query: 'x'.repeat(501) }), /query/i)
  assert.throws(() => db.save(note('unknown')), /project/i)
  assert.equal(db.search({ projectId: p.id, query: '' }).total, 0)
})

test('agent grants scope every retrieval and revocation invalidates old clients', (t) => {
  const { db, a, b } = fixture(t),
    p = db.addProject(a),
    q = db.addProject(b)
  const saved = db.save(note(p.id))
  assert.equal(p.agentAccess, false)
  const grant = db.grantAgent(p.id)
  const granted = db.projects().find((project) => project.id === p.id)
  assert.equal(granted.agentAccess, true)
  assert(!JSON.stringify(granted).includes(grant.token), 'UI state must not include credentials')
  assert.equal(db.projects().find((project) => project.id === q.id).agentAccess, false)
  assert.equal(db.authorize(grant), p.id)
  assert.throws(() => db.authorize({ ...grant, projectId: q.id }), /authorized/i)
  const replacement = db.grantAgent(p.id)
  db.rollbackAgent(grant)
  assert.equal(db.authorize(replacement), p.id)
  db.revokeAgent(p.id)
  assert.equal(db.projects().find((project) => project.id === p.id).agentAccess, false)
  assert.throws(() => db.authorize(grant), /authorized/i)
  assert.equal(db.read({ projectId: p.id, id: saved.id }).id, saved.id)
})

test('retention applies to direct source reads and keeps user-confirmed knowledge', (t) => {
  const { db, a } = fixture(t),
    p = db.addProject(a)
  db.configure({ projectId: p.id, capture: true, retentionDays: 7 })
  const grant = db.captureGrants()[0],
    now = Date.now()
  const input = {
    projectId: p.id,
    token: grant.token,
    sessionId: 's',
    eventId: 'e',
    cwd: a,
    at: now + 1,
    title: 'Work in progress',
    body: 'An assistant claim',
    harness: 'claude-code',
    event: 'Stop',
  }
  const unconfirmed = db.capture(input)
  const kept = db.save(note(p.id))
  t.mock.method(Date, 'now', () => now + 8 * 86400000)
  assert.throws(() => db.read({ projectId: p.id, id: unconfirmed.id }), /not found/i)
  assert.equal(db.read({ projectId: p.id, id: kept.id }).id, kept.id)
})

test('retrieval ranks coding evidence and handles question phrasing without inventing answers', (t) => {
  const { db, a } = fixture(t),
    p = db.addProject(a)
  const bridge = db.save(
    note(p.id, {
      title: 'Shared request service',
      body: 'We chose a shared request service because both Telegram and Buddy need ownership validation.',
    }),
  )
  db.save(
    note(p.id, {
      title: 'CSS conventions',
      body: 'Use theme tokens for the dashboard. Avoid arbitrary colors.',
      kind: 'convention',
    }),
  )
  db.save(
    note(p.id, {
      title: 'Telegram polish',
      body: 'Keep notification messages short.',
      kind: 'note',
    }),
  )
  const found = db.search({
    projectId: p.id,
    query: 'Why did we choose the shared request service?',
  })
  assert.equal(found.items[0]?.id, bridge.id)
  assert.equal(db.search({ projectId: p.id, query: 'RequestBridge' }).total, 0)
  assert.equal(db.search({ projectId: p.id, query: 'kubernetes deployment' }).total, 0)
})

test('recent handoffs follow source time rather than favoring an older confirmed report', (t) => {
  const { db, a } = fixture(t),
    p = db.addProject(a)
  db.configure({ projectId: p.id, capture: true })
  const grant = db.captureGrants()[0],
    at = Date.now() + 1
  const base = {
    projectId: p.id,
    token: grant.token,
    sessionId: 's',
    cwd: a,
    at,
    title: 'Handoff',
    body: 'Older report',
    harness: 'claude-code',
    event: 'Stop',
  }
  const old = db.capture({ ...base, eventId: 'first' })
  const recent = db.capture({
    ...base,
    eventId: 'second',
    at: at + 1,
    body: 'Latest unfinished work',
  })
  db.save({
    projectId: p.id,
    id: old.id,
    revision: old.revision,
    title: old.title,
    body: old.body,
    kind: 'handoff',
  })
  assert.equal(db.search({ projectId: p.id, query: '', kind: 'handoff' }).items[0].id, recent.id)
})

test('overlapping project roots are rejected so forgetting a project cannot resume parent capture', (t) => {
  const { db, a } = fixture(t)
  const child = join(a, 'child')
  mkdirSync(child)
  db.addProject(a)
  assert.throws(() => db.addProject(child), /overlap/i)
})

test('forget removes source bytes as well as search results from the live database', (t) => {
  const { db, a, path } = fixture(t),
    p = db.addProject(a)
  const body = 'UniqueDeletedSourceEvidence2026'
  const saved = db.save(note(p.id, { body }))
  db.forget({ projectId: p.id, id: saved.id })
  assert.equal(readFileSync(path).includes(Buffer.from(body)), false)
  assert.equal(statSync(path).mode & 0o777, 0o600)
})
