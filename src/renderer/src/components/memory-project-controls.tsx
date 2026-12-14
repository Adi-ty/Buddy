import { useId, useState } from 'react'
import { Copy, Plug, Settings } from 'lucide-react'
import type { MemoryProject } from '@shared/memory'
import { Button } from './ui/button'
import { Select } from './ui/select'

export function MemoryProjectControls({
  project,
  busy,
  onCapture,
  onRetention,
  onCopy,
  onRevoke,
  onForget,
}: {
  project: MemoryProject
  busy: boolean
  onCapture: (enabled: boolean) => void
  onRetention: (days: number) => void
  onCopy: () => void
  onRevoke: () => void
  onForget: () => void
}) {
  const [panel, setPanel] = useState<'agent' | 'settings' | null>(null)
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
              ? 'Claude Code and Codex can suggest one short note per turn. Review it here.'
              : 'Off for this project. Enable to collect selected notes from Claude Code and Codex.'}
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
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={panel === 'agent'}
          aria-controls={`${id}-agent`}
          onClick={() => setPanel(panel === 'agent' ? null : 'agent')}
        >
          <Plug /> Use in your agent
        </Button>
        {project.agentAccess && (
          <span className="text-xs text-muted-foreground">Read access allowed</span>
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
        id={`${id}-agent`}
        hidden={panel !== 'agent'}
        className="mt-4 space-y-4 border-t border-border pt-4"
      >
        <div>
          <h2 className="text-sm font-medium">Let your agent read this project’s memory</h2>
          <p className="mt-1 max-w-prose text-xs leading-5 text-muted-foreground">
            Set up once for this project. Buddy must be running when the agent retrieves memory.
          </p>
        </div>
        <ol className="list-decimal space-y-2 pl-4 text-sm leading-6">
          <li>Copy the MCP configuration generated for this Mac and project.</li>
          <li>
            Add it to your agent’s local MCP settings for this project, then restart the agent.
          </li>
          <li>Ask: “Read this project’s latest handoff from Buddy.”</li>
        </ol>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={busy} onClick={onCopy}>
            <Copy /> Copy MCP configuration
          </Button>
          {project.agentAccess && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={onRevoke}>
              Revoke agent access
            </Button>
          )}
        </div>
        <p className="max-w-prose text-xs leading-5 text-muted-foreground">
          Access is read-only, including unconfirmed handoffs. Retrieved text goes to your agent and
          its model provider. Memory is not automatically added to every conversation.
        </p>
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
              Confirmed memories stay until you forget them.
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
            Deletes saved memory and stops access for this project.
          </p>
          <Button size="sm" variant="danger" disabled={busy} onClick={onForget}>
            Forget project memory
          </Button>
        </div>
      </div>
    </section>
  )
}
