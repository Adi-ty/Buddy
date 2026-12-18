import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { loadSource } from './load-source.mjs'

const { WorkflowRuns } = await loadSource('src/main/workflow-runs.ts')
const { workflowIssue } = await loadSource('src/shared/workflows.ts')

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'buddy-drafts-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const open = () =>
    new WorkflowRuns(join(dir, 'runs.sqlite'), {
      memory: { call: async () => [] },
      get: () => null,
      turn: () => assert.fail('No launch with a missing project'),
    })
  const step = { target: 'new:claude-code', prompt: 'Check changes', save: false }
  const plan = { projectId: 'project', recall: false, rounds: 1, steps: [step] }
  return { open, step, plan, runs: open() }
}

test('incomplete templates can be saved, repaired after reload and run as independent snapshots', (t) => {
  const { open, step, plan, runs } = fixture(t)
  const incomplete = {
    ...plan,
    steps: [
      { ...step, prompt: ' ' },
      { ...step, target: 'step:0', after: [] },
    ],
  }
  const draft = runs.command('save', incomplete)
  const reopened = open()
  const options = { id: draft.id }
  assert.throws(
    () => reopened.command('start', reopened.command('status', undefined, options).plan),
    /Step 1.*prompt/,
  )
  incomplete.steps[0].prompt = 'Ready'
  assert.throws(() => reopened.command('start', incomplete), /Step 2.*connected/)
  step.model = ' opus[1m] '
  const saved = reopened.command('save', plan, options)
  assert.equal(saved.id, draft.id)
  assert.equal(saved.plan.steps[0].model, 'opus[1m]')
  const run = reopened.command('start', saved.plan, options)
  assert.notEqual(run.id, draft.id)
  step.prompt = 'Updated'
  reopened.command('save', plan, options)
  assert.equal(run.plan.steps[0].prompt, 'Check changes')
  assert.equal(open().command('status', undefined, options).plan.steps[0].prompt, 'Updated')
  assert.equal(reopened.list().length, 2)
  assert.throws(() => reopened.command('save', plan, { id: run.id }), /template/i)
  reopened.command('clear', undefined, options)
  assert.throws(() => reopened.command('save', plan, options), /template/i)
})

test('field errors identify the affected step and drafts retain structural checks', (t) => {
  const { step, plan, runs } = fixture(t)
  plan.steps.push({ ...step, model: '--unsafe' })
  assert.equal(workflowIssue(plan).index, 1)
  for (const op of ['save', 'start']) {
    assert.throws(() => runs.command(op, plan), /Step 2.*model/)
    assert.throws(() => runs.command(op, { ...plan, projectId: '' }), /project/)
    assert.throws(() => runs.command(op, { ...plan, steps: [{ ...step, after: [0] }] }), /Circular/)
  }
  assert.equal(runs.list().length, 0)
})

test('a full template library still permits updates and running a workflow', (t) => {
  const { plan, runs } = fixture(t)
  const first = runs.command('save', plan)
  for (let i = 1; i < 50; i++) runs.command('save', plan)
  assert.throws(() => runs.command('save', plan), /50.*templates/)
  runs.command('save', plan, { id: first.id })
  runs.command('start', plan)
  assert.equal(runs.list().length, 51)
})

test('resuming work requires an existing session or an explicit task for a fresh agent', async (t) => {
  const { plan, step } = fixture(t)
  const { applyTemplate } = await loadSource('src/shared/workflow-templates.ts')
  step.prompt = ''
  const resume = () => applyTemplate(plan, 'Resume previous work')
  assert.match(workflowIssue(resume()).message, /session/)
  const fresh = resume()
  fresh.steps[0].target = 'new:codex'
  assert.match(workflowIssue(fresh).message, /prompt/)
  step.target = 'codex:12345678-1234-1234-1234-123456789abc'
  assert.equal(resume().steps[0].target, step.target)
  assert.match(resume().steps[0].prompt, /Summarize/)
})
