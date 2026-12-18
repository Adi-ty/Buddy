import { useEffect, useState, type RefObject } from 'react'
import { useLocation } from 'react-router-dom'
import {
  ArrowRight,
  Plus,
  Repeat2,
  Play,
  Square,
  Trash2,
  Database,
  ListOrdered,
} from 'lucide-react'
import type { BuddySnapshot, SessionRecord } from '@shared/contracts'
import type { MemoryProject } from '@shared/memory'
import {
  activeWorkflow,
  canRestartReview,
  canLinkSession,
  validSession,
  workflowRoles,
  workflowIssue,
  sessionOwner,
  type Workflow,
  type WorkflowState,
  type WorkflowStep,
  type WorkflowOperation,
} from '@shared/workflows'
import { graphFor, removeStep } from '@shared/workflow-graph'
import { applyTemplate, templates } from '@shared/workflow-templates'
import { Connections, WorkflowCanvas } from './workflow-graph'
import { PageHeading } from './ui/page-heading'
import { ConfirmDialog } from './ui/confirm-dialog'
import { Button } from './ui/button'
import { Select } from './ui/select'
import { SessionRequests } from './session-requests'
import { SessionAvatar } from './session-avatar'
import { harnessFor, avatarFor } from '@/lib/harness'

function phaseLabel(phase: WorkflowState['phase']) {
  if (phase === 'manual') return 'running'
  if (phase === 'review') return 'review needed'
  return phase
}

function belongs(project: MemoryProject, session: SessionRecord) {
  return (
    !session.parentId &&
    (session.cwd === project.root || session.cwd?.startsWith(project.root + '/'))
  )
}
const summarize =
  'Summarize the important decisions, unfinished work and verification from this session for the next agent.'
function draft(projectId: string, source?: string): Workflow {
  return {
    projectId,
    recall: false,
    rounds: 1,
    steps: [
      {
        after: [],
        target: source ?? 'new:codex',
        prompt: source ? summarize : '',
        save: false,
        interactive: true,
      },
    ],
  }
}
export type WorkflowView = {
  plan: Workflow
  current: WorkflowState | null
  selected: number
}
function hasEdits(plan: Workflow, current: WorkflowState | null) {
  if (current) return current.phase === 'draft' && plan !== current.plan
  return JSON.stringify(plan) !== JSON.stringify(draft(plan.projectId))
}
function projectFor(projects: MemoryProject[], session: SessionRecord) {
  return projects
    .filter((p) => belongs(p, session))
    .sort((a, b) => b.root.length - a.root.length)[0]
}
export function WorkflowPage({
  snapshot,
  view,
}: {
  snapshot: BuddySnapshot
  view: RefObject<WorkflowView | null>
}) {
  const [selected, setSelected] = useState(0)
  const [log, setLog] = useState(false)
  const [source, setSource] = useState<string | undefined>(useLocation().state?.source)
  const sessions = [...snapshot.sessions, ...snapshot.history]
  const [projects, setProjects] = useState<MemoryProject[]>([])
  const [plan, setPlan] = useState<Workflow>(() => draft(''))
  const [current, setRun] = useState<WorkflowState | null>(null)
  const [runs, setRuns] = useState<Awaited<ReturnType<typeof window.buddy.runs>>>([])
  const [sessionInput, setSessionInput] = useState('')
  const i = Math.min(selected, plan.steps.length - 1)
  const graph = graphFor(plan.steps)
  const [discard, setDiscard] = useState<string>()
  function startFromSession(list: MemoryProject[]) {
    const session = sessions.find((s) => s.id === source)
    if (!session) {
      setError('This session is no longer tracked. Choose another session.')
      return
    }
    const selected = projectFor(list, session)
    const next = draft(selected?.id ?? '', session.id)
    if (active(session)) {
      next.steps[0]!.observe = true
      next.steps[0]!.prompt = ''
    }
    setRun(null)
    setPlan(next)
    setSelected(0)
    setError(
      selected ? '' : 'Choose Add project and select ' + session.cwd + '. Capture can stay off.',
    )
  }
  const template = current?.phase === 'draft' ? current : null
  const execution = template ? null : current
  const progress = execution?.nodes?.[i]
  const run =
    execution && progress && progress.phase !== 'waiting'
      ? {
          ...execution,
          index: i,
          session: undefined,
          agent: undefined,
          recovery: undefined,
          error: undefined,
          preview: undefined,
          activity: undefined,
          ...progress,
        }
      : execution
  const linking = run && canLinkSession(run)
  const sessionId = linking ? sessionInput.trim() : undefined
  const linkReady = !!run?.agent && validSession(run.agent, sessionId)
  const [handoff, setHandoff] = useState('')
  const [now, setNow] = useState(Date.now())
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const step = plan.steps[i]!
  useEffect(() => {
    document
      .querySelector('[data-workflow-node="' + i + '"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'center' })
  }, [i, graph.layers[i]])
  useEffect(() => {
    if (execution && (!progress || progress.phase === 'complete')) setSelected(execution.index)
  }, [current?.id, current?.index])
  useEffect(() => {
    if (!busy) view.current = { plan, current, selected: i }
  }, [busy, plan, current, i, view])
  const running = activeWorkflow(current)
  const stepRunning = activeWorkflow(run)
  const project = projects.find((p) => p.id === plan.projectId)
  const available = project
    ? sessions.filter(
        (s) =>
          projectFor(projects, s)?.id === project.id &&
          validSession(s.harness, s.providerSessionId),
      )
    : []
  const active = (s: SessionRecord) =>
    s.turnActive || s.status === 'working' || s.status === 'needs-attention'
  const linked = available.find((s) => s.id === step.target)
  const liveSession = sessions.find((s) => s.id === run?.agent + ':' + (run?.session ?? sessionId))
  const observerReady = (agent: string | undefined) =>
    snapshot.harnesses.some((h) => h.id === agent && h.observer === 'installed')
  function resolvedTarget(index: number) {
    const owner = sessionOwner(plan.steps, index)
    return owner === undefined ? '' : plan.steps[owner]!.target
  }
  function stepAgent(index: number) {
    const target = resolvedTarget(index)
    return target.startsWith('new:') ? target.slice(4) : target.split(':')[0]!
  }

  useEffect(() => {
    setSessionInput('')
    setHandoff(run?.preview ?? '')
  }, [run?.id, run?.index, run?.round, run?.preview, run?.phase])
  async function addProject(from?: SessionRecord) {
    setBusy(true)
    try {
      const added = await window.buddy.memory.addProject(from?.id ?? source)
      if (added) {
        setProjects(await window.buddy.memory.projects())
        const next = { ...plan, projectId: added.id }
        if (from && belongs(added, from))
          next.steps = next.steps.map((step, i) =>
            i
              ? step
              : {
                  ...step,
                  target: from.id,
                  isolated: false,
                  model: undefined,
                  observe: !!active(from),
                  prompt: step.prompt || summarize,
                },
          )
        setPlan(next)
        setError('')
      }
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }
  async function selectRun(id: string) {
    setLog(false)
    setSource(undefined)
    setSelected(0)
    setError('')
    if (!id) {
      setRun(null)
      setPlan(draft(project?.id ?? projects[0]?.id ?? ''))
      return
    }
    setBusy(true)
    try {
      const state = await window.buddy.workflow('status', undefined, { id })
      if (state) {
        setPlan(state.plan)
        setRun(state)
        setSelected(state.index)
      }
    } catch (e) {
      setError(String(e))
    } finally {
      setBusy(false)
    }
  }
  useEffect(() => {
    let live = true
    const load = async () => {
      try {
        const previous = view.current
        const [list, history] = await Promise.all([
          window.buddy.memory.projects(),
          window.buddy.runs(),
        ])
        if (!live) return
        setRuns(history)
        setProjects(list)
        if (source && (!previous || !hasEdits(previous.plan, previous.current))) {
          startFromSession(list)
          return
        }
        if (previous && (!previous.current || previous.current.phase === 'draft')) {
          setPlan(previous.plan)
          setSelected(previous.selected)
          setRun(previous.current)
          if (source) setDiscard('session')
          return
        }
        const id = previous?.current?.id ?? history.find(activeWorkflow)?.id
        const status = id ? await window.buddy.workflow('status', undefined, { id }) : null
        if (!live) return
        setRun(status)
        setPlan(status?.plan ?? draft(list[0]?.id ?? ''))
        setSelected(status?.index ?? 0)
      } catch {
        if (live) setError('Could not open workflows. Reopen this page to try again.')
      } finally {
        if (live) setBusy(false)
      }
    }
    void load()
    return () => {
      live = false
    }
  }, [])
  useEffect(() => {
    if (busy) return
    let pending = false
    let live = true
    const timer = setInterval(async () => {
      if (pending) return
      pending = true
      try {
        const [history, next] = await Promise.all([
          window.buddy.runs(),
          running ? window.buddy.workflow('status', undefined, { id: run?.id }) : null,
        ])
        if (!live) return
        setRuns(history)
        if (running) {
          setNow(Date.now())
          setRun(next)
        }
      } catch {
        if (live) setError('Unable to refresh workflows.')
      } finally {
        pending = false
      }
    }, 1000)
    return () => {
      live = false
      clearInterval(timer)
    }
  }, [running, busy, run?.id])
  async function action(op: WorkflowOperation, resultIndex?: number) {
    setBusy(true)
    setError('')
    try {
      const state = await window.buddy.workflow(
        op,
        op === 'start' || op === 'save' ? plan : undefined,
        {
          id: current?.id,
          sessionId: op === 'accept' || op === 'watch' ? sessionId : undefined,
          reply: op === 'accept' ? handoff : undefined,
          index: resultIndex === undefined ? run?.index : undefined,
          resultIndex,
        },
      )
      setRun(state)
      if (state) setPlan(state.plan)
      setRuns(await window.buddy.runs())
      if (op === 'clear' && template) {
        setSelected(0)
        setPlan(draft(project?.id ?? ''))
      } else if (op === 'clear' && source) {
        const session = sessions.find((s) => s.id === source)
        if (session) setPlan(draft(projectFor(projects, session)?.id ?? '', source))
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Workflow unavailable.')
    } finally {
      setBusy(false)
    }
  }
  function update(index: number, changes: Partial<WorkflowStep>) {
    setPlan({
      ...plan,
      steps: plan.steps.map((step, i) => (i === index ? { ...step, ...changes } : step)),
    })
  }
  function toggleInput(j: number) {
    const refs = graph.parents[i]!
    const after = refs.includes(j)
      ? refs.filter((k) => k !== j)
      : [...refs, j].sort((a, b) => a - b)
    update(i, {
      after,
      observe: false,
      ...(!after.length ? { retries: 0, returnTo: undefined, repeat: false } : {}),
    })
  }
  function remove(index: number) {
    const steps = removeStep(plan.steps, index)
    setSelected(Math.max(0, index - 1))
    setPlan({ ...plan, steps })
  }
  function useTemplate(key: keyof typeof templates) {
    const next = applyTemplate(plan, key)
    setPlan(next)
    setSelected(key === 'Implement and review' && !workflowIssue(next) ? 1 : 0)
    setError('')
  }
  const saveIssue = !project
    ? {
        message: plan.projectId
          ? 'This project was removed. Choose a project to reconnect the workflow.'
          : 'Choose or add a project to save or run this workflow.',
        index: undefined,
      }
    : workflowIssue(plan, true)
  function runIssue() {
    const fields = saveIssue ?? workflowIssue(plan)
    if (fields) return fields
    if (graph.issue) return { message: graph.issue, index: undefined }
    for (const [index, node] of plan.steps.entries()) {
      const session = available.find((s) => s.id === node.target)
      const issue = (reason: string) => ({ index, message: 'Step ' + (index + 1) + ' ' + reason })
      if (!/^(new|step):/.test(node.target) && !session)
        return issue('needs an available session in this project.')
      if (node.observe && (!session || !active(session)))
        return issue(
          'has no active turn. Uncheck watch to send a prompt or choose an active session.',
        )
      const agent = harnessFor(snapshot, stepAgent(index))
      if (!node.observe && (agent.installation === 'not-found' || agent.installation === 'broken'))
        return issue(
          'needs a working ' + agent.name + ' CLI. Check Integrations or choose another agent.',
        )
      if ((node.interactive || node.observe) && !observerReady(agent.id))
        return issue(
          'needs the ' +
            agent.name +
            ' observer. Install it in Integrations' +
            (node.observe ? '.' : ' or turn off Interactive session.'),
        )
    }
  }
  const issue = !run && runIssue()
  const dirty = hasEdits(plan, current)
  const repeats = plan.rounds > 1 || [...graph.loops.values()].some((loop) => loop.path.includes(i))
  const watchOnly = step.observe && !repeats
  function add(mode: 'independent' | 'connected' | 'memory' = 'connected') {
    const memory = mode === 'memory'
    setSelected(plan.steps.length)
    setPlan({
      ...plan,
      steps: [
        ...plan.steps,
        {
          target: memory ? 'step:' + i : 'new:claude-code',
          name: memory ? 'Summarize session' : undefined,
          prompt: memory ? summarize : '',
          save: memory,
          interactive: true,
          after: mode === 'independent' ? [] : [i],
        },
      ],
    })
  }
  const selectedAgent = harnessFor(snapshot, stepAgent(i))
  function stepStatus(index: number) {
    const node = execution?.nodes?.[index]
    if (!node) {
      if (execution?.phase === 'complete') return 'complete'
      const waiting = [...graph.waits[index]!].filter(
        (j) => execution?.nodes?.[j]?.phase !== 'complete',
      )
      return waiting.length
        ? 'Waiting for step' +
            (waiting.length === 1 ? ' ' : 's ') +
            waiting.map((j) => j + 1).join(', ')
        : 'Queued'
    }
    if (node.phase === 'running' || node.phase === 'manual') {
      if (
        node.session &&
        snapshot.requests?.some((r) => r.sessionId === node.agent + ':' + node.session)
      )
        return 'Needs reply'
      if (node.phase === 'manual' && !node.session) return 'Connecting'
      if (node.fixing) return 'Fixing findings'
      const step = plan.steps[index]!
      if (step.retries && !step.repeat)
        return 'Review ' + ((execution?.attempts[index] ?? 0) + 1) + ' of ' + (step.retries + 1)
    }
    return phaseLabel(node.phase)
  }
  function card(node: WorkflowStep, index: number) {
    const target = resolvedTarget(index)
    const session = available.find((s) => s.id === target)
    const sessionId = run?.sessions[index] ?? run?.nodes?.[index]?.session
    const agent = harnessFor(snapshot, stepAgent(index))
    const refs = graph.parents[index]!
    const status = execution
      ? stepStatus(index)
      : refs.length
        ? 'After ' + refs.map((j) => j + 1).join(', ')
        : 'Independent start'
    return (
      <button
        data-workflow-node={index}
        aria-pressed={index === i}
        onClick={() => setSelected(index)}
        className={
          'h-48 w-[196px] rounded-2xl border bg-card text-left shadow-sm transition-colors hover:bg-secondary ' +
          (i === index ? 'border-primary ring-2 ring-primary/25' : 'border-border')
        }
      >
        <span className="flex items-center gap-3 p-4">
          <SessionAvatar
            avatar={session ?? avatarFor(snapshot, agent.id)}
            harness={agent}
            className="size-8"
            compactBadge
          />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-xs font-medium">{agent.name}</span>
            <span className="block truncate text-[11px] text-muted-foreground">
              {sessionId
                ? 'Session · ' + sessionId.slice(0, 8)
                : node.target.startsWith('step:')
                  ? 'Step ' + (Number(node.target.slice(5)) + 1) + ' session'
                  : (session?.name ??
                    (target.startsWith('new:')
                      ? 'New session'
                      : target
                        ? 'Unavailable session'
                        : 'Choose session'))}
            </span>
          </span>
          <span className="font-mono text-[10px] text-muted-foreground">
            {String(index + 1).padStart(2, '0')}
          </span>
        </span>
        <span className="block truncate px-4 text-sm font-semibold">
          {node.name || 'Step ' + (index + 1)}
        </span>
        <span className="mx-4 mt-2 mb-4 line-clamp-2 h-10 break-words text-xs leading-5 text-muted-foreground">
          {node.observe ? 'Use current turn’s final reply' : node.prompt || 'Add a prompt…'}
        </span>
        <span className="flex items-center gap-2 border-t border-border px-4 py-3 text-[11px] text-muted-foreground">
          {refs.length ? <ArrowRight size={12} /> : <Play size={11} />}{' '}
          <span className="truncate capitalize" title={status}>
            {status}
          </span>
          {node.save && <Database size={12} className="ml-auto" />}
        </span>
      </button>
    )
  }
  return (
    <>
      <PageHeading title="Workflows" subtitle="Select a session to edit its prompt and handoff.">
        <div className="flex gap-2">
          {!run && (
            <Button
              variant="outline"
              disabled={!!saveIssue || busy}
              onClick={() => void action('save')}
            >
              {template ? 'Update template' : 'Save template'}
            </Button>
          )}
          {run && (
            <Button variant="outline" onClick={() => setLog(!log)}>
              <ListOrdered />
              {log ? 'Editor' : 'Run log'}
            </Button>
          )}
          {running ? (
            <Button
              variant="danger"
              disabled={busy || current?.phase === 'stopping'}
              onClick={() => void action('stop')}
            >
              <Square />
              Stop
            </Button>
          ) : run ? (
            <Button
              variant="outline"
              onClick={() => {
                setLog(false)
                void action('clear')
              }}
            >
              Clear run
            </Button>
          ) : (
            <Button disabled={!!issue || busy} onClick={() => void action('start')}>
              <Play />
              Run workflow
            </Button>
          )}
        </div>
      </PageHeading>
      {!run && (
        <fieldset disabled={busy} className="mb-3 flex flex-wrap items-center gap-2">
          <input
            aria-label="Workflow name"
            className="min-w-40 flex-1 rounded-lg border border-border bg-card px-3 py-2 text-xs"
            placeholder="Untitled workflow"
            value={plan.name ?? ''}
            maxLength={80}
            onChange={(e) => setPlan({ ...plan, name: e.target.value })}
          />
          {plan.steps.length === 1 && (
            <Select
              aria-label="Start from template"
              value=""
              onChange={(e) => useTemplate(e.target.value as keyof typeof templates)}
            >
              <option disabled value="">
                Start from template…
              </option>
              {Object.keys(templates).map((name) => (
                <option key={name}>{name}</option>
              ))}
            </Select>
          )}
        </fieldset>
      )}
      {!!runs.length && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <Select
            aria-label="Saved runs"
            disabled={busy}
            value={current?.id ?? ''}
            onChange={(e) => (dirty ? setDiscard(e.target.value) : void selectRun(e.target.value))}
          >
            <option value="">New workflow</option>
            {[true, false].map((isTemplate) => {
              const group = runs.filter((r) => (r.phase === 'draft') === isTemplate)
              return group.length ? (
                <optgroup key={String(isTemplate)} label={isTemplate ? 'Templates' : 'Run history'}>
                  {group.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name || 'Untitled'} · {new Date(r.started).toLocaleString()} ·{' '}
                      {r.id.slice(0, 5)}
                      {!isTemplate && ' · ' + phaseLabel(r.phase)}
                    </option>
                  ))}
                </optgroup>
              ) : null
            })}
          </Select>
          {template && (
            <>
              <span role="status" className="text-xs text-muted-foreground">
                {dirty ? 'Unsaved changes' : 'Template saved'}
              </span>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => setDiscard('delete')}
              >
                Delete template
              </Button>
            </>
          )}
          {run && (
            <Button
              disabled={busy}
              size="sm"
              variant="outline"
              onClick={() => {
                setPlan({
                  ...plan,
                  steps: plan.steps.map((step) =>
                    step.target.startsWith('new:') && step.interactive === undefined
                      ? { ...step, interactive: true }
                      : step,
                  ),
                })
                setRun(null)
                setLog(false)
              }}
            >
              Use as template
            </Button>
          )}
        </div>
      )}
      {discard !== undefined && (
        <ConfirmDialog
          title={discard === 'delete' ? 'Delete this template?' : 'Discard unsaved changes?'}
          action={discard === 'delete' ? 'Delete template' : 'Discard changes'}
          pending={busy}
          onCancel={() => {
            if (discard === 'session') setSource(undefined)
            setDiscard(undefined)
          }}
          onConfirm={() => {
            setDiscard(undefined)
            if (discard === 'delete') void action('clear')
            else if (discard === 'session') startFromSession(projects)
            else void selectRun(discard)
          }}
        >
          {discard === 'delete'
            ? 'Saved runs will stay in history.'
            : 'Cancel and save the template to keep these edits.'}
        </ConfirmDialog>
      )}
      {issue && !busy && (
        <div
          data-workflow-issue
          role="status"
          className="mb-3 flex items-center gap-3 rounded-lg border border-border bg-card px-3 py-2 text-xs leading-5"
        >
          <span>{issue.message}</span>
          {issue.index !== undefined && (
            <Button
              variant="outline"
              size="sm"
              className="ml-auto"
              onClick={() => {
                setSelected(issue.index!)
                requestAnimationFrame(() =>
                  document
                    .querySelector<HTMLElement>('.workflow-inspector')
                    ?.scrollIntoView({ block: 'nearest' }),
                )
              }}
            >
              Edit step {issue.index + 1}
            </Button>
          )}
        </div>
      )}
      {error && (
        <p className="mb-4 text-sm text-error" role="alert">
          {error}
        </p>
      )}
      {run && (
        <div role="status" className="mb-4 rounded-xl border border-border bg-card p-4 text-sm">
          {current?.nodes && plan.steps.length > 1 && (
            <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
              <span>Run · {phaseLabel(current.phase)}</span>
              {plan.steps.map((_, index) => (
                <button
                  key={index}
                  disabled={!current.nodes?.[index]}
                  aria-pressed={index === run.index}
                  className="rounded-lg border border-border px-2 py-1 aria-pressed:border-primary"
                  onClick={() => setSelected(index)}
                >
                  Step {index + 1} · {stepStatus(index)}
                </button>
              ))}
            </div>
          )}
          <span className="font-medium capitalize">
            {harnessFor(snapshot, stepAgent(run.index)).name} · {stepStatus(run.index)}
          </span>{' '}
          · Round {run.round} of {plan.rounds} · Step {run.index + 1} of {plan.steps.length}
          {run.error && <span className="mt-2 block text-error">{run.error}</span>}
          <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
            {stepRunning && (
              <span>
                {Math.max(0, Math.floor((now - run.started) / 1000))}s ·{' '}
                {liveSession?.status === 'needs-attention'
                  ? 'Needs your attention'
                  : liveSession?.activity.at(-1)?.tool || run.activity || 'Waiting for agent'}
              </span>
            )}
            {run.phase === 'running' && !plan.steps[run.index]?.interactive && (
              <span>
                Background sessions may be hidden in the agent’s session picker. Take over here for
                approvals.
              </span>
            )}
            {run.session && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void action('copy')}
              >
                Copy ID · {run.session.slice(0, 8)}
              </Button>
            )}
            {run.phase === 'manual' && (
              <span>
                {run.session
                  ? 'Buddy continues after the final reply. Stopping the workflow leaves the session running.'
                  : 'Waiting for the session ID. If Terminal asks you to trust the project or hooks, review that prompt.'}
              </span>
            )}
            {run.phase === 'running' && run.session && (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void action('takeover')}
              >
                Stop and take over in Terminal
              </Button>
            )}
            {!stepRunning && run.phase !== 'complete' && run.phase !== 'draft' && (
              <>
                {canRestartReview(run) && observerReady(run.agent) && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || !!(liveSession && active(liveSession))}
                    onClick={() => void action('restartReview')}
                  >
                    Restart review in a new session
                  </Button>
                )}
                {run.recovery && run.session ? (
                  <span>Check the session before continuing.</span>
                ) : (
                  <Button
                    disabled={busy}
                    size="sm"
                    variant="outline"
                    onClick={() => void action('retry')}
                  >
                    {linking ? 'Run prompt again' : 'Retry step'}
                  </Button>
                )}
                {run.session && (
                  <>
                    <Button
                      disabled={
                        busy ||
                        !!(liveSession && active(liveSession)) ||
                        (!run.sessions[run.index] && !liveSession)
                      }
                      size="sm"
                      variant="outline"
                      onClick={() => void action('takeover')}
                    >
                      Resume in Terminal
                    </Button>
                    <Button
                      disabled={busy}
                      size="sm"
                      variant="outline"
                      onClick={() => void action('watch')}
                    >
                      Watch next reply
                    </Button>
                  </>
                )}
              </>
            )}
          </div>
          {stepRunning && liveSession && (
            <SessionRequests session={liveSession} snapshot={snapshot} />
          )}
          {linking && (
            <div className="mt-3 space-y-2">
              <label className="block">
                Paste the session ID from Terminal to continue without running the prompt again.
                <input
                  className="mt-2 block w-full rounded-lg border border-border bg-background p-2"
                  aria-label="Terminal session ID"
                  value={sessionInput}
                  maxLength={128}
                  onChange={(e) => setSessionInput(e.target.value)}
                />
              </label>
              <Button
                size="sm"
                variant="outline"
                disabled={busy || !linkReady}
                onClick={() => void action('watch')}
              >
                Link and watch next reply
              </Button>
            </div>
          )}
          {!stepRunning && (run.session || linking) && run.phase !== 'complete' && (
            <details className="mt-3" open={!!run.preview || !!linking}>
              <summary className="cursor-pointer">Review or replace handoff</summary>
              <p className="my-2 text-xs">
                Confirm the work is finished. Only share safe context. For a review, start with
                BUDDY_REVIEW: APPROVED or BUDDY_REVIEW: FINDINGS.
              </p>
              <textarea
                aria-label="Reviewed handoff"
                className="w-full rounded-lg border border-border bg-background p-3"
                rows={4}
                maxLength={24000}
                value={handoff}
                onChange={(e) => setHandoff(e.target.value)}
              />
              <Button
                size="sm"
                disabled={
                  busy ||
                  (linking && !linkReady) ||
                  !handoff.trim() ||
                  !!(liveSession && active(liveSession))
                }
                onClick={() => void action('accept')}
              >
                Use handoff and continue
              </Button>
            </details>
          )}
        </div>
      )}
      {run && log ? (
        <section className="space-y-3">
          <ol className="max-h-56 overflow-auto rounded-xl border border-border p-3 text-xs">
            {run.events.map((event, j) => (
              <li className="py-1" key={j}>
                {new Date(event.at).toLocaleTimeString()} · Step {event.index + 1} · {event.message}
              </li>
            ))}
          </ol>
          {run.results.map((r, n) => (
            <details
              key={n}
              className="rounded-xl border border-border bg-card p-4 text-sm"
              open={n === run.results.length - 1}
            >
              <summary className="cursor-pointer">
                Round {r.round} · Step {r.index + 1} · {harnessFor(snapshot, r.agent).name} ·{' '}
                {r.session.slice(-8)} {r.accepted === false && '· Review pending '}
                {r.saved ? '· Note saved' : plan.steps[r.index]?.save ? '· No note saved' : ''}
              </summary>
              <Button size="sm" variant="outline" onClick={() => void action('copy', n)}>
                Copy session ID
              </Button>
              {!running && (
                <Button
                  size="sm"
                  disabled={busy}
                  variant="ghost"
                  onClick={() => void action('open', n)}
                >
                  Open in Terminal
                </Button>
              )}
              <p className="mt-3 whitespace-pre-wrap break-words leading-6">{r.reply}</p>
            </details>
          ))}
        </section>
      ) : (
        <div className="workflow-editor overflow-hidden rounded-2xl border border-border">
          <div className="workflow-canvas flex min-w-0 flex-col">
            <fieldset
              disabled={busy || !!run}
              className="flex min-w-0 flex-wrap items-center gap-2 p-4"
            >
              <Select
                aria-label="Project"
                title={project?.root}
                className="min-w-0 max-w-52 flex-1"
                value={project?.id ?? ''}
                onChange={(e) => {
                  setSelected(0)
                  setError('')
                  if (e.target.value === 'add') void addProject()
                  else if (e.target.value.startsWith('from:'))
                    void addProject(sessions.find((s) => s.id === e.target.value.slice(5)))
                  else setPlan({ ...plan, projectId: e.target.value })
                }}
              >
                <option value="" disabled>
                  Choose a project
                </option>
                <option value="add">+ Add project…</option>
                {sessions
                  .filter(
                    (s) =>
                      s.cwd && !s.parentId && active(s) && !projects.some((p) => belongs(p, s)),
                  )
                  .map((s) => (
                    <option key={s.id} value={'from:' + s.id}>
                      Add from {s.name} · {s.cwd}
                    </option>
                  ))}
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {projects.some((other) => other.id !== p.id && other.name === p.name)
                      ? ' · ' + p.root
                      : ''}
                  </option>
                ))}
              </Select>
              {!run && (
                <div className="ml-auto flex flex-wrap gap-1">
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={plan.steps.length >= 100}
                    onClick={() => add('independent')}
                  >
                    <Plus />
                    Independent session
                  </Button>
                  {plan.steps.length === 1 && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => useTemplate('Implement and review')}
                    >
                      <Repeat2 />
                      Add review loop
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    className="bg-card"
                    disabled={plan.steps.length >= 100}
                    onClick={() => add()}
                  >
                    <Plus />
                    Add session
                  </Button>
                </div>
              )}
            </fieldset>
            {!run && new Set(graph.layers).size < plan.steps.length && (
              <p className="mx-4 text-xs text-muted-foreground">
                Parallel sessions share files unless you choose separate Git worktrees.
              </p>
            )}
            <WorkflowCanvas
              graph={graph}
              steps={plan.steps}
              selected={i}
              card={card}
              toggle={!run && !busy ? toggleInput : undefined}
              select={setSelected}
            />
            <fieldset
              disabled={busy || !!run}
              className="m-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card p-3 text-xs"
            >
              <label className="flex cursor-pointer items-center gap-3">
                <Database size={16} />
                <span>
                  Project memory
                  <span className="mt-1 block text-[11px] text-muted-foreground">
                    {plan.recall
                      ? 'Include matching confirmed notes in new prompts'
                      : 'Handoff only · MCP access is separate'}
                  </span>
                </span>
                <input
                  type="checkbox"
                  aria-label="Include project memory"
                  checked={plan.recall}
                  onChange={(e) => setPlan({ ...plan, recall: e.target.checked })}
                />
              </label>
              <Select
                aria-label="Step timeout"
                value={plan.minutes ?? 30}
                onChange={(e) => setPlan({ ...plan, minutes: Number(e.target.value) })}
              >
                {[5, 15, 30, 60, 120, 240].map((m) => (
                  <option key={m} value={m}>
                    {m} min timeout
                  </option>
                ))}
              </Select>
              <Select
                aria-label="Repeat chain"
                value={plan.rounds}
                onChange={(e) => setPlan({ ...plan, rounds: Number(e.target.value) })}
              >
                {Array.from({ length: 10 }, (_, j) => (
                  <option key={j} value={j + 1}>
                    {j + 1} {j ? 'rounds' : 'round'}
                  </option>
                ))}
              </Select>
            </fieldset>
          </div>
          <fieldset
            disabled={busy || !!run}
            className="workflow-inspector min-w-0 space-y-4 bg-card p-5 text-xs"
          >
            <div className="flex items-center justify-between border-b border-border pb-4">
              <h2 className="text-sm font-semibold">Session settings</h2>
              <span className="font-mono text-[11px] uppercase text-muted-foreground">
                Step {i + 1}
              </span>
            </div>
            <label className="block">
              Step name
              <input
                className="mt-2 block w-full rounded-lg border border-border bg-background p-2.5"
                value={step.name ?? ''}
                placeholder={'Step ' + (i + 1)}
                maxLength={80}
                onChange={(e) => update(i, { name: e.target.value })}
              />
            </label>
            <label className="block">
              Linked session
              <Select
                aria-label={'Session for step ' + (i + 1)}
                className="mt-2 w-full bg-background"
                value={step.target}
                onChange={(e) => {
                  const target = e.target.value
                  const session = available.find((s) => s.id === target)
                  update(i, {
                    target,
                    prompt: !i && session && !step.target && !step.prompt ? summarize : step.prompt,
                    model: undefined,
                    isolated: false,
                    observe: !graph.parents[i]!.length && !!session && !!active(session),
                    interactive: true,
                  })
                }}
              >
                <option value="" disabled>
                  Choose a session
                </option>
                {step.target.startsWith('step:') &&
                  !graph.ancestors[i]!.has(Number(step.target.slice(5))) && (
                    <option value={step.target} disabled>
                      Disconnected · Step {Number(step.target.slice(5)) + 1}
                    </option>
                  )}
                <optgroup label="New session">
                  {snapshot.harnesses.map((h) => (
                    <option key={h.id} value={'new:' + h.id}>
                      {h.name} · New session
                    </option>
                  ))}
                </optgroup>
                {!!graph.ancestors[i]!.size && (
                  <optgroup label="Continue a previous step">
                    {[...graph.ancestors[i]!].map((j) => (
                      <option key={j} value={'step:' + j}>
                        Return to step {j + 1}’s session
                      </option>
                    ))}
                  </optgroup>
                )}
                {[true, false].map((current) => (
                  <optgroup
                    key={String(current)}
                    label={current ? 'Active sessions' : 'Recent sessions'}
                  >
                    {available
                      .filter((s) => !!active(s) === current)
                      .map((s) => (
                        <option key={s.id} value={s.id}>
                          {harnessFor(snapshot, s.harness).name} · {s.name} · {s.status} ·{' '}
                          {s.providerSessionId.slice(-6)}
                        </option>
                      ))}
                  </optgroup>
                ))}
                {step.target &&
                  !/^(new|step):/.test(step.target) &&
                  !available.some((s) => s.id === step.target) && (
                    <option value={step.target} disabled>
                      Unavailable · {step.target}
                    </option>
                  )}
              </Select>
            </label>
            {step.target.startsWith('new:') && (
              <label className="block leading-5">
                <input
                  type="checkbox"
                  checked={!!step.isolated}
                  onChange={(e) => update(i, { isolated: e.target.checked })}
                />{' '}
                Use separate Git worktree
                {step.isolated && (
                  <span className="mt-1 block break-all text-muted-foreground">
                    {current?.worktrees?.[i] ??
                      'Starts at HEAD without local edits. The checkout stays on disk after clearing the run.'}
                  </span>
                )}
              </label>
            )}
            {!graph.parents[i]!.length && linked && (
              <label className="flex gap-2">
                <input
                  type="checkbox"
                  disabled={!step.observe && !active(linked)}
                  checked={!!step.observe}
                  onChange={(e) => update(i, { observe: e.target.checked })}
                />
                Watch the current turn and use its final reply without sending a prompt
              </label>
            )}
            {!watchOnly && step.target && (
              <label className="block leading-5">
                <input
                  type="checkbox"
                  aria-label={'Interactive session for step ' + (i + 1)}
                  checked={!!step.interactive}
                  onChange={(e) => update(i, { interactive: e.target.checked })}
                />{' '}
                Interactive session
                {!observerReady(stepAgent(i)) ? ' (install observer first)' : ''}
                {step.interactive ? (
                  <span className="block text-xs text-muted-foreground">
                    {!selectedAgent.controls
                      ? 'Enable replies for ' +
                        selectedAgent.name +
                        ' in Integrations to answer supported requests in Buddy.'
                      : selectedAgent.id === 'codex' &&
                          selectedAgent.controlsConnection !== 'connected'
                        ? 'Codex is disconnected. Check Integrations or use Terminal for requests Buddy cannot show.'
                        : 'Answer supported questions and approvals in Buddy. Handoffs are automatic.'}
                  </span>
                ) : (
                  <span className="block text-xs text-muted-foreground">
                    Background sessions may be hidden in the agent’s picker and cannot prompt you
                    for permissions.
                  </span>
                )}
              </label>
            )}
            <label className="block">
              {step.observe
                ? watchOnly
                  ? 'Watching the current turn'
                  : 'Prompt for later turns'
                : 'Prompt'}
              <textarea
                aria-label={'Prompt for step ' + (i + 1)}
                className="mt-2 block w-full resize-y rounded-lg border border-border bg-background p-3 leading-5"
                rows={4}
                placeholder={
                  watchOnly
                    ? 'Waiting for the current turn'
                    : i
                      ? 'What should this agent do with the result?'
                      : 'Describe the work or request a handoff…'
                }
                maxLength={8000}
                disabled={!!watchOnly}
                value={watchOnly ? '' : step.prompt}
                onChange={(e) => update(i, { prompt: e.target.value })}
              />
            </label>
            {!watchOnly && (
              <>
                <label className="block">
                  Role
                  <Select
                    aria-label="Session role"
                    className="mt-2 w-full"
                    value={step.role ?? ''}
                    onChange={(e) =>
                      update(i, { role: (e.target.value || undefined) as WorkflowStep['role'] })
                    }
                  >
                    <option value="">Custom prompt only</option>
                    {Object.keys(workflowRoles).map((role) => (
                      <option key={role} value={role}>
                        {role[0]!.toUpperCase() + role.slice(1)}
                      </option>
                    ))}
                  </Select>
                  {step.role && (
                    <span className="mt-2 block leading-5 text-muted-foreground">
                      {workflowRoles[step.role]}
                    </span>
                  )}
                </label>
                <label className="block">
                  Model override
                  <input
                    className="mt-2 block w-full rounded-lg border border-border bg-background p-2.5"
                    placeholder="Agent default"
                    maxLength={128}
                    value={step.model ?? ''}
                    onChange={(e) => update(i, { model: e.target.value || undefined })}
                  />
                </label>
              </>
            )}
            {plan.steps.length > 1 && (
              <Connections
                toggle={toggleInput}
                graph={graph}
                selected={i}
                steps={plan.steps}
                update={(changes) => update(i, changes)}
              />
            )}
            <label className="block border-t border-border pt-4">
              <span className="flex items-center justify-between font-medium">
                {watchOnly ? 'Save marked suggestions' : 'Suggest memories'}
                <input
                  type="checkbox"
                  aria-label={'Suggest memories for step ' + (i + 1)}
                  checked={step.save}
                  onChange={(e) => update(i, { save: e.target.checked })}
                />
              </span>
              <span className="mt-2 block leading-5 text-muted-foreground">
                {step.observe
                  ? 'Watching can save a BUDDY_MEMORY line already in the reply. Add a follow-up step in this session to ask for a suggestion.'
                  : 'Ask this agent for a lasting project decision. Suggestions appear in Memory for review, even when capture is off.'}
                {project?.capture &&
                  (step.interactive || step.observe) &&
                  stepAgent(i) !== 'opencode' &&
                  ' Project capture also applies to tracked Terminal sessions.'}
              </span>
            </label>
            {!run && step.observe && plan.steps.length < 100 && (
              <Button size="sm" variant="outline" onClick={() => add('memory')}>
                <Plus /> Add memory follow-up
              </Button>
            )}
            {!run && plan.steps.length > 1 && (
              <Button size="sm" variant="ghost" onClick={() => remove(i)}>
                <Trash2 />
                Remove step
              </Button>
            )}
          </fieldset>
        </div>
      )}
      {!run && !!projects.length && (
        <p className="mt-4 text-xs leading-5 text-muted-foreground">
          Runs, prompts and results stay in local history until cleared. Use a trusted project.
          Local CLIs can edit files and send prompts, results and shared notes to their providers.
          Each round reuses the same sessions. Keep Buddy open.
        </p>
      )}
    </>
  )
}
