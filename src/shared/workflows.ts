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
  | 'accept'
  | 'watch'
  | 'takeover'
  | 'open'
  | 'copy'
export interface RunOptions {
  id?: string
  reply?: string
  index?: number
}
