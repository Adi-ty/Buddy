import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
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

test('optional verification gaps reach review while required work and questions pause the chain', async (t) => {
  const { runner, plan, deps, calls, ids } = fixture(t)
  plan.steps.pop()
  plan.steps[1].role = 'reviewer'
  let reply = 'BUDDY_BLOCKED — Live verification requires API access.'
  deps.turn = async (turn) => {
    calls.push(turn)
    if (turn.agent === 'codex') return { session: ids[0], reply }
    return { session: ids[1], reply: 'BUDDY_REVIEW: APPROVED' }
  }
  const blocked = runner.start(plan)
  assert.equal(await finish(blocked), 'blocked')
  assert.equal(calls.length, 1)
  assert.match(blocked.error, /Live verification requires API access/)
  assert.match(calls[0].prompt, /structured question tool/)
  assert.match(calls[0].prompt, /optional checks/)
  reply = 'Classifier implemented. Mocked tests passed. Live verification unavailable due to DNS.'
  for (const retries of [0, 1]) {
    plan.steps[1].retries = retries
    assert.equal(await finish(runner.start(plan)), 'complete')
    assert.equal(calls.at(-1).agent, 'claude-code')
    assert.ok(calls.at(-1).prompt.includes(reply))
  }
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
  await manager.command('open', undefined, { resultIndex: 0 })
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
      const applied = store.apply(event)
      if (!applied) return false
      const record = store.get(key)
      return {
        ...record,
        replyOnly: applied === 'reply-only',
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
  const stop = hook('Stop', { turnId: 'active' })
  const native = { ...hook('Stop', { turnId: 'active' }), source: 'app-server', at: stop.at + 1 }
  bridge.ingest(native)
  const completed = store.get(id)
  assert.equal(completed.status, 'completed')
  assert.deepEqual(replies, [])
  bridge.ingest(hook('Stop', { at: stop.at, turnId: 'old' }), { finalReply: 'old' })
  bridge.ingest(hook('Stop', { at: stop.at }), { finalReply: 'unknown' })
  bridge.ingest(stop, { finalReply: 'Done' })
  bridge.ingest(stop, { finalReply: 'duplicate' })
  assert.deepEqual(replies, ['Done'])
  assert.deepEqual(store.get(id), completed)
  bridge.ingest({ ...hook('Interrupt', { turnId: 'active' }), source: 'app-server', at: native.at })
  bridge.ingest(hook('Stop', { at: stop.at, turnId: 'active' }), { finalReply: 'after interrupt' })
  assert.deepEqual(replies, ['Done', ''])
  await delay(2)
  replies.length = 0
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
  assert.deepEqual(replies, [''])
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

test('an interrupted Claude skill review restarts in a fresh Terminal parent without replaying implementation', async (t) => {
  const { deps, plan, root, ids, calls } = fixture(t)
  plan.steps = [
    { target: 'new:claude-code', prompt: 'Implement DDEV', save: false },
    { ...plan.steps[1], prompt: '/code-review Check the DDEV setup', retries: 2 },
  ]
  const file = join(root, 'runs.sqlite')
  let received
  deps.watch = (key, callback) => {
    received = callback
    return () => {}
  }
  deps.turn = async (turn) => {
    calls.push(turn)
    if (calls.length === 1) return { session: ids[0], reply: 'DDEV implemented' }
    turn.onSession(ids[1])
    // Simulate Buddy exiting after the reviewer linked but before its verdict.
    return new Promise(() => {})
  }
  const first = new WorkflowRuns(file, deps)
  const state = first.command('start', plan)
  for (let n = 0; n < 100 && !state.sessions[1]; n++) await delay(10)
  assert.equal(state.phase, 'running')
  assert.equal(state.sessions[1], ids[1])
  assert.equal(state.index, 1)
  assert.equal(calls[1].session, undefined)
  assert.match(calls[1].name, /step 2 review/)
  assert.doesNotMatch(calls[1].prompt, /^\//)
  assert.match(calls[1].prompt, /code-review/)
  let opened
  deps.open = async (turn, fresh) => {
    opened = turn
    assert.equal(fresh, true)
    assert.notEqual(turn.session, ids[1])
    assert.match(turn.prompt, /DDEV implemented/)
    assert.match(turn.prompt, /BUDDY_REVIEW/)
    received(root, null, 'BUDDY_REVIEW: APPROVED\nChecks passed')
  }
  const reopened = new WorkflowRuns(file, deps)
  const recovered = reopened.command('restartReview')
  assert.equal(await finish(recovered), 'complete', recovered.error)
  assert.equal(calls.length, 2)
  assert.equal(recovered.sessions[0], ids[0])
  assert.equal(recovered.sessions[1], opened.session)
  assert.throws(() => reopened.command('restartReview'), /No interrupted review/)
})

test('Terminal launches named interactive Claude sessions and resumes them by ID', async () => {
  const { terminalArguments } = await loadSource('src/main/workflow-terminal.ts')
  const session = randomUUID()
  const turn = {
    agent: 'claude-code',
    session,
    name: 'Buddy example step 1',
    prompt: 'Review the diff',
  }
  assert.deepEqual(terminalArguments(turn, true), [
    '--session-id',
    session,
    '--name',
    turn.name,
    '--',
    turn.prompt,
  ])
  assert.deepEqual(terminalArguments(turn, false), ['--resume', session, '--', turn.prompt])
})

test('interactive Codex, OpenCode, and Claude hand off in order and resume the original Codex session', async (t) => {
  const { runner, plan, deps, root, ids } = fixture(t)
  const { terminalArguments } = await loadSource('src/main/workflow-terminal.ts')
  plan.steps = ['new:codex', 'new:opencode', 'new:claude-code', 'step:0'].map((target, index) => ({
    target,
    interactive: true,
    prompt: 'Work on step ' + index,
    save: false,
  }))
  const launches = new Map(),
    watches = new Map(),
    calls = []
  deps.onLaunch = (attempt, connect) => {
    launches.set(attempt, connect)
    return () => launches.delete(attempt)
  }
  deps.watch = (key, receive) => {
    watches.set(key, receive)
    return () => watches.delete(key)
  }
  deps.open = async (turn, fresh) => {
    const args = terminalArguments(turn, fresh)
    const i = calls.length
    calls.push(turn)
    if (i === 0) {
      assert.deepEqual(args, ['--no-daemon', '--', turn.prompt])
      assert.ok(turn.attempt)
      const connect = launches.get(turn.attempt)
      connect('claude-code', root, ids[1])
      connect('codex', tmpdir(), ids[1])
      connect('codex', root, 'invalid')
      assert.equal(watches.size, 0)
      connect('codex', root, ids[0])
      assert.equal(launches.size, 0)
    } else {
      assert.ok(turn.prompt.includes('Finished ' + (i - 1)))
    }
    if (i === 1) {
      assert.match(turn.session, /^ses_[a-f0-9]{26}$/)
      assert.deepEqual(args, ['--session', turn.session, '--prompt', turn.prompt])
      assert.deepEqual(terminalArguments(turn, false), args)
    }
    if (i === 2) assert.equal(args[0], '--session-id')
    if (i === 3) assert.deepEqual(args, ['resume', ids[0], '--', turn.prompt])
    watches.get(turn.agent + ':' + (turn.session ?? ids[0]))(root, null, 'Finished ' + i)
  }
  const state = runner.start(plan)
  assert.equal(await finish(state), 'complete', state.error)
  assert.deepEqual(
    state.results.map((r) => r.agent),
    ['codex', 'opencode', 'claude-code', 'codex'],
  )
  assert.equal(state.sessions[0], ids[0])
  assert.equal(state.sessions[3], ids[0])
  assert.equal(watches.size, 0)
})

test('the observation bridge pairs an interactive launch only with its own main session', async (t) => {
  const { root, ids } = fixture(t)
  const { ObservationBridge } = await loadSource('src/main/tracking/bridge.ts')
  const bridge = new ObservationBridge(root, (e) => e)
  t.after(() => bridge.dispose())
  const attempt = randomUUID(),
    seen = []
  const dispose = bridge.onLaunch(attempt, (event) => seen.push(event.sessionId))
  const event = { harness: 'codex', cwd: root, sessionId: ids[0], event: 'SessionStart' }
  bridge.ingest(event, { attempt: randomUUID() })
  bridge.ingest(event, { attempt, background: true })
  bridge.ingest({ ...event, parentId: ids[1] }, { attempt })
  bridge.ingest({ ...event, event: 'Stop' }, { attempt })
  assert.deepEqual(seen, [])
  bridge.ingest(event, { attempt })
  dispose()
  bridge.ingest(event, { attempt })
  assert.deepEqual(seen, [ids[0]])
})

for (const op of ['watch', 'accept']) {
  test(
    'unreported Terminal session can rejoin via ' + op + ' without replay after restart',
    async (t) => {
      const { plan, root, deps, calls, ids, source } = fixture(t)
      plan.steps[0] = { ...plan.steps[0], target: 'new:codex', interactive: true }
      let opens = 0
      deps.open = async () => {
        opens++
      }
      deps.onLaunch = () => () => {}
      deps.watch = (key, receive) => {
        assert.equal(key, 'codex:' + ids[1])
        queueMicrotask(() => receive(root, null, 'Already implemented'))
        return () => {}
      }
      const file = join(root, 'runs.sqlite')
      const runs = new WorkflowRuns(file, deps)
      const state = runs.command('start', plan)
      for (let i = 0; i < 50 && !opens; i++) await delay(10)
      runs.command('stop')
      assert.equal(await finish(state), 'stopped')
      deps.turn = async (turn) => {
        calls.push(turn)
        return { session: turn.session ?? ids[0], reply: 'Reviewed' }
      }
      const reopened = new WorkflowRuns(file, deps)
      const recover = (sessionId) =>
        reopened.command(op, undefined, { id: state.id, sessionId, reply: 'Already implemented' })
      assert.throws(() => recover('invalid'), /session ID/)
      source.cwd = tmpdir()
      const rejected = recover(ids[0])
      assert.equal(await finish(rejected), 'failed')
      assert.equal(rejected.session, undefined)
      assert.match(rejected.error, /main session/)
      const recovered = recover(ids[1])
      assert.equal(await finish(recovered), 'complete', recovered.error)
      assert.equal(opens, 1)
      assert.deepEqual(
        calls.map((t) => t.agent),
        ['claude-code', 'codex'],
      )
      assert.match(calls[0].prompt, /Already implemented/)
      assert.equal(calls[1].session, ids[1])
      assert.equal(recovered.sessions[0], ids[1])
    },
  )
}

test('interrupted follow-up review preserves the fix and resets only reviewer aliases', async (t) => {
  const { plan, root, deps, ids, calls } = fixture(t)
  plan.steps[1].retries = 2
  plan.steps[2].target = 'step:1'
  deps.turn = async (turn) => {
    calls.push(turn)
    if (calls.length === 4) throw Error('Lost reviewer')
    return {
      session: turn.session ?? ids[0],
      reply: calls.length === 2 ? 'BUDDY_REVIEW: FINDINGS' : 'Fixed implementation',
    }
  }
  const file = join(root, 'review.sqlite')
  const state = new WorkflowRuns(file, deps).command('start', plan)
  assert.equal(await finish(state), 'failed')
  assert.equal(state.attempts[1], 1)
  let receive
  deps.watch = (_, fn) => {
    receive = fn
    return () => {}
  }
  deps.open = async (turn, fresh) => {
    assert.ok(fresh)
    assert.match(turn.prompt, /Fixed implementation/)
    assert.notEqual(turn.session, ids[0])
    receive(root, null, 'BUDDY_REVIEW: APPROVED')
  }
  const recovered = new WorkflowRuns(file, deps).command('restartReview')
  assert.equal(await finish(recovered), 'complete', recovered.error)
  assert.equal(recovered.sessions[0], ids[0])
  assert.equal(recovered.sessions[2], recovered.sessions[1])
  assert.equal(calls[4].session, recovered.sessions[1])
  assert.equal(recovered.results[1].reply, 'BUDDY_REVIEW: FINDINGS')
  const opened = []
  deps.open = async (turn) => opened.push(turn.session)
  const copied = []
  deps.copy = (id) => copied.push(id)
  const history = new WorkflowRuns(file, deps)
  for (const resultIndex of [1, 3]) await history.command('open', undefined, { resultIndex })
  assert.deepEqual(opened, [ids[0], recovered.sessions[1]])
  for (const resultIndex of [1, 3]) history.command('copy', undefined, { resultIndex })
  assert.deepEqual(copied, opened)
  history.command('copy', undefined, { index: 1 })
  assert.equal(copied.at(-1), recovered.sessions[1])
  assert.throws(() => history.command('open', undefined, { resultIndex: 99 }))
  assert.throws(() => history.command('copy', undefined, { resultIndex: -1 }))
})

test('Terminal shell receives discovered paths and only the current workflow marker', async () => {
  const { execFileSync } = await import('node:child_process')
  const { terminalEnvironment } = await loadSource('src/main/workflow-terminal.ts')
  const paths = {
    PATH: "/tools/a'b $(echo bad)",
    HOME: '/profile',
    CODEX_HOME: '/codex',
    OPENCODE_CONFIG_DIR: '/custom',
    XDG_DATA_HOME: '/data',
    CLAUDE_CONFIG_DIR: '/claude',
  }
  for (const attempt of [undefined, randomUUID()]) {
    const script = terminalEnvironment(
      { ...paths, API_KEY: 'private', BUDDY_WORKFLOW: '1', BUDDY_WORKFLOW_ATTEMPT: 'old' },
      attempt,
    ).join('\n')
    assert.doesNotMatch(script, /private/)
    const out = execFileSync('/bin/sh', ['-c', script + '\n/usr/bin/env'], {
      encoding: 'utf8',
      env: { OPENCODE_CONFIG: '/stale', BUDDY_WORKFLOW: '1', BUDDY_WORKFLOW_ATTEMPT: 'stale' },
    })
    for (const [key, value] of Object.entries(paths))
      assert.ok(out.split('\n').includes(key + '=' + value))
    assert.doesNotMatch(out, /BUDDY_WORKFLOW=|stale/)
    assert.equal(out.match(/BUDDY_WORKFLOW_ATTEMPT=(.*)/)?.[1], attempt)
  }
})

const { graphFor, removeStep } = await loadSource('src/shared/workflow-graph.ts')
const { templates, applyTemplate } = await loadSource('src/shared/workflow-templates.ts')
const task = (prompt, after, changes = {}) => ({
  prompt,
  after,
  target: 'new:codex',
  save: false,
  ...changes,
})

test('independent roots start together, fan out and join only the connected replies in input order', async (t) => {
  const { plan, runner, deps, calls } = fixture(t)
  plan.steps = [
    task('Join', [3, 2]),
    task('Root', []),
    task('Left', [1]),
    task('Right', [1]),
    task('Other', []),
  ]
  const pending = new Map()
  deps.turn = async (turn) => {
    const key = turn.prompt.split('\n')[0]
    calls.push(key)
    pending.set(key, { turn, ...Promise.withResolvers() })
    return pending.get(key).promise
  }
  const finishTask = async (key) => {
    pending.get(key).resolve({ session: randomUUID(), reply: key + ' evidence' })
    await delay(5)
  }
  const state = runner.start(plan)
  await delay(10)
  assert.deepEqual(calls, ['Root', 'Other'])
  await finishTask('Root')
  assert.deepEqual(calls, ['Root', 'Other', 'Right', 'Left'])
  assert.match(pending.get('Left').turn.prompt, /Root evidence/)
  assert.doesNotMatch(pending.get('Other').turn.prompt, /evidence/)
  await finishTask('Left')
  await finishTask('Other')
  assert.ok(!pending.has('Join'))
  await finishTask('Right')
  const prompt = pending.get('Join').turn.prompt
  assert.match(prompt, /Right evidence.*Left evidence/)
  assert.doesNotMatch(prompt, /Root evidence|Other evidence/)
  await finishTask('Join')
  assert.equal(await finish(state), 'complete')
})

test('parallel review retries only the selected path, retains sessions, and waits for approval before releasing outputs', async (t) => {
  const { plan, runner, deps, calls } = fixture(t)
  plan.steps = [
    task('Author', []),
    task('Tests', [0]),
    task('Review', [0, 1], { returnTo: 0, retries: 1 }),
    task('Publish', [0]),
    task('Independent', []),
  ]
  let reviews = 0
  deps.turn = async (turn) => {
    calls.push(turn)
    const reply = turn.prompt.startsWith('Review')
      ? ++reviews === 1
        ? 'BUDDY_REVIEW: FINDINGS\nIssue'
        : 'BUDDY_REVIEW: APPROVED'
      : turn.prompt.startsWith('Verify the review')
        ? 'Fixed it'
        : 'OK'
    return { session: turn.session ?? randomUUID(), reply }
  }
  const state = runner.start(plan)
  assert.equal(await finish(state), 'complete', state.error)
  assert.deepEqual(
    state.results.map((r) => r.index),
    [0, 4, 1, 2, 0, 1, 2, 3],
  )
  assert.equal(calls[4].session, state.sessions[0])
  assert.match(calls[4].prompt, /Issue/)
  assert.match(calls.at(-1).prompt, /Fixed it/)
  assert.equal(state.attempts[2], 1)
})

test('fixed loops carry feedback, use normal prompts, and reset their budget each round', async (t) => {
  const { plan, runner, deps, calls } = fixture(t)
  plan.rounds = 2
  plan.steps = [task('Draft', []), task('Edit', [0], { repeat: true, retries: 2, returnTo: 0 })]
  deps.turn = async (turn) => {
    calls.push(turn)
    return { session: turn.session ?? randomUUID(), reply: 'Pass ' + calls.length }
  }
  const state = runner.start(plan)
  assert.equal(await finish(state), 'complete')
  assert.equal(calls.length, 12)
  assert.match(calls[2].prompt, /^Draft.*Pass 2/s)
  assert.match(calls[6].prompt, /Pass 6/)
  assert.ok(calls.every((c) => !c.prompt.includes('BUDDY_REVIEW')))
})

test('retry after restart preserves successful branches and keeps the join pending', async (t) => {
  const { plan, root, deps, calls } = fixture(t)
  plan.steps = [task('First', []), task('Second', []), task('Join', [0, 1])]
  let failed = false
  deps.turn = async (turn) => {
    const key = turn.prompt.split('\n')[0]
    calls.push(key)
    if (key === 'First' && !failed) {
      failed = true
      throw Error('Interrupted')
    }
    return { session: randomUUID(), reply: key + ' result' }
  }
  const file = join(root, 'parallel.sqlite')
  const state = new WorkflowRuns(file, deps).command('start', plan)
  assert.equal(await finish(state), 'failed')
  assert.equal(state.nodes[1].phase, 'complete')
  const reopened = new WorkflowRuns(file, deps)
  assert.throws(() => reopened.command('retry', undefined, { index: 1 }))
  assert.throws(() => reopened.command('retry', undefined, { index: 2 }))
  assert.equal(await finish(reopened.command('retry', undefined, { index: 0 })), 'complete')
  assert.deepEqual(calls, ['First', 'Second', 'First', 'Join'])
})

test('graph validation rejects cycles, duplicates, invalid destinations and concurrent session reuse', (t) => {
  const { source, runner, plan } = fixture(t)
  const check = (steps) => assert.throws(() => runner.start({ ...plan, steps }))
  check([task('A', [1]), task('B', [0])])
  check([task('A', []), task('B', [0, 0])])
  check([task('A', []), task('B', [], { retries: 1, returnTo: 0 })])
  check([task('A', [], { target: source.id }), task('B', [], { target: source.id })])
  check([task('A', []), task('B', [], { target: 'step:0' })])
  check([task('A', [], { model: '--unsafe' })])
  const steps = removeStep(
    [task('A', []), task('B', []), task('C', [1], { target: 'step:1', retries: 2, returnTo: 1 })],
    0,
  )
  assert.deepEqual(steps[1], task('C', [0], { target: 'step:0', retries: 2, returnTo: 0 }))
  assert.equal(graphFor(steps).issue, '')
})

test('built-in workflows are independent editable plans and can all reach verification or approval', async (t) => {
  const { runner, plan, deps, root } = fixture(t)
  const git = (...args) => execFileSync('git', args, { cwd: root })
  git('init', '--quiet')
  git(
    '-c',
    'user.name=Buddy',
    '-c',
    'user.email=buddy@example.org',
    '-c',
    'commit.gpgsign=false',
    'commit',
    '--allow-empty',
    '-qm',
    'Fixture',
  )
  deps.worktreeRoot = realpathSync(mkdtempSync(join(tmpdir(), 'buddy-checkouts-')))
  t.after(() => rmSync(deps.worktreeRoot, { recursive: true, force: true }))
  plan.steps = [task('Requested change', [])]
  deps.turn = async (turn) => ({
    session: turn.session ?? randomUUID(),
    reply: turn.prompt.includes('BUDDY_REVIEW') ? 'BUDDY_REVIEW: APPROVED' : 'Evidence',
  })
  for (const key of Object.keys(templates)) {
    const custom = applyTemplate(plan, key)
    custom.steps.forEach((s) => (s.interactive = false))
    const state = runner.start(custom)
    assert.equal(await finish(state), 'complete', key + ' ' + state.error)
    assert.equal(state.results.length, custom.steps.length)
    if (key === 'Compare implementations') {
      assert.notEqual(state.worktrees[1], state.worktrees[2])
      assert.notEqual(state.worktrees[1], root)
      let opened
      deps.open = async (turn) => {
        opened = turn.cwd
      }
      await runner.openResult(
        state.results.find((r) => r.index === 1),
        () => false,
      )
      assert.equal(opened, state.worktrees[1])
    }
    assert.equal(custom.steps[0].prompt, 'Requested change')
    assert.equal(applyTemplate(plan, key).steps[1].interactive, true)
  }
})

test('model overrides are passed to every CLI for fresh and resumed sessions', async () => {
  const { argumentsFor } = await loadSource('src/main/workflow-cli.ts')
  const { terminalArguments } = await loadSource('src/main/workflow-terminal.ts')
  for (const agent of ['codex', 'claude-code', 'opencode']) {
    for (const fresh of [true, false]) {
      const session = agent === 'opencode' ? 'ses_test' : randomUUID()
      const model = 'vendor/test'
      const turn = {
        agent,
        session: fresh && agent === 'codex' ? undefined : session,
        model,
        prompt: 'task',
        attempt: 'test',
      }
      for (const args of [
        argumentsFor(agent, fresh ? undefined : session, undefined, model),
        terminalArguments(turn, fresh),
      ]) {
        assert.ok(args.includes('--model'))
        assert.equal(args[args.indexOf('--model') + 1], model)
      }
    }
  }
})

test('parallel Terminal watches allow one manual recovery while keeping other replies separate', async (t) => {
  const { deps, root, plan, ids, calls } = fixture(t)
  plan.steps = [
    task('Author', [], { interactive: true }),
    task('Audit', [], { interactive: true, target: 'new:claude-code' }),
    task('Join', [0, 1], { interactive: true, target: 'new:opencode' }),
  ]
  const watches = new Map()
  deps.watch = (id, receive) => {
    assert.ok(!watches.has(id))
    watches.set(id, receive)
    return () => watches.delete(id)
  }
  let connect
  deps.onLaunch = (_, fn) => {
    connect = fn
    return () => {
      connect = undefined
    }
  }
  deps.open = async (turn) => {
    calls.push(turn)
  }
  const runs = new WorkflowRuns(join(root, 'terminal.sqlite'), deps)
  const state = runs.command('start', plan)
  await delay(10)
  assert.deepEqual(
    calls.map((c) => c.agent),
    ['codex', 'claude-code'],
  )
  connect('codex', root, ids[0])
  assert.equal(watches.size, 2)
  watches.get('claude-code:' + calls[1].session)(root, null, '')
  await delay(10)
  assert.equal(state.nodes[1].phase, 'blocked')
  assert.equal(state.nodes[0].phase, 'manual')
  runs.command('accept', undefined, { index: 1, reply: 'Audit evidence' })
  await delay(10)
  assert.equal(calls.length, 2)
  assert.equal(watches.size, 1)
  watches.get('codex:' + ids[0])(root, null, 'Implementation evidence')
  await delay(10)
  assert.equal(calls.length, 3)
  assert.match(calls[2].prompt, /Implementation evidence.*Audit evidence/s)
  watches.get('opencode:' + calls[2].session)(root, null, 'Verified')
  assert.equal(await finish(state), 'complete')
  assert.deepEqual(
    state.results.map((r) => r.index),
    [1, 0, 2],
  )
  assert.equal(watches.size, 0)
})

test('stopping parallel Terminal nodes preserves both sessions for individual recovery after restart', async (t) => {
  const { deps, root, plan, calls } = fixture(t)
  plan.steps = ['claude-code', 'opencode'].map((agent) =>
    task('Work', [], { interactive: true, target: 'new:' + agent }),
  )
  let watching = 0
  deps.watch = () => {
    watching++
    return () => {
      watching--
    }
  }
  deps.open = async (turn) => {
    calls.push(turn)
  }
  const file = join(root, 'restart.sqlite')
  const runs = new WorkflowRuns(file, deps)
  const state = runs.command('start', plan)
  await delay(10)
  assert.equal(watching, 2)
  runs.command('stop')
  assert.equal(await finish(state), 'stopped')
  assert.equal(watching, 0)
  const restored = new WorkflowRuns(file, deps)
  const recovering = restored.command('accept', undefined, { index: 1, reply: 'Second' })
  assert.equal(await finish(recovering), 'stopped')
  assert.equal(recovering.index, 0)
  restored.command('accept', undefined, { index: 0, reply: 'First' })
  assert.equal(await finish(recovering), 'complete')
  assert.deepEqual(
    recovering.results.map((r) => r.session),
    [calls[1].session, calls[0].session],
  )
  assert.equal(calls.length, 2)
})

test('CLI discovery cannot redirect a workflow to a moved or child session', async (t) => {
  const { resolveWorkflowCli } = await loadSource('src/main/workflow-turn.ts')
  const { root, source, deps } = fixture(t)
  const turn = {
    cwd: root,
    agent: source.harness,
    session: source.providerSessionId,
    prompt: 'Private handoff',
    signal: new AbortController().signal,
  }
  for (const change of [{ cwd: tmpdir() }, { parentId: randomUUID() }, { cwd: null }]) {
    Object.assign(source, { cwd: root, parentId: null })
    await assert.rejects(
      resolveWorkflowCli(
        turn,
        async () => {
          Object.assign(source, change)
          return { path: 'codex', env: {} }
        },
        deps.get,
      ),
      /scope changed/,
    )
  }
})

test('opening a saved result rejects a tracked session that lost its directory', async (t) => {
  const { runner, plan, deps, source } = fixture(t)
  plan.steps.length = 1
  const state = runner.start(plan)
  assert.equal(await finish(state), 'complete')
  source.cwd = null
  let opened = false
  deps.open = async () => {
    opened = true
  }
  await assert.rejects(
    runner.openResult(state.results[0], () => false),
    /scope changed/,
  )
  assert.equal(opened, false)
})

test('a completed source can disappear before a new agent runs, but reusing it requires tracking', async (t) => {
  const { runner, plan, deps, calls } = fixture(t)
  const turn = deps.turn
  deps.turn = async (request) => {
    const response = await turn(request)
    deps.get = () => null
    return response
  }
  const state = runner.start(plan)
  assert.equal(await finish(state), 'failed')
  assert.equal(state.index, 2)
  assert.match(state.error, /tracked main session/)
  assert.equal(calls.length, 2)
  assert.match(calls[1].prompt, /ownership check/)
})

test('parallel sessions cannot be linked to the same new provider session', async (t) => {
  const { runner, plan } = fixture(t)
  plan.steps = [task('A', []), task('B', [])]
  const state = runner.start(plan)
  assert.equal(await finish(state), 'failed')
  assert.match(state.error, /already used/)
  assert.equal(state.results.length, 1)
})

test('a second review cannot turn an earlier review gate into a fixer and bypass its verdict', (t) => {
  const { runner, plan } = fixture(t)
  plan.steps = [
    task('Implement', []),
    task('Review', [0], { retries: 1, returnTo: 0 }),
    task('Second review', [1], { retries: 1, returnTo: 1 }),
    task('Release', [2]),
  ]
  assert.throws(() => runner.start(plan), /review.*step 2/i)
})

test('OpenCode V2 reads only the final text of the watched execution', async (t) => {
  const { DatabaseSync } = await import('node:sqlite')
  const { openCodeReply } = await loadSource('src/main/workflow-opencode.ts')
  const file = join(fixture(t).root, 'v2.db')
  const db = new DatabaseSync(file)
  t.after(() => db.close())
  db.exec(
    'CREATE TABLE session_message(session_id TEXT,type TEXT,seq INTEGER,time_updated INTEGER,data TEXT)',
  )
  const add = (seq, type, data) =>
    db
      .prepare("INSERT INTO session_message VALUES('ses_a',?,?,100,?)")
      .run(type, seq, JSON.stringify(data))
  add(1, 'assistant', {
    finish: 'stop',
    time: { completed: 98 },
    content: [
      { type: 'reasoning', text: 'private' },
      { type: 'text', text: 'Approved' },
      { type: 'tool', text: 'hidden' },
    ],
  })
  add(2, 'idle', { outcome: 'succeeded' })
  assert.equal(openCodeReply('ses_a', 50, file), 'Approved')
  assert.equal(openCodeReply('ses_a', 99, file), '')
  assert.equal(openCodeReply('ses_b', 50, file), '')
  add(3, 'user', { text: 'next' })
  assert.equal(openCodeReply('ses_a', 50, file), '')
  add(4, 'assistant', {
    time: { completed: 100 },
    finish: 'stop',
    content: [{ type: 'text', text: 'partial' }],
  })
  add(5, 'idle', { outcome: 'failed' })
  assert.equal(openCodeReply('ses_a', 50, file), '')
})
