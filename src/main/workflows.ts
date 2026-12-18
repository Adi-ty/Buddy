import { randomUUID } from 'node:crypto'
import {
  activeWorkflow,
  workflowIssue,
  sessionOwner,
  type StepProgress,
  type Workflow,
  type WorkflowState,
} from '../shared/workflows'
import { graphFor } from '../shared/workflow-graph'
import { reviewVerdict } from './workflow-prompt'
import {
  openWorkflowResult,
  WorkflowTurn,
  type Dependencies,
  type ResumeMode,
} from './workflow-turn'

export { WorkflowError, type Dependencies } from './workflow-turn'

function progress(state: WorkflowState): StepProgress {
  const { phase, session, agent, activity, recovery, preview, error, fixing } = state
  return { phase, session, agent, activity, recovery, preview, error, fixing }
}

export function interruptRun(state: WorkflowState) {
  const interrupt = (node: StepProgress) => {
    if (!activeWorkflow(node)) return
    if (node.phase === 'manual' || (node.phase === 'stopping' && node.session))
      node.recovery ??= 'watch'
    node.phase = 'stopped'
    node.error = 'Buddy closed during this step. Check the session before continuing.'
  }
  for (const node of Object.values(state.nodes ?? {})) interrupt(node)
  interrupt(state)
  if (state.nodes && state.plan.steps.every((_, i) => state.nodes![i]?.phase === 'complete')) {
    if (state.round === state.plan.rounds) state.finished = true
    else {
      state.round++
      state.nodes = {}
      state.attempts = {}
      state.index = graphFor(state.plan.steps).order[0]!
      state.session = undefined
      state.recovery = undefined
    }
  }
  if (state.finished) {
    state.phase = 'complete'
    state.error = undefined
  }
}

export class Workflows {
  state: WorkflowState | null = null
  private graph!: ReturnType<typeof graphFor>
  private workers = new Map<number, WorkflowTurn>()
  private stopping = false

  constructor(private deps: Dependencies) {}

  restore(state: WorkflowState) {
    state.worktrees ??= {}
    this.state = state
    this.graph = graphFor(state.plan.steps)
    if (!state.nodes && !state.finished && state.phase !== 'draft') {
      // A legacy checkpoint has a single cursor and an accepted prefix.
      state.nodes = {}
      for (let j = 0; j < state.index; j++) state.nodes[j] = { phase: 'complete', fixing: false }
      state.nodes[state.index] = {
        ...progress(state),
        feedback: state.fixing ? state.results.length - 1 : undefined,
      }
    }
  }

  start(plan: Workflow, draft = false, draftId?: string) {
    if (activeWorkflow(this.state)) throw Error('A workflow is already running.')
    const issue = workflowIssue(plan, draft)
    if (issue) throw Error(issue.message)
    plan = structuredClone(plan)
    for (const step of plan.steps)
      if (step.model !== undefined) step.model = step.model.trim() || undefined
    this.graph = graphFor(plan.steps)
    if (
      !draft &&
      this.graph.issue &&
      plan.steps.some((step) => step.after !== undefined || step.retries)
    )
      throw Error(this.graph.issue)
    this.stopping = false
    const state: WorkflowState = (this.state = {
      id: draftId ?? randomUUID(),
      started: Date.now(),
      plan,
      index: 0,
      round: 1,
      phase: draft ? 'draft' : 'waiting',
      results: [],
      events: [],
      sessions: {},
      attempts: {},
      nodes: {},
      worktrees: {},
      fixing: false,
    })
    if (draft) {
      state.events.push({ at: Date.now(), index: 0, message: 'Template saved' })
      this.deps.save?.(state)
    } else this.schedule()
    return state
  }

  private ready() {
    const nodes = this.state!.nodes!
    return this.graph.order.filter(
      (i) =>
        !this.workers.has(i) &&
        (!nodes[i] || nodes[i]!.phase === 'waiting') &&
        [...this.graph.waits[i]!].every((j) => nodes[j]?.phase === 'complete'),
    )
  }

  private schedule() {
    const state = this.state!
    if (
      !this.workers.size &&
      this.graph.order.every((i) => state.nodes![i]?.phase === 'complete')
    ) {
      if (state.round === state.plan.rounds) state.finished = true
      else {
        state.round++
        state.nodes = {}
        state.attempts = {}
      }
    }
    if (!this.stopping && !state.finished) {
      const ready = this.ready().sort(
        (a, b) => Number(!!state.plan.steps[b]!.observe) - Number(!!state.plan.steps[a]!.observe),
      )
      for (const i of ready) {
        if (this.workers.size >= 8) break
        this.launch(i)
      }
    }
    this.publish()
  }

  private publish() {
    const state = this.state!
    const nodes = state.nodes!
    const active = [...this.workers.keys()].filter((i) => !this.workers.get(i)!.state.finished)
    const paused = this.graph.order.find(
      (i) => nodes[i] && !activeWorkflow(nodes[i]!) && nodes[i]!.phase !== 'complete',
    )
    const next = this.ready()[0]
    const index = active[0] ?? paused ?? next ?? state.results.at(-1)?.index ?? 0
    const node = nodes[index]
    Object.assign(
      state,
      progress({
        ...state,
        phase: 'waiting',
        session: undefined,
        agent: undefined,
        activity: undefined,
        recovery: undefined,
        error: undefined,
        preview: undefined,
        fixing: false,
        ...node,
      }),
      { index },
    )
    if (state.finished) state.phase = 'complete'
    else if (this.stopping) state.phase = this.workers.size ? 'stopping' : 'stopped'
    else if (this.workers.size && !activeWorkflow(state)) state.phase = 'waiting'
    else if (!this.workers.size && paused === undefined) state.phase = 'stopped'
    this.deps.save?.(state)
  }

  private handoff(index: number) {
    const state = this.state!
    const feedback = state.nodes![index]?.feedback
    if (feedback !== undefined) return state.results[feedback]!.reply
    let refs = this.graph.parents[index]!
    if (!refs.length && state.round > 1) {
      // Carry only this root's downstream terminal results across rounds.
      refs = this.graph.order.filter(
        (j) =>
          (j === index || this.graph.ancestors[j]!.has(index)) &&
          !this.graph.parents.some((inputs) => inputs.includes(j)),
      )
    }
    const replies = refs.map((j) => {
      const result = [...state.results].reverse().find((r) => r.index === j && r.accepted !== false)
      const path = state.worktrees?.[sessionOwner(state.plan.steps, j)!]
      return {
        step: j + 1,
        name: state.plan.steps[j]!.name,
        reply: (path ? 'Worktree: ' + path + '\n' : '') + (result?.reply ?? ''),
      }
    })
    if (replies.length < 2) return replies[0]?.reply ?? ''
    // Keep large joins within Terminal's argument budget, labelling every excerpt.
    const limit = Math.floor(24000 / replies.length)
    return replies
      .map(({ step, name, reply }) => {
        const excerpt = reply.length > limit ? reply.slice(0, limit) + '… [truncated]' : reply
        return 'Step ' + step + (name ? ' · ' + name : '') + '\n' + excerpt
      })
      .join('\n\n')
  }

  private checkpoint(turn: WorkflowState) {
    const state = this.state!
    const { index } = turn
    const nodes = state.nodes!
    if (!turn.finished) {
      nodes[index] = { ...progress(turn), feedback: nodes[index]?.feedback }
    } else if (nodes[index]?.phase !== 'complete') {
      nodes[index] = { phase: 'complete', fixing: false, agent: turn.agent, session: turn.session }
      const loop = this.graph.loops.get(index)
      if (loop && !turn.fixing) {
        const step = state.plan.steps[index]!
        const attempts = state.attempts[index] ?? 0
        const result = state.results.length - 1
        if (
          attempts < step.retries! &&
          (step.repeat || reviewVerdict(state.results[result]!.reply) === 'BUDDY_REVIEW: FINDINGS')
        ) {
          state.attempts[index] = attempts + 1
          for (const j of loop.path) delete nodes[j]
          nodes[loop.target] = { phase: 'waiting', fixing: !step.repeat, feedback: result }
          state.events.push({
            at: Date.now(),
            index,
            message:
              'Returning to step ' +
              (loop.target + 1) +
              ' · ' +
              (attempts + 1) +
              ' of ' +
              step.retries,
          })
        }
      }
    }
    this.publish()
  }

  status() {
    const state = this.state
    if (state?.nodes)
      for (const [i, worker] of this.workers) {
        const node = state.nodes[i]
        if (node && !worker.state.finished) {
          node.activity = worker.state.activity
          if (i === state.index) state.activity = node.activity
        }
      }
    return state
  }

  private launch(
    index: number,
    mode?: ResumeMode | 'restartReview',
    reply?: string,
    sessionId?: string,
  ) {
    const state = this.state!
    const node = state.nodes![index]
    const turn: WorkflowState = {
      ...state,
      ...node,
      index,
      nodes: undefined,
      finished: false,
      phase: node?.phase ?? 'waiting',
      session: node?.session,
      agent: node?.agent,
      recovery: node?.recovery,
      fixing: node?.fixing ?? false,
      activity: undefined,
      error: undefined,
      preview: node?.preview,
    }
    const worker = new WorkflowTurn(
      this.deps,
      turn,
      this.handoff(index),
      (current) => this.checkpoint(current),
      () => {
        this.workers.delete(index)
        this.schedule()
      },
    )
    this.workers.set(index, worker)
    try {
      if (!mode) worker.start()
      else if (mode === 'restartReview') worker.restartReview()
      else worker.resume(mode, reply, sessionId)
    } catch (error) {
      this.workers.delete(index)
      throw error
    }
  }

  resume(
    mode: ResumeMode | 'restartReview',
    reply?: string,
    sessionId?: string,
    index = this.state?.index,
  ) {
    const state = this.state
    if (
      !state ||
      index === undefined ||
      !Number.isInteger(index) ||
      !state.plan.steps[index] ||
      state.finished ||
      state.phase === 'draft' ||
      state.phase === 'stopping' ||
      this.workers.has(index)
    )
      throw Error(
        mode === 'restartReview'
          ? 'No interrupted review to restart.'
          : 'This run cannot be resumed.',
      )
    const node = state.nodes![index]
    if (!node || node.phase === 'waiting') {
      if (mode !== 'retry' || !this.ready().includes(index)) throw Error('Step is not ready.')
      this.stopping = false
      this.schedule()
    } else {
      if (node.phase === 'complete') throw Error('Step already completed.')
      this.stopping = false
      this.launch(index, mode, reply, sessionId)
      this.schedule()
    }
    return state
  }
  restartReview() {
    return this.resume('restartReview')
  }
  transfer(action: 'watch' | 'takeover', index = this.state?.index) {
    const worker = index === undefined ? undefined : this.workers.get(index)
    if (!worker) throw Error('No running session to transfer.')
    worker.transfer(action)
  }
  externalPrompt(key: string) {
    for (const [index, { state }] of this.workers) {
      if (state.phase === 'running' && state.agent + ':' + state.session === key) {
        state.events.push({
          at: Date.now(),
          index,
          message: 'External prompt detected. Switching to the terminal reply.',
        })
        this.transfer('watch', index)
      }
    }
  }
  stop() {
    if (!activeWorkflow(this.state)) return
    this.stopping = true
    for (const worker of this.workers.values()) worker.stop()
    this.publish()
  }
  clear() {
    if (!activeWorkflow(this.state)) this.state = null
  }
  openResult(result: WorkflowState['results'][number], locked: (key: string) => boolean) {
    return openWorkflowResult(this.deps, this.state!, result, locked)
  }
}
