import { useId, useState } from 'react'
import { Copy, Plug, Settings } from 'lucide-react'
import type { MemoryProject } from '@shared/memory'
import { Button } from './ui/button'
import { Select } from './ui/select'

export function MemoryAgentAccess({
  active,
  busy,
  onCopy,
  onRevoke,
}: {
  active: boolean
  busy: boolean
  onCopy: () => void
  onRevoke: () => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <section aria-label="Agent memory access" className="mb-4">
      <div className="flex flex-wrap items-center gap-3">
        <Button size="sm" variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>
          <Plug /> Use in your agent
        </Button>
        {active && (
          <span className="text-xs text-muted-foreground">Read access allowed · All projects</span>
        )}
      </div>
      {open && (
        <div className="mt-3 space-y-3 rounded-2xl border border-border bg-card p-4 text-sm">
          <h2 className="font-medium">One local MCP connection for all projects</h2>
          <p className="max-w-prose text-muted-foreground">
            MCP gives agents read-only access to all current and future projects, including
            unconfirmed notes. Your agent may send retrieved text to its model provider.
          </p>
          <p className="max-w-prose">
            Copying enables access for new and previously configured agents. Add the configuration
            to each agent’s MCP settings, restart the agent and keep Buddy running. Ask it to list
            projects or search a project by name.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={busy} onClick={onCopy}>
              <Copy /> Copy MCP configuration
            </Button>
            {active && (
              <Button size="sm" variant="ghost" disabled={busy} onClick={onRevoke}>
                Revoke agent access
              </Button>
            )}
          </div>
        </div>
      )}
    </section>
  )
}

export function MemoryProjectControls({
  project,
  busy,
  onCapture,
  onRetention,
  onRevoke,
  onForget,
}: {
  project: MemoryProject
  busy: boolean
  onCapture: (enabled: boolean) => void
  onRetention: (days: number) => void
  onRevoke: () => void
  onForget: () => void
}) {
  const [panel, setPanel] = useState<'settings' | null>(null)
  const id = useId()
  return (
    <section
      aria-label="Project memory controls"
      className="mb-6 rounded-2xl border border-border bg-card p-4"
    >
      <label className="flex cursor-pointer items-center justify-between gap-4 has-disabled:cursor-default">
        <span>
          <span className="block text-sm font-medium">Ask agents what to remember</span>
          <span id={`${id}-capture`} className="mt-1 block text-xs leading-5 text-muted-foreground">
            {project.capture
              ? 'Claude Code and Codex can suggest one note per turn in this project. Review suggestions here.'
              : 'Off for Claude Code and Codex sessions here. Workflow steps can still save suggestions to their selected project.'}
          </span>
        </span>
        <span className="relative inline-flex shrink-0">
          <input
            type="checkbox"
            role="switch"
            className="peer sr-only"
            aria-label={`Ask agents what to remember for ${project.name}`}
            aria-describedby={`${id}-capture`}
            checked={project.capture}
            disabled={busy}
            onChange={(event) => onCapture(event.target.checked)}
          />
          <span
            aria-hidden="true"
            className="h-5 w-9 rounded-full border border-border bg-secondary transition-colors peer-checked:border-primary peer-checked:bg-primary peer-focus-visible:ring-2 peer-focus-visible:ring-ring peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-card peer-disabled:opacity-50"
          />
          <span
            aria-hidden="true"
            className="pointer-events-none absolute left-0.5 top-0.5 size-4 rounded-full bg-foreground/60 transition-transform peer-checked:translate-x-4 peer-checked:bg-primary-foreground peer-disabled:opacity-50"
          />
        </span>
      </label>
      <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2">
        {project.agentAccess && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={onRevoke}>
            Revoke project-only connection
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          className="ml-auto"
          aria-expanded={panel === 'settings'}
          aria-controls={`${id}-settings`}
          onClick={() => setPanel(panel === 'settings' ? null : 'settings')}
        >
          <Settings /> Project settings
        </Button>
      </div>
      <div
        id={`${id}-settings`}
        hidden={panel !== 'settings'}
        className="mt-4 space-y-5 border-t border-border pt-4"
      >
        <label className="flex flex-wrap items-center justify-between gap-3 text-sm">
          <span>
            <span className="block font-medium">Keep unconfirmed handoffs</span>
            <span className="mt-1 block text-xs text-muted-foreground">
              Confirm a note to keep it and make it available for automatic workflow recall.
            </span>
          </span>
          <Select
            aria-label="Keep unconfirmed handoffs"
            value={project.retentionDays}
            disabled={busy}
            onChange={(event) => onRetention(Number(event.target.value))}
          >
            {[7, 30, 90].map((days) => (
              <option key={days} value={days}>
                {days} days
              </option>
            ))}
          </Select>
        </label>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground">
            Deletes project memory. Workflow history stays on this Mac.
          </p>
          <Button size="sm" variant="danger" disabled={busy} onClick={onForget}>
            Forget project memory
          </Button>
        </div>
      </div>
    </section>
  )
}
