import { realpathSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { createHash, randomUUID } from 'node:crypto'
import { isHarnessId, type HarnessId } from '../shared/harnesses'
import type { SessionRecord } from '../shared/contracts'
import {
  activeWorkflow,
  canRestartReview,
  canLinkSession,
  sessionOwner,
  validSession,
  type Workflow,
  type WorkflowState,
} from '../shared/workflows'
import { reviewVerdict, workflowPrompt } from './workflow-prompt'
import { selectedNote, sensitive } from '../../integrations/memory-capture.mjs'
import type { MemoryService } from './memory/service'
import { within } from './memory/store'
import { terminalIdentity } from './workflow-terminal'
import { WorkflowError, type Turn } from './workflow-cli'

export { WorkflowError }
function active(record?: SessionRecord | null) {
  return (
    !!record &&
    (record.turnActive || record.status === 'working' || record.status === 'needs-attention')
  )
}
type ResumeMode = 'retry' | 'accept' | 'watch' | 'takeover'
type RunAction = { mode: 'start' | ResumeMode; manual?: string; sessionId?: string }
type Session = { agent: HarnessId; session?: string; cwd: string }
export interface Dependencies {
  save?: (state: WorkflowState) => void
  claim?: (id: string) => void
  open?: (turn: Turn, fresh: boolean) => Promise<void>
  onLaunch?: (
    attempt: string,
    receive: (agent: HarnessId, cwd: string | null, id: string) => void,
  ) => () => void
  watch?: (
    id: string,
    receive: (cwd: string | null, turn: string | null, text: string) => void,
  ) => () => void

  memory: Pick<MemoryService, 'call'>
  get: (id: string) => SessionRecord | null
  turn: (turn: Turn) => Promise<{ session: string; reply: string }>
}
function validate(plan: Workflow) {
  if (
    !plan ||
    (plan.minutes !== undefined &&
      (!Number.isInteger(plan.minutes) || plan.minutes < 1 || plan.minutes > 240)) ||
    typeof plan.projectId !== 'string' ||
    typeof plan.recall !== 'boolean' ||
    !Array.isArray(plan.steps) ||
    !plan.steps.length ||
    plan.steps.length > 100 ||
    !Number.isInteger(plan.rounds) ||
    plan.rounds < 1 ||
    plan.rounds > 10
  )
    throw new Error('Choose a project, 1–100 steps and 1–10 rounds.')
  for (const [index, step] of plan.steps.entries()) {
    if (
      !step ||
      (step.name !== undefined && (typeof step.name !== 'string' || step.name.length > 80)) ||
      (step.retries !== undefined &&
        (!Number.isInteger(step.retries) ||
          step.retries < 0 ||
          step.retries > 5 ||
          (!index && step.retries > 0))) ||
      typeof step.save !== 'boolean' ||
      typeof step.target !== 'string' ||
      step.target.length > 256 ||
      typeof step.prompt !== 'string' ||
      (step.observe !== undefined && typeof step.observe !== 'boolean') ||
      (step.interactive !== undefined && typeof step.interactive !== 'boolean') ||
      (step.observe && (index !== 0 || /^(new|step):/.test(step.target))) ||
      (!step.observe && !step.prompt.trim()) ||
      step.prompt.includes('\0') ||
      step.prompt.length > 8000
    )
      throw new Error('Each step needs a session and a prompt of up to 8,000 characters.')
  }
}

export class Workflows {
  state: WorkflowState | null = null
  private controller?: AbortController
  private transferWatch?: { controller: AbortController; reply: Promise<string>; cwd: string }
  private nextAction?: 'watch' | 'takeover'
  transfer(action: 'watch' | 'takeover') {
    if (this.state?.phase !== 'running' || !this.state.session)
      throw new Error('No running session to transfer.')
    this.state.recovery = action
    this.nextAction = action
    this.state.phase = 'stopping'
    this.event('Transferring to ' + action)
    if (action === 'watch') {
      const { agent, session, plan } = this.state
      const record = this.deps.get(agent + ':' + session)
      if (agent && record?.cwd) {
        const controller = new AbortController()
        const reply = this.observe(
          { agent, session, cwd: record.cwd },
          controller.signal,
          plan.minutes ?? 30,
          undefined,
          record,
        )
        // The external reply may arrive while the old process is exiting.
        void reply.catch(() => {})
        this.transferWatch = { controller, reply, cwd: record.cwd }
      }
    }
    this.controller?.abort()
  }
  constructor(private deps: Dependencies) {}
  private event(message: string) {
    const state = this.state!
    state.events.push({ at: Date.now(), index: state.index, message })
    this.deps.save?.(state)
  }
  start(plan: Workflow, draft = false) {
    if (activeWorkflow(this.state)) throw new Error('A workflow is already running.')
    validate(plan)
    this.state = {
      id: randomUUID(),
      started: Date.now(),
      plan,
      index: 0,
      round: 1,
      phase: 'waiting',
      results: [],
      events: [],
      sessions: {},
      attempts: {},
      fixing: false,
    }
    if (draft) {
      this.state.phase = 'draft'
      this.event('Template saved')
      return this.state
    }
    return this.run()
  }
  restartReview() {
    const state = this.state
    if (!state || !canRestartReview(state)) throw new Error('No interrupted review to restart.')
    if (state.session && active(this.deps.get(state.agent + ':' + state.session)))
      throw new Error('The previous reviewer is still active.')
    // Only reset aliases of this reviewer. Session IDs can overlap across agents.
    state.plan.steps.forEach((_, index) => {
      if (sessionOwner(state.plan.steps, index) === state.index) delete state.sessions[index]
    })
    state.session = undefined
    state.recovery = undefined
    state.plan.steps[state.index]!.interactive = true
    return this.run({ mode: 'retry' })
  }
  resume(mode: ResumeMode, reply?: string, sessionId?: string) {
    const state = this.state
    if (!state || activeWorkflow(state) || state.phase === 'complete' || state.phase === 'draft')
      throw new Error('This run cannot be resumed.')
    if (
      sessionId !== undefined &&
      (!canLinkSession(state) ||
        (mode !== 'watch' && mode !== 'accept') ||
        !validSession(state.agent!, sessionId))
    )
      throw new Error('Provide the session ID from the interrupted Terminal step.')
    if (
      mode === 'accept' &&
      (!(state.session || sessionId) ||
        typeof reply !== 'string' ||
        !reply.trim() ||
        reply.length > 24000 ||
        sensitive(reply) ||
        reply.includes('\0'))
    )
      throw new Error('Provide a safe handoff of up to 24,000 characters.')
    if ((mode === 'watch' || mode === 'takeover') && !state.session && !sessionId)
      throw new Error('No session to resume.')
    if (mode === 'retry' && state.recovery && state.session)
      throw new Error(
        'Check the existing session. Watch its reply, resume in Terminal or provide a handoff.',
      )
    // Older persisted reviews predate explicit acceptance flags.
    if (state.phase === 'review' && state.results.length) state.results.at(-1)!.accepted = false
    return this.run({ mode, manual: reply, sessionId })
  }
  private run(action: RunAction = { mode: 'start' }) {
    const { mode } = action
    const state = this.state!
    const controller = (this.controller = new AbortController())
    if (!action.sessionId && (mode === 'watch' || mode === 'takeover')) state.recovery = mode
    state.phase = 'waiting'
    state.error = undefined
    state.preview = undefined
    this.event(mode)
    void this.execute(state, controller.signal, action)
      .then(
        () => {
          if (state.phase !== 'review') state.phase = state.finished ? 'complete' : 'stopped'
        },
        (error) => {
          const message =
            error instanceof Error && !sensitive(error.message) ? error.message : 'Workflow failed.'
          state.phase = controller.signal.aborted
            ? 'stopped'
            : error instanceof WorkflowError && ['denied', 'manual'].includes(error.kind)
              ? 'blocked'
              : 'failed'
          if (state.phase !== 'stopped') state.error = message
        },
      )
      .finally(() => {
        const next = this.nextAction
        this.nextAction = undefined
        if (next && state.phase === 'stopped') {
          // Retain the session lock across the transfer.
          this.resume(next)
          return
        }
        this.cancelTransferWatch()
        this.event(state.error ?? state.phase)
      })
      .catch(() => {
        state.phase = 'failed'
        state.error = 'Could not save the run. Check local storage.'
      })
    return state
  }
  private async observe(
    target: Session,
    signal: AbortSignal,
    minutes: number,
    launch?: () => Promise<void>,
    intended?: SessionRecord | null,
    pending?: { attempt: string; register: (id: string) => void },
  ) {
    const key = target.agent + ':' + target.session
    if (!this.deps.watch)
      throw new WorkflowError('manual', 'Tracking unavailable. Provide a manual handoff.')
    signal.throwIfAborted()
    const current = target.session ? this.deps.get(key) : null
    const expected = intended?.turnId
    const started = intended?.turnStartedAt
    const generation = intended?.turnStartEventId
    const changed = (record: SessionRecord | null) =>
      intended &&
      (!record ||
        (generation && generation !== record.turnStartEventId) ||
        (started !== undefined && record.turnStartedAt !== started) ||
        (expected && expected !== record.turnId))
    const missed = () =>
      new WorkflowError(
        'manual',
        'Turn ended or changed. Provide a manual handoff or watch the next reply.',
      )
    if (intended && (!active(current) || changed(current) || (!expected && started === undefined)))
      throw missed()
    let dispose = () => {}
    let timer: ReturnType<typeof setTimeout> | undefined
    let abort = () => {}
    try {
      const result = new Promise<string>((resolve, reject) => {
        abort = () => reject(new Error('Stopped'))
        signal.addEventListener('abort', abort, { once: true })
        timer = setTimeout(
          () => reject(new WorkflowError('timeout', 'Timed out waiting for a manual handoff.')),
          minutes * 60000,
        )
        const subscribe = (key: string) =>
          this.deps.watch!(key, (cwd, turn, text) => {
            if (cwd !== target.cwd) return
            if (changed(this.deps.get(key))) return reject(missed())
            if (expected && turn && turn !== expected) return
            if (expected && !turn) return reject(missed())
            if (!text.trim())
              reject(
                new WorkflowError('manual', 'No final reply received. Provide a manual handoff.'),
              )
            else resolve(text.trim())
          })
        if (pending) {
          if (!this.deps.onLaunch)
            throw new WorkflowError('manual', 'Session tracking unavailable.')
          dispose = this.deps.onLaunch(pending.attempt, (agent, cwd, id) => {
            if (agent !== target.agent || cwd !== target.cwd || !validSession(agent, id)) return
            dispose()
            try {
              pending.register(id)
              dispose = subscribe(agent + ':' + id)
            } catch (error) {
              reject(error)
            }
          })
        } else dispose = subscribe(key)
        if (launch) void launch().catch(reject)
      })
      return await result
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      dispose()
    }
  }
  private cancelTransferWatch() {
    this.transferWatch?.controller.abort()
    this.transferWatch = undefined
  }
  stop() {
    this.cancelTransferWatch()
    this.nextAction = undefined
    if (this.state && activeWorkflow(this.state)) {
      this.state.phase = 'stopping'
      this.controller?.abort()
      this.event('Stopping workflow')
    }
  }
  async openResult(index: number, locked: (key: string) => boolean) {
    const state = this.state
    const result = state?.results.find((r) => r.index === index)
    if (!state || !result || !this.deps.open) throw new Error('No session to open.')
    const projects = await this.deps.memory.call('projects')
    const project = projects.find((p) => p.id === state.plan.projectId)
    if (!project || realpathSync(project.root) !== project.root)
      throw new Error('Project unavailable.')
    const key = result.agent + ':' + result.session
    const record = this.deps.get(key)
    const cwd = record?.cwd ? realpathSync(record.cwd) : project.root
    if (
      !within(project.root, cwd) ||
      record?.parentId ||
      record?.turnActive ||
      record?.status === 'working' ||
      record?.status === 'needs-attention' ||
      locked(key)
    )
      throw new Error('Session busy or outside the project.')
    await this.deps.open(
      {
        cwd,
        agent: result.agent,
        session: result.session,
        prompt: '',
        signal: new AbortController().signal,
      },
      false,
    )
    return state
  }
  clear() {
    if (!activeWorkflow(this.state)) this.state = null
  }
  private targets(plan: Workflow, root: string, roots: string[]) {
    const targets: Session[] = []
    for (const [index, { target }] of plan.steps.entries()) {
      const owner = sessionOwner(plan.steps, index)
      if (owner === undefined) throw new Error('Choose an earlier step to resume.')
      if (owner !== index) {
        targets.push(targets[owner]!)
      } else if (target.startsWith('new:')) {
        const agent = target.slice(4)
        if (!isHarnessId(agent)) throw new Error('Choose a supported agent.')
        targets.push({ agent, cwd: root })
      } else {
        const record = this.deps.get(target)
        if (
          !record?.cwd ||
          record.parentId ||
          !validSession(record.harness, record.providerSessionId)
        )
          throw new Error('Choose a tracked main session with a valid ID.')
        const cwd = realpathSync(record.cwd)
        if (
          !within(root, cwd) ||
          roots.some((r) => r !== root && within(root, r) && within(r, cwd))
        )
          throw new Error('All sessions must belong to this project.')
        targets.push({ agent: record.harness, session: record.providerSessionId, cwd })
      }
    }
    return targets
  }
  private async wait(target: Session, signal: AbortSignal, minutes: number, takeover = false) {
    if (!target.session) return
    const id = target.agent + ':' + target.session
    const start = Date.now()
    let waiting = false
    for (;;) {
      const record = this.deps.get(id)
      if (!record && !waiting) return
      if (
        !record?.cwd ||
        realpathSync(record.cwd) !== target.cwd ||
        record.parentId ||
        (!takeover &&
          !record.turnActive &&
          ['unknown', 'error', 'interrupted'].includes(record.status))
      )
        throw new Error('Session unavailable or interrupted. Check it before continuing.')
      if (
        !record.turnActive &&
        !['working', 'needs-attention'].includes(record.status) &&
        (takeover || ['idle', 'completed'].includes(record.status))
      )
        return
      if (Date.now() - start > minutes * 60_000)
        throw new Error('Timed out waiting for the session.')
      waiting = true
      await sleep(500, undefined, { signal })
    }
  }
  private async execute(
    state: WorkflowState,
    signal: AbortSignal,
    { mode, manual, sessionId }: RunAction,
  ) {
    const { plan } = state
    const { memory } = this.deps
    const first = plan.steps[state.index]!
    const currentOnly =
      first.observe && !state.fixing && state.round === 1 && (mode === 'start' || mode === 'retry')
    const initial = currentOnly
      ? this.deps.get(first.target)
      : mode === 'watch'
        ? this.deps.get(state.agent + ':' + (sessionId ?? state.session))
        : null
    const intended = active(initial) && initial ? { ...initial } : null
    const projects = await memory.call('projects')
    const project = projects.find((p) => p.id === plan.projectId)
    if (!project || realpathSync(project.root) !== project.root)
      throw new Error('Choose an available local project.')
    const targets = this.targets(
      plan,
      project.root,
      projects.map((p) => p.root),
    )
    for (const [i, t] of targets.entries()) {
      t.session =
        state.sessions[i] ??
        (i === state.index && state.recovery ? state.session : undefined) ??
        t.session
      if (t.session) this.deps.claim?.(t.agent + ':' + t.session)
    }
    const minutes = plan.minutes ?? 30
    let handoff = ''
    for (const result of state.results) if (result.accepted !== false) handoff = result.reply
    if (sensitive(handoff))
      throw new Error(
        'Previous handoff contains a possible secret. Start a new run with a safe summary.',
      )
    while (!state.finished) {
      const { index, round, fixing, attempts } = state
      const step = plan.steps[index]!
      if (state.results.length >= 1000) throw new Error('Workflow reached the 1,000 turn limit.')
      signal.throwIfAborted()
      const target = targets[index]!
      const register = (id: string) => {
        if (target.session && id !== target.session) throw new Error('Unexpected session ID.')
        if (state.sessions[index] === id) return
        this.deps.claim?.(target.agent + ':' + id)
        target.session = state.session = id
        targets.forEach((t, i) => {
          if (t === target) state.sessions[i] = id
        })
        this.event('Linked ' + target.agent + ' ' + id)
      }
      Object.assign(state, {
        round,
        index,
        fixing,
        phase: 'waiting',
        agent: target.agent,
        session: target.session,
        activity: undefined,
      })
      if (sessionId) {
        const key = target.agent + ':' + sessionId
        const record = this.deps.get(key)
        // Missing hooks may leave no record at all. Reject any known scope conflict.
        if (record && (record.parentId || !record.cwd || realpathSync(record.cwd) !== target.cwd))
          throw new Error('Choose a main session in this project.')
        if (mode === 'accept' && active(record)) throw new Error('Session is still active.')
        if (targets.some((t) => t.agent === target.agent && t.session === sessionId))
          throw new Error('This session is already linked to another step.')
        register(sessionId)
      } else if (target.session && (!state.recovery || state.sessions[index] || mode === 'accept'))
        register(target.session)
      this.event('Waiting for ' + target.agent)
      const observe =
        mode === 'watch' ||
        (step.observe && !fixing && round === 1 && (mode === 'start' || mode === 'retry'))
      const takeover = mode === 'takeover'
      if (takeover && !state.sessions[index] && !this.deps.get(target.agent + ':' + target.session))
        throw new WorkflowError(
          'manual',
          'Session launch unconfirmed. Watch a reply or provide a handoff.',
        )
      const interactive = step.interactive && !observe && mode !== 'accept'
      if (!observe && mode !== 'accept') await this.wait(target, signal, minutes, takeover)
      let notes: string[] = []
      const recall = plan.recall && !observe && !takeover && mode !== 'accept'
      if (recall) {
        try {
          const results = await memory.call('search', {
            projectId: project.id,
            query: step.prompt.slice(0, 500),
            forAgent: true,
            confirmedOnly: true,
          })
          notes = results.items
            .filter((item) => item.confirmed && !sensitive(item.body))
            .slice(0, 3)
            .map((item) => item.body.slice(0, 800))
        } catch {
          this.event('Memory search unavailable. Continuing with the session handoff.')
        }
      }
      signal.throwIfAborted()
      const current = await memory.call('projects')
      if (
        !current.some((p) => p.id === project.id) ||
        realpathSync(target.cwd) !== target.cwd ||
        current.some(
          (p) => p.id !== project.id && within(project.root, p.root) && within(p.root, target.cwd),
        )
      )
        throw new Error('Project scope changed. Start a new run.')
      const prompt = workflowPrompt({
        step,
        fixing,
        projectId: recall ? project.id : undefined,
        handoff,
        notes,
      })
      signal.throwIfAborted()
      // The project lookup and note search can outlive an idle period.
      if (!observe && target.session) {
        const latest = this.deps.get(target.agent + ':' + target.session)
        if (latest && (!latest.cwd || realpathSync(latest.cwd) !== target.cwd || latest.parentId))
          throw new Error('Session scope changed. Check the session before continuing.')
        if (
          latest &&
          (latest.turnActive || latest.status === 'working' || latest.status === 'needs-attention')
        )
          throw new Error('Session became active. Wait for its turn or watch the next reply.')
      }
      const fresh = !target.session
      const identity = interactive && fresh ? terminalIdentity(target.agent) : undefined
      if (identity?.session) {
        // Reserve a watch key. Only a successfully launched session can be resumed.
        target.session = state.session = identity.session
        this.deps.claim?.(target.agent + ':' + target.session)
      }
      const turn: Turn = {
        ...target,
        attempt: identity?.attempt,
        name:
          fresh && target.agent === 'claude-code'
            ? 'Buddy ' +
              state.id.slice(0, 8) +
              ' step ' +
              (index + 1) +
              (step.retries ? ' review' : '')
            : undefined,
        prompt,
        signal,
        minutes,
        onSession: register,
        onActivity: (text) => {
          state.activity = text
        },
      }
      let reply: string
      if (mode === 'accept') {
        reply = manual!.trim()
      } else if (observe || interactive || takeover) {
        state.recovery = observe ? 'watch' : takeover ? 'takeover' : 'interactive'
        state.phase = 'manual'
        this.event(
          observe
            ? 'Watching session completion'
            : target.session
              ? 'Continue in Terminal · ' + target.session
              : 'Waiting for the new Terminal session to connect',
        )
        let launched = false
        try {
          if (!observe && !this.deps.open) throw new Error('Terminal unavailable.')
          if (observe && mode !== 'watch' && !intended)
            throw new WorkflowError(
              'manual',
              'Turn already ended. Provide a manual handoff or watch the next reply.',
            )
          if (observe && this.transferWatch) {
            if (target.cwd !== this.transferWatch.cwd) throw new Error('Session directory changed.')
            reply = await this.transferWatch.reply
            this.cancelTransferWatch()
          } else
            reply = await this.observe(
              target,
              signal,
              minutes,
              observe
                ? undefined
                : async () => {
                    await this.deps.open!({ ...turn, prompt: takeover ? '' : prompt }, fresh)
                    launched = true
                  },
              observe ? intended : null,
              turn.attempt ? { attempt: turn.attempt, register } : undefined,
            )
          register(target.session!)
        } catch (error) {
          if (fresh && !state.sessions[index] && !signal.aborted && !launched) {
            state.session = undefined
            state.recovery = undefined
          }
          throw error
        }
      } else {
        state.phase = 'running'
        this.event('Started background turn' + (turn.name ? ' · ' + turn.name : ''))
        const result = await this.deps.turn(turn)
        register(result.session)
        reply = result.reply
      }
      signal.throwIfAborted()
      mode = 'start'
      sessionId = undefined
      const session = target.session!
      if (sensitive(reply)) {
        if (!/PRIVATE KEY/i.test(reply) && reply.split(/\r?\n/).some((line) => sensitive(line)))
          state.preview = reply
            .split(/\r?\n/)
            .map((line) => (sensitive(line) ? '[redacted]' : line))
            .join('\n')
        if (state.preview && sensitive(state.preview)) state.preview = undefined
        throw new Error(
          'Possible secret in the result. Handoff stopped. Review or replace the redacted text.',
        )
      }
      if (
        /^BUDDY_BLOCKED\b|^I (?:couldn.t|cannot|can.t|was unable to) (?:make|write|implement|complete|access|run|edit)/i.test(
          reply,
        )
      ) {
        throw new WorkflowError(
          'manual',
          'Task blocked. Continue in Terminal or provide a completed handoff.',
        )
      }
      const note = step.save ? selectedNote(reply) : null
      const result = {
        index,
        round,
        agent: target.agent,
        session,
        reply,
        saved: false,
        accepted: true,
      }
      state.results.push(result)
      state.recovery = undefined
      state.phase = 'waiting'
      state.events.push({ at: Date.now(), index, message: 'Completed turn in ' + session })
      state.fixing = false
      let next = index + 1
      if (!fixing && step.retries) {
        const verdict = reviewVerdict(reply)
        if (verdict === 'BUDDY_REVIEW: FINDINGS' && (attempts[index] ?? 0) < step.retries) {
          attempts[index] = (attempts[index] ?? 0) + 1
          state.fixing = true
          next = index - 1
        } else if (verdict !== 'BUDDY_REVIEW: APPROVED') {
          result.accepted = false
          state.phase = 'review'
          state.error =
            verdict === 'BUDDY_REVIEW: FINDINGS'
              ? 'Retry limit reached. Review the findings before starting another run.'
              : 'No clear review verdict. Inspect the result before continuing.'
          return
        }
      }
      handoff = reply
      if (next === plan.steps.length && round < plan.rounds) {
        next = 0
        state.round++
        state.attempts = {}
      }
      if (next === plan.steps.length) state.finished = true
      else {
        state.index = next
        state.session = targets[next]!.session
        state.agent = targets[next]!.agent
        state.activity = undefined
      }
      // Persist the next action with the accepted result before optional I/O.
      this.deps.save?.(state)
      if (note) {
        const eventId = createHash('sha256')
          .update(JSON.stringify([session, note]))
          .digest('hex')
        try {
          result.saved = !!(await memory.call('workflowNote', {
            projectId: project.id,
            sessionId: session,
            harness: target.agent,
            title: note.slice(0, 100),
            body: note,
            eventId,
            selected: true,
          }))
        } catch {
          this.event('Suggestion could not be saved.')
        }
      }
      this.deps.save?.(state)
    }
  }
}
