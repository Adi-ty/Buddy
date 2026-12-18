import type { Workflow, WorkflowStep } from './workflows'

function session(
  name: string,
  role: WorkflowStep['role'],
  prompt: string,
  after: number[],
  target = 'new:codex',
): WorkflowStep {
  return { name, role, prompt, after, target, interactive: true, save: false }
}
const review = (author: number) => ({
  ...session(
    'Review changes',
    'reviewer',
    'Review the implementation and diff for regressions and missing tests. Return actionable findings.',
    [author],
    'new:claude-code',
  ),
  retries: 2,
  returnTo: author,
})
const verify = (...after: number[]) =>
  session(
    'Verify results',
    'verifier',
    'Check the original goal and the final diff. Report what passed, what failed and anything still unverified.',
    after,
  )

export const templates = {
  'Implement and review': () => [session('Implement feature', 'implementer', '', []), review(0)],
  'Feature with verification': () => [
    session('Define acceptance checks', 'planner', '', []),
    session(
      'Design the change',
      'architect',
      'Select an approach and carry the acceptance checks forward.',
      [0],
      'new:claude-code',
    ),
    session(
      'Implement',
      'implementer',
      'Implement the agreed scope and test each acceptance check.',
      [0, 1],
    ),
    review(2),
    verify(0, 2, 3),
  ],
  'Reproduce and fix': () => [
    session('Investigate failure', 'investigator', '', []),
    session(
      'Regression test and fix',
      'implementer',
      'Confirm the reported cause, add a failing check, then fix the cause and rerun it.',
      [0],
    ),
    review(1),
    verify(0, 1, 2),
  ],
  'Parallel review': () => [
    session('Implement change', 'implementer', '', []),
    session(
      'Check correctness',
      'reviewer',
      'Look for broken invariants, races and failure paths.',
      [0],
      'new:claude-code',
    ),
    session(
      'Check coverage',
      'reviewer',
      'Look for missing tests, compatibility regressions and boundary cases.',
      [0],
    ),
    {
      ...session(
        'Validate findings',
        'judge',
        'Reproduce the reported failures where possible. Return only confirmed issues that require changes.',
        [0, 1, 2],
        'new:claude-code',
      ),
      returnTo: 0,
      retries: 2,
    },
    verify(0, 3),
  ],
  'Compare designs': () => [
    session('Describe the task', 'planner', '', []),
    session(
      'Minimal solution',
      'architect',
      'Propose a focused solution using the current architecture.',
      [0],
    ),
    session(
      'Alternative solution',
      'architect',
      'Challenge the assumptions and propose an alternative design.',
      [0],
      'new:claude-code',
    ),
    session(
      'Choose a design',
      'judge',
      'Assess both options for correctness, risk and effort. Recommend one plan.',
      [0, 1, 2],
    ),
    session(
      'Integrate',
      'integrator',
      'Implement the selected design and test the result.',
      [0, 3],
      'new:claude-code',
    ),
    verify(0, 4),
  ],
  'Compare implementations': () => [
    session('Set acceptance criteria', 'planner', '', []),
    {
      ...session(
        'Minimal implementation',
        'implementer',
        'Solve the task with a minimal change and demonstrate the result.',
        [0],
      ),
      isolated: true,
    },
    {
      ...session(
        'Alternative implementation',
        'implementer',
        'Explore a different implementation and test its behavior.',
        [0],
        'new:claude-code',
      ),
      isolated: true,
    },
    session(
      'Evaluate candidates',
      'judge',
      'Inspect both worktree diffs and test evidence. Choose a solution against the acceptance criteria and explain the tradeoffs.',
      [0, 1, 2],
    ),
    session(
      'Apply chosen solution',
      'integrator',
      'Inspect the candidate worktrees and apply only the selected changes to this project. Preserve local edits and run the tests.',
      [0, 1, 2, 3],
    ),
    verify(0, 4),
  ],
  'Resume previous work': () => [
    session(
      'Session handoff',
      undefined,
      'Summarize the original task, decisions, changed files, tests and remaining work. Do not edit files.',
      [],
    ),
    session(
      'Continue work',
      'implementer',
      'Inspect the current state, verify the handoff and finish the remaining work.',
      [0],
      'new:claude-code',
    ),
    verify(0, 1),
  ],
}

export function applyTemplate(plan: Workflow, key: keyof typeof templates): Workflow {
  const steps: WorkflowStep[] = templates[key]()
  const first = plan.steps[0]!
  steps[0] = {
    ...steps[0]!,
    ...first,
    after: [],
    name: first.name || steps[0]!.name,
    prompt: first.prompt || steps[0]!.prompt,
    role: first.observe ? undefined : (first.role ?? steps[0]!.role),
  }
  if (key === 'Resume previous work' && first.target.startsWith('new:') && !first.prompt.trim()) {
    steps[0].target = ''
    steps[0].prompt = ''
    steps[0].isolated = false
    steps[0].model = undefined
  }
  return { ...plan, name: plan.name || key, steps }
}
