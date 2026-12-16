import type { HarnessId } from './harnesses'
export const workflowRoles = {
  planner:
    'Define the scope, constraints, acceptance checks and open questions. Do not edit files.',
  architect:
    'Trace the affected components and their boundaries. Compare approaches, identify risks and recommend a minimal design. Do not edit files.',
  investigator:
    'Reproduce the issue, distinguish observations from hypotheses and identify a falsifiable regression check. Do not edit files.',
  implementer:
    'Make the smallest complete change. For a bug, demonstrate the failure before fixing it. Run relevant checks and report the evidence.',
  reviewer:
    'Inspect the actual diff and callers independently. Give concrete failure scenarios with locations, impact and evidence. Do not edit files.',
  verifier:
    'Independently check each acceptance criterion against the current files. Run relevant checks and report commands, outcomes and gaps. Do not edit files.',
  judge:
    'Compare the inputs against the task and inspect the underlying evidence. Resolve contradictions, remove duplicates and explain the decision. Do not edit files.',
  integrator:
    'Reconcile the chosen changes with the existing code. Preserve unrelated work, check interactions and run the combined tests.',
}
export interface WorkflowStep {
  after?: number[]
  returnTo?: number
  repeat?: boolean
  role?: keyof typeof workflowRoles
  model?: string
  isolated?: boolean
  observe?: boolean
  interactive?: boolean
  name?: string
  retries?: number
  target: string
  prompt: string
  save: boolean
}
export interface Workflow {
  name?: string
  minutes?: number
  projectId: string
  steps: WorkflowStep[]
  rounds: number
  recall: boolean
}
export type StepProgress = Pick<
  WorkflowState,
  'phase' | 'session' | 'agent' | 'recovery' | 'activity' | 'preview' | 'error' | 'fixing'
> & {
  feedback?: number
}
export interface WorkflowState {
  worktrees?: Record<number, string>
  nodes?: Record<number, StepProgress>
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

// Edited templates can contain dangling references.
export function sessionOwner(steps: WorkflowStep[], index: number): number | undefined {
  const visited = new Set<number>()
  while (steps[index] && !visited.has(index)) {
    visited.add(index)
    const target = steps[index]!.target
    if (!target.startsWith('step:')) return index
    if (!/^step:\d+$/.test(target)) return
    const previous = Number(target.slice(5))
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
  return (
    interrupted(state) &&
    step?.target.startsWith('new:') &&
    !!step.retries &&
    !step.repeat &&
    !state.fixing
  )
}

export function activeWorkflow(state: Pick<WorkflowState, 'phase'> | null) {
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
  resultIndex?: number
  id?: string
  sessionId?: string
  reply?: string
  index?: number
}
