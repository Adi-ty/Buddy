import type { HarnessId } from './harnesses'
export interface WorkflowStep {
  observe?: boolean
  interactive?: boolean
  name?: string
  retries?: number
  target: string
  prompt: string
  save: boolean
}
export interface Workflow {
  minutes?: number
  projectId: string
  steps: WorkflowStep[]
  rounds: number
  recall: boolean
}
export interface WorkflowState {
  id: string
  started: number
  events: { at: number; index: number; message: string }[]
  sessions: Record<number, string>
  attempts: Record<number, number>
  fixing: boolean
  agent?: HarnessId
  session?: string
  recovery?: 'watch' | 'takeover' | 'interactive'
  finished?: boolean
  preview?: string
  activity?: string
  plan: Workflow
  phase:
    | 'draft'
    | 'manual'
    | 'blocked'
    | 'waiting'
    | 'running'
    | 'stopping'
    | 'stopped'
    | 'failed'
    | 'review'
    | 'complete'
  index: number
  round: number
  error?: string
  results: {
    index: number
    round: number
    agent: HarnessId
    session: string
    reply: string
    accepted?: boolean
    saved: boolean
  }[]
}
export function validSession(agent: HarnessId, id: unknown): id is string {
  return (
    typeof id === 'string' &&
    (agent === 'opencode'
      ? /^ses_[a-zA-Z0-9_-]{1,100}$/
      : /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i
    ).test(id)
  )
}

// Every reference must move backwards, including in partially edited templates.
export function sessionOwner(steps: WorkflowStep[], index: number): number | undefined {
  while (steps[index]) {
    const target = steps[index]!.target
    if (!target.startsWith('step:')) return index
    if (!/^step:\d+$/.test(target)) return
    const previous = Number(target.slice(5))
    if (previous >= index) return
    index = previous
  }
}

function interrupted(state: WorkflowState) {
  return !state.finished && ['failed', 'blocked', 'stopped'].includes(state.phase)
}

export function canLinkSession(state: WorkflowState) {
  return (
    interrupted(state) &&
    state.recovery === 'interactive' &&
    !state.session &&
    !state.sessions[state.index] &&
    !!state.agent &&
    state.plan.steps[state.index]?.target === 'new:' + state.agent
  )
}

export function canRestartReview(state: WorkflowState) {
  const step = state.plan.steps[state.index]
  return interrupted(state) && step?.target.startsWith('new:') && !!step.retries && !state.fixing
}

export function activeWorkflow(state: WorkflowState | null) {
  return !!state && ['manual', 'waiting', 'running', 'stopping'].includes(state.phase)
}

export type WorkflowOperation =
  | 'status'
  | 'stop'
  | 'clear'
  | 'save'
  | 'start'
  | 'retry'
  | 'restartReview'
  | 'accept'
  | 'watch'
  | 'takeover'
  | 'open'
  | 'copy'
export interface RunOptions {
  id?: string
  sessionId?: string
  reply?: string
  index?: number
}
