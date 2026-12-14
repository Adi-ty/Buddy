import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { loadSource } from './load-source.mjs'
import { captureMemory, selectedNote } from '../integrations/memory-capture.mjs'
const { Workflows, WorkflowError } = await loadSource('src/main/workflows.ts')
const { MemoryStore } = await loadSource('tests/memory-entry.ts')
const { parseTurn, launchTurn } = await loadSource('src/main/workflow-cli.ts')

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'buddy-workflow-')))
  const db = new MemoryStore(join(root, 'test.sqlite'))
  t.after(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  const project = db.addProject(root)
  const ids = [randomUUID(), randomUUID()]
  const source = {
    id: 'codex:' + ids[0],
    providerSessionId: ids[0],
    harness: 'codex',
    cwd: root,
    status: 'completed',
  }
  const calls = []
  const deps = {
    memory: { call: async (method, arg) => db[method](arg) },
    get: (id) => (id === source.id ? source : null),
    turn: async (turn) => {
      calls.push(turn)
      return turn.agent === 'codex'
        ? { session: ids[0], reply: 'Done.\nBUDDY_MEMORY: Keep the ownership check here.' }
        : { session: ids[1], reply: 'Review found a race.' }
    },
  }
  const plan = {
    projectId: project.id,
    recall: false,
    rounds: 1,
    steps: [
      { target: source.id, prompt: 'Implement ownership', save: true },
      { target: 'new:claude-code', prompt: '/code-review', save: false },
      { target: 'step:0', prompt: 'Fix it', save: false },
    ],
  }
  return { root, ids, db, source, calls, deps, plan, runner: new Workflows(deps) }
}
async function finish(state) {
  for (let i = 0; i < 200; i++) {
    if (!['waiting', 'manual', 'running', 'stopping'].includes(state.phase)) return state.phase
    await delay(10)
  }
  throw new Error('Timed out')
}
test('busy source waits, linked reviews return to the original session and repeat without a model', async (t) => {
  const { source, runner, plan, db, calls, ids } = fixture(t)
  source.status = 'working'
  plan.rounds = 2
  plan.recall = true
  db.save({
    projectId: plan.projectId,
    title: 'Ownership',
    kind: 'decision',
    body: 'Restrict updates to the owner.',
  })
  const state = runner.start(plan)
  assert.throws(() => runner.start(plan), /already running/)
  await delay(20)
  assert.equal(calls.length, 0)
  source.status = 'completed'
  assert.equal(await finish(state), 'complete')
  assert.deepEqual(
    calls.map((c) => c.session),
    [ids[0], undefined, ids[0], ids[0], ids[1], ids[0]],
  )
  assert.match(calls[0].prompt, /Restrict updates/)
  assert.match(calls[1].prompt, /^\/code-review/)
  assert.match(calls[1].prompt, /ownership check/)
  assert.match(calls[2].prompt, /Review found a race/)
  assert.doesNotMatch(calls[2].prompt, /Before finishing/)
  assert.equal(db.indexStatus().enabled, false)
  const notes = db
    .search({ projectId: plan.projectId, query: '' })
    .items.filter((i) => !i.confirmed)
  assert.equal(notes.length, 1)
  assert.equal(notes[0].body, 'Keep the ownership check here.')
  assert.equal(notes[0].origin, 'codex')
  runner.clear()
  assert.equal(runner.state, null)
})
test('invalid edges, outside sessions and failed or sensitive turns stop the chain', async (t) => {
  const { runner, plan, calls, source, deps, root } = fixture(t)
  assert.throws(() => runner.start({ ...plan, rounds: 0 }))
  assert.equal(
    await finish(
      runner.start({ ...plan, steps: [plan.steps[0], { ...plan.steps[1], target: 'step:3' }] }),
    ),
    'failed',
  )
  source.cwd = tmpdir()
  assert.equal(await finish(runner.start(plan)), 'failed')
  assert.equal(calls.length, 0)
  source.cwd = root
  deps.turn = async (turn) => {
    calls.push(turn)
    throw Error('CLI failed')
  }
  assert.equal(await finish(runner.start(plan)), 'failed')
  deps.turn = async (turn) => {
    calls.push(turn)
    return { reply: 'password=privatevalue', session: randomUUID() }
  }
  assert.equal(await finish(runner.start(plan)), 'failed')
  assert.equal(calls.length, 2)
  assert.deepEqual(runner.state.results, [])
})
test('cancelling an in-flight turn cannot advance or write memory', async (t) => {
  const { runner, plan, deps } = fixture(t)
  deps.turn = ({ signal }) =>
    new Promise((resolve) =>
      signal.addEventListener('abort', () =>
        resolve({ session: randomUUID(), reply: 'BUDDY_MEMORY: discarded' }),
      ),
    )
  const state = runner.start(plan)
  await delay(10)
  runner.stop()
  assert.equal(await finish(state), 'stopped')
  assert.deepEqual(state.results, [])
})
test('installed hooks ask only in opted-in roots and ignore unmarked or malformed notes', async (t) => {
  const { root, db, plan } = fixture(t)
  const path = join(root, 'memory-connection.json')
  const prompt = () =>
    captureMemory(
      join(root, 'bridge.json'),
      'codex',
      { hook_event_name: 'UserPromptSubmit', session_id: 'test', cwd: root },
      Date.now() + 1,
    )
  writeFileSync(path, JSON.stringify({ grants: db.captureGrants() }))
  assert.equal(await prompt(), undefined)
  db.configure({ projectId: plan.projectId, capture: true })
  writeFileSync(path, JSON.stringify({ grants: db.captureGrants() }))
  assert.match((await prompt()).hookSpecificOutput.additionalContext, /BUDDY_MEMORY/)
  for (const reply of [
    'plain',
    'BUDDY_MEMORY: none',
    'BUDDY_MEMORY: password=secret123',
    'BUDDY_MEMORY: fact\nmore',
    'BUDDY_MEMORY: ' + 'x'.repeat(601),
  ])
    assert.equal(selectedNote(reply), null)
})
test('CLI formats require success and the expected session, excluding tool logs', async (t) => {
  const { root, ids } = fixture(t)
  const id = ids[0]
  const codex = [
    { type: 'thread.started', thread_id: id },
    { type: 'item.completed', item: { type: 'command_execution', text: 'hidden' } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'saved' } },
    { type: 'turn.completed' },
  ]
    .map((x) => JSON.stringify(x))
    .join('\n')
  assert.deepEqual(parseTurn('codex', codex, id), { session: id, reply: 'saved' })
  assert.throws(() => parseTurn('codex', codex, ids[1]))
  assert.throws(() => parseTurn('codex', codex + '\n{"type":"turn.failed"}'))
  const open = [
    { type: 'text', sessionID: 'ses_test', part: { text: 'review' } },
    { type: 'step_finish', sessionID: 'ses_test', part: { reason: 'stop' } },
  ]
    .map((x) => JSON.stringify(x))
    .join('\n')
  assert.equal(parseTurn('opencode', open).reply, 'review')
  const path = join(root, 'agent')
  writeFileSync(
    path,
    `#!/usr/bin/env node
process.stdin.setEncoding('utf8')
let prompt=''
process.stdin.on('data',data=>prompt+=data)
process.stdin.on('end',()=>{
 if(process.argv.at(-1)!=='${id}'||process.env.BUDDY_WORKFLOW!=='1')process.exit(1)
 console.log(JSON.stringify({type:'result',subtype:'success',result:prompt,session_id:'${id}'}))
})`,
    { mode: 0o700 },
  )
  const prompt = 'Pass $(echo secret) literally'
  const result = await launchTurn(
    { agent: 'claude-code', cwd: root, session: id, prompt, signal: new AbortController().signal },
    { path, env: process.env },
  )
  assert.equal(result.reply, prompt)
})

test('review gate fixes findings in the original session and continues only on approval', async (t) => {
  const { runner, plan, deps, calls, ids } = fixture(t)
  plan.steps[1].retries = 2
  let reviews = 0
  deps.turn = async (turn) => {
    calls.push(turn)
    if (turn.agent === 'codex') return { reply: 'Ready for review.', session: ids[0] }
    return {
      reply: ++reviews === 1 ? 'BUDDY_REVIEW: FINDINGS\nMissing test' : 'BUDDY_REVIEW: APPROVED',
      session: ids[1],
    }
  }
  assert.equal(await finish(runner.start(plan)), 'complete')
  assert.deepEqual(
    calls.map((c) => c.session),
    [ids[0], undefined, ids[0], ids[1], ids[0]],
  )
  assert.match(calls[2].prompt, /Missing test/)
  assert.match(calls[2].prompt, /Fix confirmed/)
})
test('ambiguous verdict and exhausted findings block later steps', async (t) => {
  const { runner, plan, deps, calls, ids } = fixture(t)
  plan.steps[1].retries = 1
  let reply = 'looks fine'
  deps.turn = async (turn) => {
    calls.push(turn)
    return { session: ids[0], reply }
  }
  assert.equal(await finish(runner.start(plan)), 'review')
  assert.equal(calls.length, 2)
  calls.length = 0
  reply = 'BUDDY_REVIEW: FINDINGS\nWrong scope'
  assert.equal(await finish(runner.start(plan)), 'review')
  assert.equal(calls.length, 4)
  assert.match(runner.state.error, /limit/)
})

const { WorkflowRuns } = await loadSource('src/main/workflow-runs.ts')
test('denied tool with successful Claude exit never counts as implementation', () => {
  const event = {
    type: 'result',
    subtype: 'success',
    session_id: randomUUID(),
    result: 'All done',
    permission_denials: [{ tool_name: 'Write', tool_input: { secret: 'private' } }],
  }
  assert.throws(
    () => parseTurn('claude-code', '{"type":"system"}\n' + JSON.stringify(event)),
    /Permission denied for Write\./,
  )
})
test('denial preserves session, accepts only its manual completion and runs next agent once', async (t) => {
  const { runner, plan, deps, root, ids, calls } = fixture(t)
  plan.steps = [
    { ...plan.steps[0], target: 'new:claude-code' },
    { ...plan.steps[1], target: 'new:codex' },
  ]
  deps.turn = async (turn) => {
    calls.push(turn)
    if (turn.agent === 'claude-code') {
      turn.onSession(ids[1])
      throw new WorkflowError('denied', 'Permission denied for Write.')
    }
    return { reply: 'Reviewed', session: ids[0] }
  }
  let receive
  deps.watch = (key, callback) => {
    assert.equal(key, 'claude-code:' + ids[1])
    receive = callback
    return () => {
      receive = null
    }
  }
  deps.open = async (turn) => {
    assert.equal(turn.session, ids[1])
    assert.equal(turn.prompt, '')
  }
  const state = runner.start(plan)
  assert.equal(await finish(state), 'blocked')
  assert.equal(state.session, ids[1])
  assert.equal(calls.length, 1)
  runner.resume('takeover')
  await delay(20)
  assert.equal(state.phase, 'manual')
  receive(tmpdir(), null, 'wrong project')
  assert.equal(calls.length, 1)
  receive(root, null, 'DDEV setup verified.')
  assert.equal(await finish(state), 'complete')
  assert.equal(calls.length, 2)
  assert.match(calls[1].prompt, /setup verified/)
  assert.equal(receive, null)
})
test('watching an active turn never submits a second prompt', async (t) => {
  const { runner, plan, deps, source, calls, root } = fixture(t)
  source.turnActive = true
  source.turnId = 'active'
  plan.steps.length = 2
  Object.assign(plan.steps[0], { observe: true, prompt: '' })
  deps.watch = (_, receive) => {
    receive(root, 'older', 'stale')
    receive(root, 'active', 'Current work')
    return () => {}
  }
  const state = runner.start(plan)
  await delay(40)
  assert.equal(state.phase, 'complete')
  assert.equal(calls.length, 1)
  assert.match(calls[0].prompt, /Current work/)
  assert.doesNotMatch(calls[0].prompt, /stale/)
})
test('redaction survives restart, corrected handoff skips completed steps and clearing erases the run', async (t) => {
  const { plan, deps, root, calls, ids } = fixture(t)
  const file = join(root, 'runs.sqlite')
  deps.turn = async (turn) => {
    calls.push(turn)
    return {
      session: turn.agent === 'codex' ? ids[0] : ids[1],
      reply: turn.agent === 'codex' ? 'Implemented' : 'Example\n--admin_password=password',
    }
  }
  const manager = new WorkflowRuns(file, deps)
  const state = manager.command('start', plan)
  assert.equal(await finish(state), 'failed')
  assert.equal(state.index, 1)
  const reopened = new WorkflowRuns(file, deps)
  const saved = reopened.command('status')
  assert.equal(saved.preview, 'Example\n[redacted]')
  assert.doesNotMatch(JSON.stringify(saved), /admin_password/)
  assert.throws(() => reopened.command('accept', undefined, { reply: 'password=privatevalue' }))
  assert.equal(
    await finish(reopened.command('accept', undefined, { reply: 'Review completed' })),
    'complete',
  )
  assert.equal(calls.length, 3)
  assert.equal(calls[2].session, ids[0])
  assert.match(calls[2].prompt, /Review completed/)
  reopened.command('clear')
  assert.equal(new WorkflowRuns(file, deps).list().length, 0)
})
test('concurrent runs cannot claim another workflow session', async (t) => {
  const { plan, deps, source, root } = fixture(t)
  source.status = 'working'
  const manager = new WorkflowRuns(join(root, 'runs.sqlite'), deps)
  const a = manager.command('start', plan)
  const b = manager.command('start', plan)
  assert.equal(await finish(b), 'failed')
  assert.match(b.error, /owns this session/)
  manager.command('stop', undefined, { id: a.id })
  assert.equal(await finish(a), 'stopped')
  source.status = 'completed'
  assert.equal(await finish(manager.command('retry', undefined, { id: b.id })), 'complete')
})
test('templates persist without launching a CLI and external prompts stop conflicting turns', async (t) => {
  const { plan, deps, root, calls, source } = fixture(t)
  const file = join(root, 'runs.sqlite')
  deps.turn = async (turn) => {
    calls.push(turn)
    await delay(5000, null, { signal: turn.signal })
  }
  new WorkflowRuns(file, deps).command('save', plan)
  const manager = new WorkflowRuns(file, deps)
  assert.equal(manager.command('status').phase, 'draft')
  assert.equal(calls.length, 0)
  const state = manager.command('start', plan)
  await delay(30)
  assert.equal(state.phase, 'running')
  manager.externalPrompt(source.id)
  assert.equal(await finish(state), 'blocked')
  assert.ok(state.events.some((event) => event.message.includes('External prompt')))
  assert.equal(calls.length, 1)
})

test('bridge forwards a final answer only to the watched main session', async (t) => {
  const { ObservationBridge } = await loadSource('src/main/tracking/bridge.ts')
  const { report } = await import('../integrations/reporter.mjs')
  const { root, ids } = fixture(t)
  const observed = []
  const bridge = new ObservationBridge(root, (event) => {
    observed.push(event)
    return event
  })
  await bridge.start()
  t.after(() => bridge.dispose())
  const config = join(root, 'bridge.json')
  const hook = { harness: 'claude-code', sessionId: ids[0], event: 'Stop', cwd: root }
  const replies = []
  const dispose = bridge.watch('claude-code:' + ids[0], (_, text) => replies.push(text))
  await report(config, { ...hook, sessionId: ids[1] }, 'unrelated')
  await report(config, hook, 'verified implementation')
  dispose()
  await report(config, hook, 'later answer')
  assert.deepEqual(replies, ['verified implementation'])
  assert.doesNotMatch(JSON.stringify(observed), /verified implementation|unrelated|later answer/)
})

test('taking over waits for the background CLI to close and then uses the manual reply', async (t) => {
  const { deps, plan, root, source, ids } = fixture(t)
  let closed = false
  let opened = false
  let receive
  plan.steps.length = 2
  deps.turn = async (turn) => {
    if (turn.agent === 'codex') {
      try {
        await delay(5000, null, { signal: turn.signal })
      } finally {
        await delay(40)
        closed = true
      }
    }
    assert.match(turn.prompt, /Ready from Terminal/)
    return { session: ids[1], reply: 'Reviewed' }
  }
  deps.open = async (turn) => {
    assert.ok(closed)
    assert.equal(turn.session, source.providerSessionId)
    opened = true
  }
  deps.watch = (_, fn) => {
    receive = fn
    return () => {}
  }
  const manager = new WorkflowRuns(join(root, 'runs.sqlite'), deps)
  const state = manager.command('start', plan)
  await delay(15)
  manager.command('takeover')
  assert.equal(opened, false)
  for (let n = 0; n < 50 && !opened; n++) await delay(10)
  assert.ok(opened)
  receive(root, null, 'Ready from Terminal')
  assert.equal(await finish(state), 'complete')
  assert.deepEqual(
    state.results.map((r) => r.reply),
    ['Ready from Terminal', 'Reviewed'],
  )
  opened = false
  await manager.command('open', undefined, { index: 0 })
  assert.ok(opened)
})

test('interactive Claude receives a fresh ID before launch and can hand off without capture', async (t) => {
  const { deps, plan, root, calls, runner } = fixture(t)
  plan.steps = [
    { target: 'new:claude-code', interactive: true, prompt: 'Add DDEV', save: false },
    plan.steps[0],
  ]
  let receive
  deps.watch = (key, callback) => {
    assert.match(key, /^claude-code:/)
    receive = callback
    return () => {}
  }
  deps.open = async (turn, fresh) => {
    assert.equal(fresh, true)
    assert.equal(turn.session, runner.state.session)
    assert.match(turn.prompt, /Add DDEV/)
    receive(root, null, 'DDEV implemented')
  }
  const state = runner.start(plan)
  assert.equal(await finish(state), 'complete')
  assert.equal(calls.length, 1)
  assert.match(calls[0].prompt, /DDEV implemented/)
})
test('OpenCode handoff selects only fresh completed assistant text', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const { openCodeReply } = await loadSource('src/main/workflow-opencode.ts')
  const { root } = fixture(t)
  const file = join(root, 'open.db')
  const db = new DatabaseSync(file)
  db.exec(
    'CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,time_updated INTEGER,data TEXT);CREATE TABLE part(id TEXT,session_id TEXT,message_id TEXT,time_created INTEGER,data TEXT)',
  )
  db.prepare('INSERT INTO message VALUES(1,?,10,100,?)').run(
    'ses_a',
    JSON.stringify({ role: 'assistant', finish: 'stop', time: { completed: 100 } }),
  )
  for (const [type, text] of [
    ['text', 'verified'],
    ['tool', 'hidden'],
  ])
    db.prepare('INSERT INTO part VALUES(1,?,1,99,?)').run('ses_a', JSON.stringify({ type, text }))
  db.close()
  assert.equal(openCodeReply('ses_a', 50, file), 'verified')
  assert.equal(openCodeReply('ses_a', 101, file), '')
  assert.equal(openCodeReply('ses_b', 50, file), '')
})

test('stopping during optional note storage checkpoints the next step across restart', async (t) => {
  const { plan, root, deps, calls } = fixture(t)
  plan.steps.length = 2
  const file = join(root, 'runs.sqlite')
  const manager = new WorkflowRuns(file, deps)
  const call = deps.memory.call
  deps.memory.call = async (method, arg) => {
    if (method === 'workflowNote') {
      assert.equal(new WorkflowRuns(file, deps).command('status').index, 1)
      manager.command('stop')
    }
    return call(method, arg)
  }
  const state = manager.command('start', plan)
  assert.equal(await finish(state), 'stopped')
  assert.equal(state.index, 1)
  const reopened = new WorkflowRuns(file, deps)
  const resumed = reopened.command('retry')
  assert.equal(await finish(resumed), 'complete')
  assert.deepEqual(
    resumed.results.map((x) => x.index),
    [0, 1],
  )
  assert.equal(calls.length, 2)
  assert.match(calls[1].prompt, /ownership check/)
})

test('a failed review retry preserves the original verdict and receives the implementation', async (t) => {
  const { runner, plan, deps, calls, ids } = fixture(t)
  plan.steps.length = 2
  plan.steps[1].retries = 1
  const state = runner.start(plan)
  assert.equal(await finish(state), 'review')
  deps.turn = async (turn) => {
    calls.push(turn)
    throw Error('Check CLI access and permissions.')
  }
  assert.equal(await finish(runner.resume('retry')), 'failed')
  assert.deepEqual(
    state.results.map((x) => x.index),
    [0, 1],
  )
  assert.match(calls[2].prompt, /ownership check/)
  assert.doesNotMatch(calls[2].prompt, /found a race/)
  deps.turn = async () => ({ session: ids[1], reply: 'BUDDY_REVIEW: APPROVED' })
  assert.equal(await finish(runner.resume('retry')), 'complete')
  assert.deepEqual(
    state.results.map((x) => x.accepted),
    [true, false, true],
  )
})

test('a turn ending during project validation cannot consume a later session reply', async (t) => {
  const { runner, plan, deps, source, calls } = fixture(t)
  plan.steps[0].observe = true
  Object.assign(source, { turnActive: true, turnId: null, turnStartedAt: 123 })
  const call = deps.memory.call
  let watched = false
  deps.watch = () => {
    watched = true
    return () => {}
  }
  deps.memory.call = async (...args) => {
    source.turnStartedAt = 456
    return call(...args)
  }
  const state = runner.start(plan)
  assert.equal(await finish(state), 'blocked')
  assert.equal(watched, false)
  assert.equal(calls.length, 0)
  assert.match(state.error, /Turn ended or changed/)
})

test('failed interactive launch discards its reservation and retry uses a fresh ID', async (t) => {
  const { runner, plan, deps, root } = fixture(t)
  plan.steps = [{ target: 'new:claude-code', interactive: true, prompt: 'Implement', save: false }]
  const reservations = []
  let receive
  deps.watch = (_, callback) => {
    receive = callback
    return () => {}
  }
  deps.open = async (turn, fresh) => {
    assert.equal(fresh, true)
    reservations.push(turn.session)
    if (reservations.length === 1) throw Error('Terminal unavailable')
    receive(root, null, 'Implemented')
  }
  const state = runner.start(plan)
  assert.equal(await finish(state), 'failed')
  assert.equal(state.session, undefined)
  assert.deepEqual(state.sessions, {})
  assert.equal(await finish(runner.resume('retry')), 'complete')
  assert.notEqual(reservations[0], reservations[1])
  assert.equal(state.sessions[0], reservations[1])
})

test('external replies during child shutdown are retained and transfer restart requires explicit recovery', async (t) => {
  const { plan, source, deps, root, calls } = fixture(t)
  plan.steps.length = 2
  const file = join(root, 'runs.sqlite')
  const manager = new WorkflowRuns(file, deps)
  const turn = deps.turn
  deps.turn = async (request) => {
    if (request.agent !== 'codex') return turn(request)
    await delay(5000, null, { signal: request.signal })
  }
  let receive
  deps.watch = (_, cb) => {
    receive = cb
    return () => {}
  }
  const state = manager.command('start', plan)
  await delay(20)
  Object.assign(source, { turnId: 'external', turnActive: true })
  manager.externalPrompt(source.id)
  const restarted = new WorkflowRuns(file, deps)
  assert.equal(restarted.command('status').recovery, 'watch')
  assert.throws(() => restarted.command('retry'), /existing session/)
  source.turnActive = false
  receive(root, 'external', 'Finished during exit')
  assert.equal(await finish(state), 'complete')
  assert.match(calls[0].prompt, /Finished during exit/)
})

test('live approvals on idle records prevent scheduling until released', async (t) => {
  const { withPendingControls } = await loadSource('src/main/tracking/pending.ts')
  const { deps, plan, source, runner, calls } = fixture(t)
  source.attention = []
  let pending = [
    { sessionId: source.id, createdAt: 1, id: 'approval', kind: 'permission', tool: 'Write' },
  ]
  deps.get = (id) => (id === source.id ? withPendingControls(source, pending) : null)
  const state = runner.start(plan)
  await delay(25)
  assert.equal(calls.length, 0)
  pending = []
  assert.equal(await finish(state), 'complete')
})

test('only accepted transitions deliver replies and process exit respects changed ownership', async (t) => {
  const { root, ids } = fixture(t)
  const { ObservationBridge } = await loadSource('src/main/tracking/bridge.ts')
  const { SessionStore, normalizeObservation } = await loadSource('tests/tracking-entry.ts')
  const store = new SessionStore(join(root, 'observed.json'))
  const prompts = [],
    replies = []
  const bridge = new ObservationBridge(
    root,
    (event) => {
      const key = event.harness + ':' + event.sessionId
      const before = store.get(key)
      if (!store.apply(event)) return false
      const record = store.get(key)
      return {
        ...record,
        completedNow: before?.status !== 'completed' && record.status === 'completed',
      }
    },
    (key) => prompts.push(key),
  )
  const id = 'codex:' + ids[0]
  const receive = (_, text) => replies.push(text)
  const hook = (event, fields = {}) =>
    normalizeObservation({
      version: 1,
      id: randomUUID(),
      at: Date.now(),
      harness: 'codex',
      sessionId: ids[0],
      cwd: root,
      event,
      ...fields,
    })
  const unwatch = bridge.watch(id, receive)
  const prompt = hook('UserPromptSubmit', { turnId: 'active' })
  bridge.ingest(prompt, { externalPrompt: true })
  bridge.ingest(prompt, { externalPrompt: true })
  bridge.ingest(hook('Stop', { turnId: 'old' }), { finalReply: 'old' })
  assert.deepEqual(prompts, [id])
  assert.deepEqual(replies, [])
  bridge.ingest({ ...hook('Stop', { turnId: 'active' }), source: 'app-server' })
  assert.deepEqual(replies, [''])
  unwatch()
  for (const replaced of [false, true]) {
    await assert.rejects(
      bridge.background(async (attempt) => {
        bridge.ingest(hook('UserPromptSubmit', { turnId: 'child' }), { background: true, attempt })
        if (replaced)
          bridge.ingest(hook('UserPromptSubmit', { turnId: 'new' }), { externalPrompt: true })
        throw Error('exit')
      }),
      /exit/,
    )
    assert.equal(store.get(id).turnActive, replaced)
  }
  const dispose = bridge.watch('opencode:ses_' + ids[1], receive)
  for (const status of ['idle', 'busy', 'idle', 'idle'])
    bridge.ingest(
      hook('session.status', { harness: 'opencode', sessionId: 'ses_' + ids[1], status }),
    )
  assert.deepEqual(replies, ['', ''])
  dispose()
})

test('optional memory failure preserves the next handoff and recall remains project specific', async (t) => {
  const { db, runner, plan, deps, calls } = fixture(t)
  plan.recall = true
  plan.steps.length = 2
  const note = {
    projectId: plan.projectId,
    title: 'Ownership',
    kind: 'note',
    body: 'Use scoped ownership',
  }
  db.save(note)
  db.save({ ...note, body: 'Authorization: Bearer private-token-value' })
  const call = deps.memory.call
  let searches = 0
  deps.memory.call = async (method, arg) => {
    if (method === 'search' && ++searches === 2) throw Error('Memory busy')
    return call(method, arg)
  }
  const state = runner.start(plan)
  assert.equal(await finish(state), 'complete')
  assert.match(calls[0].prompt, /Use scoped ownership/)
  assert.doesNotMatch(calls[0].prompt, /private-token-value/)
  assert.ok(calls[0].prompt.includes(plan.projectId))
  assert.match(calls[1].prompt, /ownership check/)
  assert.ok(state.events.some((e) => e.message.includes('Memory search unavailable')))
})

test('a session that changes project during recall never receives the project notes', async (t) => {
  const { runner, plan, deps, calls, source } = fixture(t)
  plan.recall = true
  const call = deps.memory.call
  deps.memory.call = async (method, arg) => {
    const result = await call(method, arg)
    if (method === 'search') source.cwd = tmpdir()
    return result
  }
  const state = runner.start(plan)
  assert.equal(await finish(state), 'failed')
  assert.match(state.error, /scope changed/)
  assert.equal(calls.length, 0)
})
