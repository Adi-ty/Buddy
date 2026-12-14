import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { memoryCapture } from '../integrations/memory-capture.mjs'

test('reporter only sends selected notes after explicit project opt in', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'buddy-capture-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  mkdirSync(join(dir, 'child'))
  const hook = {
    hook_event_name: 'Stop',
    session_id: 's',
    cwd: dir,
    last_assistant_message: 'Done.\nBUDDY_MEMORY: Implemented a shared service.',
  }
  const grants = [{ projectId: 'p', root: dir, token: 'a'.repeat(64), since: 0 }]
  assert.equal(memoryCapture('claude-code', hook, []), null)
  assert.equal(memoryCapture('codex', hook, grants).body, 'Implemented a shared service.')
  assert.equal(
    memoryCapture('claude-code', { ...hook, hook_event_name: 'SubagentStop' }, grants),
    null,
  )
  assert.equal(
    memoryCapture('claude-code', { ...hook, last_assistant_message: undefined }, grants),
    null,
  )
  const packet = memoryCapture('claude-code', hook, grants)
  assert.equal(packet.body, 'Implemented a shared service.')
  assert.equal(
    memoryCapture('claude-code', { ...hook, last_assistant_message: 'ordinary reply' }, grants),
    null,
  )
  assert.equal(packet.projectId, 'p')
  assert.equal(
    memoryCapture('claude-code', { ...hook, cwd: join(dir, 'child') }, grants).projectId,
    'p',
  )
  assert.equal(
    memoryCapture('claude-code', { ...hook, last_assistant_message: 'x'.repeat(24001) }, grants),
    null,
  )
  assert.equal(
    memoryCapture(
      'claude-code',
      { ...hook, last_assistant_message: 'BUDDY_MEMORY: OPENAI_API_KEY=sk-secretvalue' },
      grants,
    ),
    null,
  )
  assert.equal(
    memoryCapture(
      'claude-code',
      { ...hook, last_assistant_message: 'BUDDY_MEMORY: -----BEGIN RSA PRIVATE KEY-----' },
      grants,
    ),
    null,
  )
})

test('a disabled nested project blocks capture inherited from a parent grant', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'buddy-capture-scope-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const child = join(dir, 'child')
  mkdirSync(child)
  const grants = [
    { projectId: 'parent', root: dir, token: 'a'.repeat(64), since: 0 },
    { projectId: 'child', root: child, token: null, since: 0 },
  ]
  assert.equal(
    memoryCapture(
      'claude-code',
      {
        hook_event_name: 'Stop',
        session_id: 's',
        cwd: child,
        last_assistant_message: 'BUDDY_MEMORY: Private child decision',
      },
      grants,
    ),
    null,
  )
})

test('duplicate final-reply hooks have a stable receipt identity', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'buddy-capture-repeat-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const grants = [{ projectId: 'p', root: dir, token: 'a'.repeat(64), since: 0 }]
  const hook = {
    hook_event_name: 'Stop',
    session_id: 's',
    cwd: dir,
    last_assistant_message: 'BUDDY_MEMORY: Keep response validation in main.',
  }
  assert.equal(
    memoryCapture('claude-code', hook, grants).eventId,
    memoryCapture('claude-code', hook, grants).eventId,
  )
  assert.notEqual(
    memoryCapture('claude-code', hook, grants).eventId,
    memoryCapture('claude-code', { ...hook, session_id: 'another' }, grants).eventId,
  )
})

test('selected notes exclude credentials in common log and config formats', async () => {
  const { selectedNote } = await import('../integrations/memory-capture.mjs')
  for (const text of [
    '{"password":"example-secret"}',
    'Authorization: Bearer abcd123456',
    'postgres://user:private@localhost/db',
    'refresh_token=somevalue',
  ]) {
    assert.equal(selectedNote('BUDDY_MEMORY: ' + text), null)
  }
})
