import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, BookOpen, FolderPlus, Plus, RefreshCw, Search } from 'lucide-react'
import {
  MEMORY_KINDS,
  type MemoryDetail,
  type MemoryKind,
  type MemoryProject,
  type MemoryResults,
  type MemorySave,
} from '@shared/memory'
import { PageHeading } from './ui/page-heading'
import { Button } from './ui/button'
import { Select } from './ui/select'
import { Notice } from './ui/notice'
import { ConfirmDialog } from './ui/confirm-dialog'
import { MemoryAgentAccess, MemoryProjectControls } from './memory-project-controls'
import { useNotice } from '@/lib/use-notice'

const labels: Record<MemoryKind, string> = {
  decision: 'Decision',
  convention: 'Convention',
  handoff: 'Handoff',
  'open-item': 'Open item',
  note: 'Note',
}
const date = (at: number) =>
  new Date(at).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const field = 'w-full rounded-lg border border-border bg-card px-3 py-2 text-sm'

export function MemoryEntryView({
  value,
  busy,
  onEdit,
  onForget,
  onBack,
}: {
  value: MemoryDetail
  busy: boolean
  onEdit: () => void
  onForget: () => void
  onBack: () => void
}) {
  return (
    <section aria-label="Memory details" className="space-y-5">
      <Button size="sm" variant="ghost" onClick={onBack} disabled={busy}>
        <ArrowLeft /> All memories
      </Button>
      <div>
        <div className="mb-2 flex flex-wrap gap-3 text-xs text-muted-foreground">
          <span>{labels[value.kind]}</span>
          <span>{date(value.updatedAt)}</span>
          {value.superseded && <span>Superseded</span>}
        </div>
        <h2 className="break-words text-xl font-semibold">{value.title}</h2>
        <p className="mt-2 text-xs text-muted-foreground">
          {value.confirmed ? 'Confirmed by you' : 'Assistant report · Unconfirmed'}
        </p>
      </div>
      <p className="max-w-prose whitespace-pre-wrap break-words text-sm leading-7">{value.body}</p>
      {!value.confirmed && (
        <p className="max-w-prose text-xs leading-5 text-muted-foreground">
          Connected agents can read this suggestion through MCP. Review and save it to keep it and
          allow automatic workflow recall.
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={onEdit} disabled={busy}>
          {value.confirmed ? 'Edit memory' : 'Review and save'}
        </Button>
        <Button size="sm" variant="danger" onClick={onForget} disabled={busy}>
          Forget
        </Button>
      </div>
      <details className="border-t border-border pt-4">
        <summary className="cursor-pointer text-sm font-medium">Original source</summary>
        <p className="mt-3 text-xs text-muted-foreground">
          {value.origin === 'user'
            ? 'Saved by you'
            : { 'claude-code': 'Claude Code', codex: 'Codex', opencode: 'OpenCode' }[value.origin] +
              ' · Session handoff'}{' '}
          · {date(value.source.at)}
        </p>
        {value.source.sessionId && (
          <p className="mt-1 break-all text-xs text-muted-foreground">
            Session {value.source.sessionId}
          </p>
        )}
        <p className="mt-3 max-w-prose whitespace-pre-wrap break-words text-sm leading-7">
          {value.source.body}
        </p>
      </details>
    </section>
  )
}

function MemoryEditor({
  projectId,
  value,
  busy,
  onSave,
  onCancel,
}: {
  projectId: string
  value: MemoryDetail | null
  busy: boolean
  onSave: (value: MemorySave) => void
  onCancel: () => void
}) {
  const [title, setTitle] = useState(value?.title ?? '')
  const [body, setBody] = useState(value?.body ?? '')
  const [kind, setKind] = useState<MemoryKind>(value?.kind ?? 'note')
  const [superseded, setSuperseded] = useState(value?.superseded ?? false)
  return (
    <form
      className="max-w-2xl space-y-5"
      onSubmit={(e) => {
        e.preventDefault()
        onSave({
          projectId,
          title,
          body,
          kind,
          superseded,
          ...(value ? { id: value.id, revision: value.revision } : {}),
        })
      }}
    >
      <h2 className="text-lg font-semibold">{value ? 'Review memory' : 'Save a memory'}</h2>
      <label className="block space-y-2 text-sm">
        <span>Title</span>
        <input
          autoFocus
          required
          maxLength={200}
          className={field}
          value={title}
          disabled={busy}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="What should the next session know?"
        />
      </label>
      <label className="block space-y-2 text-sm">
        <span>Type</span>
        <Select
          className="block"
          value={kind}
          disabled={busy}
          onChange={(e) => setKind(e.target.value as MemoryKind)}
        >
          {MEMORY_KINDS.map((k) => (
            <option key={k} value={k}>
              {labels[k]}
            </option>
          ))}
        </Select>
      </label>
      <label className="block space-y-2 text-sm">
        <span>Details</span>
        <textarea
          required
          maxLength={24000}
          rows={10}
          className={`${field} resize-y leading-6`}
          value={body}
          disabled={busy}
          onChange={(e) => setBody(e.target.value)}
          placeholder="Include the decision, why it matters, and anything still unresolved."
        />
      </label>
      {value && (
        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={superseded}
            disabled={busy}
            onChange={(e) => setSuperseded(e.target.checked)}
          />{' '}
          Superseded — keep as history
        </label>
      )}
      {value && (
        <p className="text-xs text-muted-foreground">
          {value.confirmed
            ? 'Edits keep the original source.'
            : 'Saving confirms this memory. The original source stays attached.'}
        </p>
      )}
      <div className="flex gap-2">
        <Button size="sm" disabled={busy || !title.trim() || !body.trim()} type="submit">
          {busy ? 'Saving…' : 'Save memory'}
        </Button>
        <Button size="sm" variant="outline" disabled={busy} type="button" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  )
}

export function MemoryPage() {
  const [projects, setProjects] = useState<MemoryProject[]>([])
  const [projectId, setProjectId] = useState('')
  const [globalAccess, setGlobalAccess] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState<MemoryKind | ''>('')
  const [offset, setOffset] = useState(0)
  const [showHistory, setShowHistory] = useState(false)
  const [results, setResults] = useState<MemoryResults>({ items: [], total: 0 })
  const [searching, setSearching] = useState(false)
  const [busy, setBusy] = useState(false)
  const [detail, setDetail] = useState<MemoryDetail | null>(null)
  const [editing, setEditing] = useState(false)
  const [confirm, setConfirm] = useState<
    'forget' | 'project' | 'capture' | 'revoke' | 'global' | null
  >(null)
  const [refresh, setRefresh] = useState(0)
  const request = useRef(0)
  const { notice, reportError, setNotice, clearNotice } = useNotice()
  const report = useRef(reportError)
  report.current = reportError
  const project = projects.find((p) => p.id === projectId)
  const showFilters = !!(project?.count || results.total || query || kind || showHistory)
  const loadProjects = useCallback(async () => {
    const [list, access] = await Promise.all([
      window.buddy.memory.projects(),
      window.buddy.memory.globalAccess(),
    ])
    setGlobalAccess(access)
    setProjects(list)
    setProjectId((current) => (list.some((p) => p.id === current) ? current : (list[0]?.id ?? '')))
    setLoaded(true)
  }, [])
  useEffect(() => {
    void loadProjects().catch((e) => {
      setLoaded(true)
      report.current(e, 'Couldn’t load memory. Try again.')
    })
  }, [loadProjects])
  useEffect(() => {
    const id = ++request.current
    if (!projectId) return
    setSearching(true)
    const timer = setTimeout(() => {
      void window.buddy.memory
        .search({
          projectId,
          query,
          offset,
          includeSuperseded: showHistory,
          ...(kind ? { kind } : {}),
        })
        .then((result) => {
          if (request.current === id) {
            if (offset > 0 && offset >= result.total) {
              setOffset(Math.max(0, Math.ceil(result.total / 20) - 1) * 20)
              return
            }
            setResults(result)
            setSearching(false)
          }
        })
        .catch((e) => {
          if (request.current === id) {
            setSearching(false)
            report.current(e, 'Couldn’t search memory. Try again.')
          }
        })
    }, 150)
    return () => {
      clearTimeout(timer)
      request.current++
    }
  }, [projectId, query, offset, kind, showHistory, refresh])
  useEffect(() => {
    if (!projectId || editing || detail) return
    const timer = setInterval(() => setRefresh((v) => v + 1), 10000)
    return () => clearInterval(timer)
  }, [projectId, editing, detail])
  async function action(operation: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    clearNotice()
    try {
      await operation()
    } catch (e) {
      reportError(e, 'Couldn’t update memory. Try again.')
    } finally {
      setBusy(false)
    }
  }
  const reload = async () => {
    await loadProjects()
    setRefresh((v) => v + 1)
  }
  const resetView = () => {
    setDetail(null)
    setEditing(false)
    setQuery('')
    setKind('')
    setOffset(0)
    setResults({ items: [], total: 0 })
    setShowHistory(false)
    clearNotice()
  }
  const addProject = () =>
    action(async () => {
      const p = await window.buddy.memory.addProject()
      if (p) {
        resetView()
        await reload()
        setProjectId(p.id)
      }
    })
  const open = (id: string) =>
    action(async () => {
      setDetail(await window.buddy.memory.read({ projectId, id }))
      setEditing(false)
    })
  const save = (value: MemorySave) =>
    action(async () => {
      const saved = await window.buddy.memory.save(value)
      setEditing(false)
      setDetail(await window.buddy.memory.read({ projectId, id: saved.id }))
      await reload()
    })
  const confirmAction = () =>
    action(async () => {
      if (confirm === 'forget' && detail) {
        await window.buddy.memory.forget({ projectId, id: detail.id })
        setDetail(null)
      }
      if (confirm === 'project') {
        await window.buddy.memory.removeProject(projectId)
        resetView()
      }
      if (confirm === 'capture') await window.buddy.memory.configure({ projectId, capture: true })
      if (confirm === 'global') await window.buddy.memory.revokeAgentAccess('all')
      if (confirm === 'revoke') await window.buddy.memory.revokeAgentAccess(projectId)
      setConfirm(null)
      await reload()
    })
  return (
    <>
      <PageHeading title="Memory" subtitle="Keep useful context for the next session.">
        <Button
          size="sm"
          variant="outline"
          disabled={busy || editing}
          onClick={() => void addProject()}
        >
          <FolderPlus /> Add project
        </Button>
      </PageHeading>
      <Notice className="mb-4" message={notice} />
      {loaded && (
        <MemoryAgentAccess
          active={globalAccess}
          busy={busy}
          onRevoke={() => setConfirm('global')}
          onCopy={() =>
            void action(async () => {
              try {
                await window.buddy.memory.copyAgentConfig('all')
              } finally {
                await reload()
              }
              setNotice({
                error: false,
                text: 'Configuration copied. Add it to your agent’s MCP settings.',
              })
            })
          }
        />
      )}
      {!loaded ? (
        <p role="status" className="text-sm text-muted-foreground">
          Opening memory…
        </p>
      ) : projects.length === 0 ? (
        <section className="empty-stage" aria-labelledby="memory-empty">
          <BookOpen className="mx-auto mb-5 text-muted-foreground" size={32} />
          <h2 id="memory-empty" className="text-xl font-semibold">
            Give your next session a head start
          </h2>
          <p className="mx-auto mt-3 max-w-sm text-sm leading-6 text-muted-foreground">
            Choose a project to save decisions, conventions and unfinished work. Automatic capture
            starts off.
          </p>
          <Button className="mt-6" disabled={busy} onClick={() => void addProject()}>
            Choose a project <ArrowRight />
          </Button>
          <p className="mt-4 text-xs text-muted-foreground">
            Stored on this Mac. Keyword search works without a model.
          </p>
        </section>
      ) : (
        <>
          <div className="mb-4 flex flex-wrap items-start gap-3">
            <label className="min-w-0 flex-1">
              <span className="sr-only">Project</span>
              <Select
                className="max-w-full text-sm"
                title={project?.root}
                value={projectId}
                disabled={busy || editing}
                onChange={(e) => {
                  resetView()
                  setProjectId(e.target.value)
                }}
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {projects.filter((other) => other.name === p.name).length > 1
                      ? `${p.name} — ${p.root}`
                      : p.name}
                  </option>
                ))}
              </Select>
              <span className="mt-2 block break-all text-xs text-muted-foreground">
                {project?.root}
              </span>
            </label>
            {!editing && !detail && (
              <Button size="sm" disabled={busy} onClick={() => setEditing(true)}>
                <Plus /> Save memory
              </Button>
            )}
          </div>
          {editing ? (
            <MemoryEditor
              key={detail?.id ?? 'new'}
              projectId={projectId}
              value={detail}
              busy={busy}
              onSave={(value) => void save(value)}
              onCancel={() => setEditing(false)}
            />
          ) : detail ? (
            <MemoryEntryView
              value={detail}
              busy={busy}
              onEdit={() => setEditing(true)}
              onForget={() => setConfirm('forget')}
              onBack={() => {
                setDetail(null)
                setRefresh((v) => v + 1)
              }}
            />
          ) : (
            <>
              {project && (
                <MemoryProjectControls
                  key={project.id}
                  project={project}
                  busy={busy}
                  onCapture={(enabled) => {
                    if (enabled) setConfirm('capture')
                    else
                      void action(async () => {
                        await window.buddy.memory.configure({ projectId, capture: false })
                        await reload()
                      })
                  }}
                  onRetention={(retentionDays) =>
                    void action(async () => {
                      await window.buddy.memory.configure({ projectId, retentionDays })
                      await reload()
                    })
                  }
                  onRevoke={() => setConfirm('revoke')}
                  onForget={() => setConfirm('project')}
                />
              )}
              {showFilters && (
                <div className="mb-4 flex flex-wrap gap-3">
                  <label className="relative min-w-[180px] flex-1">
                    <span className="sr-only">Search project memory</span>
                    <Search
                      size={16}
                      aria-hidden="true"
                      className="absolute left-3 top-3 text-muted-foreground"
                    />
                    <input
                      type="search"
                      maxLength={500}
                      className={`${field} pl-9`}
                      value={query}
                      onChange={(e) => {
                        setQuery(e.target.value)
                        setOffset(0)
                      }}
                      placeholder="Search this project"
                    />
                  </label>
                  <Select
                    aria-label="Memory type"
                    value={kind}
                    onChange={(e) => {
                      setKind(e.target.value as MemoryKind | '')
                      setOffset(0)
                    }}
                  >
                    <option value="">All types</option>
                    {MEMORY_KINDS.map((k) => (
                      <option key={k} value={k}>
                        {labels[k]}
                      </option>
                    ))}
                  </Select>
                </div>
              )}
              <div className="mb-3 flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground">
                <p role="status">
                  {searching
                    ? 'Searching…'
                    : `${results.total} ${results.total === 1 ? 'memory' : 'memories'}`}
                </p>
                <div className="ml-auto flex items-center gap-4">
                  {showFilters && (
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={showHistory}
                        onChange={(e) => {
                          setShowHistory(e.target.checked)
                          setOffset(0)
                        }}
                      />{' '}
                      Include superseded
                    </label>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy || searching}
                    aria-label="Refresh memory"
                    onClick={() => void action(reload)}
                  >
                    <RefreshCw /> Refresh
                  </Button>
                </div>
              </div>
              <div
                aria-busy={searching}
                className={
                  results.items.length ? 'divide-y divide-border border-t border-border' : ''
                }
              >
                {results.items.map((entry) => (
                  <button
                    key={entry.id}
                    data-memory-id={entry.id}
                    disabled={busy || searching}
                    className="flex w-full items-start justify-between gap-4 px-2 py-4 text-left hover:bg-accent disabled:opacity-60"
                    onClick={() => void open(entry.id)}
                  >
                    <span className="min-w-0">
                      <span className="block break-words text-sm font-medium">{entry.title}</span>
                      <span className="mt-1 block line-clamp-2 break-words text-xs leading-5 text-muted-foreground">
                        {entry.body}
                      </span>
                      <span className="mt-2 block text-xs text-muted-foreground">
                        {labels[entry.kind]} ·{' '}
                        {entry.confirmed ? 'Confirmed by you' : 'Unconfirmed'} ·{' '}
                        {date(entry.updatedAt)}
                        {entry.superseded ? ' · Superseded' : ''}
                      </span>
                    </span>
                    <ArrowRight className="mt-1 shrink-0 text-muted-foreground" size={15} />
                  </button>
                ))}
                {!searching && results.items.length === 0 && (
                  <div className="px-4 py-10 text-center">
                    <h2 className="text-base font-medium">
                      {query || kind || project?.count
                        ? 'No matching memories'
                        : project?.capture
                          ? 'Ready for your first agent note'
                          : 'Save context for the next session'}
                    </h2>
                    <p className="mx-auto mt-2 max-w-sm text-sm leading-6 text-muted-foreground">
                      {query || kind || project?.count
                        ? 'Try another search or include superseded memories.'
                        : project?.capture
                          ? 'When a connected agent identifies a lasting decision, its note will appear here.'
                          : 'Save a decision yourself, or enable agent notes above.'}
                    </p>
                    {(query || kind) && (
                      <Button
                        className="mt-4"
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setQuery('')
                          setKind('')
                          setOffset(0)
                        }}
                      >
                        Clear filters
                      </Button>
                    )}
                  </div>
                )}
              </div>
              {results.total > 20 && (
                <nav aria-label="Memory pages" className="mt-4 flex items-center justify-between">
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || searching || offset === 0}
                    onClick={() => setOffset(Math.max(0, offset - 20))}
                  >
                    Previous
                  </Button>
                  <span className="text-xs text-muted-foreground">
                    Page {Math.floor(offset / 20) + 1} of {Math.ceil(results.total / 20)}
                  </span>
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || searching || offset + 20 >= results.total}
                    onClick={() => setOffset(offset + 20)}
                  >
                    Next
                  </Button>
                </nav>
              )}
            </>
          )}
        </>
      )}
      {confirm && (
        <ConfirmDialog
          title={
            confirm === 'capture'
              ? 'Ask agents what to remember?'
              : confirm === 'project'
                ? 'Forget this project’s memory?'
                : confirm === 'global' || confirm === 'revoke'
                  ? 'Revoke agent access?'
                  : 'Forget this memory?'
          }
          action={
            confirm === 'capture'
              ? 'Enable capture'
              : confirm === 'global' || confirm === 'revoke'
                ? 'Revoke access'
                : 'Forget'
          }
          pending={busy}
          actionVariant={confirm === 'capture' ? 'default' : 'danger'}
          onCancel={() => setConfirm(null)}
          onConfirm={() => void confirmAction()}
        >
          {confirm === 'capture'
            ? `Adds a reminder to Claude Code and Codex prompts in ${project?.name ?? 'this project'} and its subfolders. Buddy saves marked notes locally. Agents with MCP access can read them before you confirm them. Install or update the observers in Integrations.`
            : confirm === 'project'
              ? 'Deletes memories and sources for this project and stops capture. Saved workflow prompts and results, agent conversations and backups remain. Reconnect saved workflows to a project before running them again.'
              : confirm === 'global'
                ? 'Disconnects the all-project MCP connection. Older project-only connections remain active until revoked separately.'
                : confirm === 'revoke'
                  ? 'Disconnects the older project-only connection. All-project access is separate.'
                  : 'Deletes this memory and its stored source. Workflow history and agent conversations keep their copies.'}
        </ConfirmDialog>
      )}
    </>
  )
}
