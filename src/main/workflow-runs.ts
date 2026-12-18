import { DatabaseSync } from 'node:sqlite'
import { chmodSync } from 'node:fs'
import { interruptRun, Workflows, type Dependencies } from './workflows'
import {
  activeWorkflow,
  type WorkflowState,
  type Workflow,
  type WorkflowOperation,
  type RunOptions,
} from '../shared/workflows'
import { sensitive } from '../../integrations/memory-capture.mjs'

export class WorkflowRuns {
  private db: DatabaseSync
  private runners = new Map<string, Workflows>()
  private locks = new Map<string, string>()
  constructor(
    path: string,
    private deps: Dependencies,
  ) {
    this.db = new DatabaseSync(path)
    chmodSync(path, 0o600)
    this.db.exec(
      'PRAGMA secure_delete=ON; CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, data TEXT NOT NULL)',
    )
    for (const row of this.db.prepare('SELECT data FROM runs ORDER BY rowid').all()) {
      const state = JSON.parse(String(row.data)) as WorkflowState
      if (activeWorkflow(state)) {
        interruptRun(state)
        this.save(state)
      }
      this.create(state)
    }
  }
  list() {
    return [...this.runners.values()].reverse().map((r) => {
      const { id, phase, index, started } = r.state!
      return { id, phase, index, started, name: r.state!.plan.name }
    })
  }
  private save(state: WorkflowState) {
    if (!activeWorkflow(state))
      for (const [key, id] of this.locks) if (id === state.id) this.locks.delete(key)
    this.db
      .prepare('INSERT INTO runs VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
      .run(state.id, JSON.stringify(state))
  }
  private create(state?: WorkflowState) {
    const runner: Workflows = new Workflows({
      ...this.deps,
      save: (s) => this.save(s),
      claim: (key) => {
        const id = runner.state!.id
        const owner = this.locks.get(key)
        if (owner && owner !== id)
          throw new Error('Another workflow owns this session. Retry after it finishes.')
        this.locks.set(key, id)
      },
    })
    if (state) {
      runner.restore(state)
      this.runners.set(state.id, runner)
    }
    return runner
  }
  externalPrompt(key: string) {
    this.runners.get(this.locks.get(key) ?? '')?.externalPrompt(key)
  }
  stop() {
    for (const r of this.runners.values()) r.stop()
  }
  command(op: WorkflowOperation, plan?: Workflow, options: RunOptions = {}) {
    if (op === 'start' || op === 'save') {
      const draft = op === 'save'
      const draftId = draft ? options.id : undefined
      if (draftId !== undefined) {
        if (this.runners.get(draftId)?.state?.phase !== 'draft')
          throw Error('Choose an existing template to update.')
      } else if (this.list().filter((row) => (row.phase === 'draft') === draft).length >= 50) {
        throw Error(
          draft
            ? 'Delete an old template first (50 saved templates).'
            : 'Clear an old run first (50 saved runs).',
        )
      }
      if (!plan || sensitive(JSON.stringify(plan)))
        throw new Error('Remove possible secrets from the workflow before saving.')
      const runner = this.create()
      const state = runner.start(plan, draft, draftId)
      this.runners.set(state.id, runner)
      return state
    }
    const runner = options.id ? this.runners.get(options.id) : [...this.runners.values()].at(-1)
    if (!runner) return null
    if (op === 'clear') {
      if (activeWorkflow(runner.state)) throw new Error('Stop this workflow first.')
      this.db.prepare('DELETE FROM runs WHERE id=?').run(runner.state!.id)
      this.runners.delete(runner.state!.id)
      return null
    }
    if (op === 'open' || op === 'copy') {
      const state = runner.state!
      const { resultIndex, index = state.index } = options
      const result = resultIndex === undefined ? undefined : state.results[resultIndex]
      if (op === 'open' || resultIndex !== undefined) {
        if (!Number.isInteger(resultIndex) || !result) throw Error('Unknown workflow result.')
        if (op === 'open') return runner.openResult(result, (key) => this.locks.has(key))
      }
      const session =
        result?.session ??
        state.nodes?.[index]?.session ??
        state.sessions[index] ??
        (index === state.index ? state.session : undefined)
      if (!session || !this.deps.copy) throw Error('No session to copy.')
      this.deps.copy(session)
      return state
    }
    if (op === 'restartReview') return runner.resume(op, undefined, undefined, options.index)
    if (
      op === 'takeover' &&
      (options.index === undefined
        ? runner.state?.phase
        : runner.state?.nodes?.[options.index]?.phase) === 'running'
    )
      runner.transfer('takeover', options.index)
    else if (op === 'stop') runner.stop()
    else if (op === 'retry' || op === 'accept' || op === 'watch' || op === 'takeover')
      runner.resume(op, options.reply, options.sessionId, options.index)
    else if (op !== 'status') throw new Error('Invalid workflow operation.')
    return runner.status()
  }
}
