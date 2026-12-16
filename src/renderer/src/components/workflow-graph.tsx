import type { ReactNode } from 'react'
import { Repeat2, Link2, Unlink2 } from 'lucide-react'
import { graphFor } from '@shared/workflow-graph'
import type { WorkflowStep } from '@shared/workflows'
import { Select } from './ui/select'

type Graph = ReturnType<typeof graphFor>
interface GraphProps {
  graph: Graph
  steps: WorkflowStep[]
  selected: number
  toggle?: (index: number) => void
}
export function WorkflowCanvas({
  graph,
  steps,
  selected,
  card,
  select,
  toggle,
}: GraphProps & {
  card: (step: WorkflowStep, index: number) => ReactNode
  select: (index: number) => void
}) {
  const columns = Array.from({ length: Math.max(...graph.layers) + 1 }, (_, col) =>
    graph.order.filter((i) => graph.layers[i] === col),
  )
  const rows = Math.max(...columns.map((c) => c.length))
  const width = columns.length * 272 - 76
  const height = rows * 224 - 32
  const positions = graph.layers.map((layer, i) => {
    const column = columns[layer]!
    return { x: layer * 272, y: ((rows - column.length) / 2 + column.indexOf(i)) * 224 }
  })
  const loops = [...graph.loops]
  const total = height + loops.length * 48
  return (
    <div
      className="flex min-h-80 flex-1 items-start overflow-auto p-6"
      style={{ maxHeight: '65vh' }}
    >
      <div className="relative m-auto shrink-0" style={{ width, height: total }}>
        <svg
          aria-hidden
          width={width}
          height={total}
          className="pointer-events-none absolute overflow-visible"
        >
          <defs>
            <marker
              id="workflow-arrow"
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="6"
              markerHeight="6"
              orient="auto-start-reverse"
            >
              <path d="M0 0 L10 5 L0 10 Z" fill="context-stroke" />
            </marker>
          </defs>
          {graph.parents.flatMap((refs, i) =>
            refs.map((j) => {
              const a = positions[j]!,
                b = positions[i]!
              const x = a.x + 196,
                y = a.y + 96,
                end = b.y + 96
              const d =
                b.x - x > 100
                  ? `M${x} ${y} h24 V${height + 8} H${b.x - 24} V${end} H${b.x}`
                  : `M${x} ${y} C${x + 46} ${y} ${b.x - 46} ${end} ${b.x} ${end}`
              return (
                <path
                  key={i + '-' + j}
                  d={d}
                  stroke={
                    i === selected || j === selected ? 'var(--primary)' : 'var(--muted-foreground)'
                  }
                  strokeWidth={1.6}
                  fill="none"
                  markerEnd="url(#workflow-arrow)"
                />
              )
            }),
          )}
          {loops.map(([i, { target }], lane) => {
            const a = positions[i]!,
              b = positions[target]!,
              y = height + 30 + lane * 48
            return (
              <path
                key={i}
                d={`M${a.x + 196} ${a.y + 132} h12 V${y} H${b.x - 12} V${b.y + 132} h12`}
                fill="none"
                stroke="var(--working)"
                strokeWidth="1.6"
                strokeDasharray="5 4"
                markerEnd="url(#workflow-arrow)"
              />
            )
          })}
        </svg>
        <ol>
          {steps.map((step, i) => (
            <li
              key={i}
              className="absolute"
              style={{ left: positions[i]!.x, top: positions[i]!.y }}
            >
              {card(step, i)}
              {toggle && i !== selected && !graph.ancestors[i]!.has(selected) && (
                <button
                  onClick={() => toggle(i)}
                  className="absolute top-8 -right-3 flex size-6 items-center justify-center rounded-full border border-border bg-card text-muted-foreground hover:border-primary hover:text-primary"
                  title={
                    (graph.parents[selected]!.includes(i) ? 'Disconnect' : 'Connect') +
                    ' step ' +
                    (i + 1) +
                    ' → ' +
                    (selected + 1)
                  }
                >
                  {graph.parents[selected]!.includes(i) ? (
                    <Unlink2 size={13} />
                  ) : (
                    <Link2 size={13} />
                  )}
                </button>
              )}
            </li>
          ))}
        </ol>
        {loops.map(([i, { target }], lane) => (
          <button
            key={i}
            onClick={() => select(i)}
            className="absolute flex -translate-x-1/2 items-center gap-1 rounded-lg border border-border bg-card px-3 py-1.5 text-[11px] whitespace-nowrap text-working"
            style={{
              left: (positions[i]!.x + positions[target]!.x) / 2 + 98,
              top: height + 15 + lane * 48,
            }}
          >
            <Repeat2 size={13} />
            {steps[i]!.repeat ? 'Repeat' : 'Findings'} · {i + 1} → {target + 1} · ×
            {steps[i]!.retries}
          </button>
        ))}
      </div>
    </div>
  )
}

export function Connections({
  graph,
  steps,
  selected: i,
  update,
  toggle,
}: GraphProps & { update: (changes: Partial<WorkflowStep>) => void }) {
  const step = steps[i]!
  const refs = graph.parents[i]!
  const ancestors = [...graph.ancestors[i]!]
  const destination = step.returnTo ?? refs[0]
  const label = (j: number) => j + 1 + ' · ' + (steps[j]!.name || 'Step ' + (j + 1))
  return (
    <div className="space-y-2 border-t border-border pt-4">
      <p className="font-medium">Wait for</p>
      <div className="max-h-32 space-y-1 overflow-y-auto">
        {steps.map((_, j) =>
          i === j ? null : (
            <label key={j} className="flex items-center gap-2 py-1">
              <input
                type="checkbox"
                aria-label={'Wait for step ' + (j + 1)}
                disabled={graph.ancestors[j]!.has(i)}
                checked={refs.includes(j)}
                onChange={() => toggle?.(j)}
              />
              <span className="truncate">{label(j)}</span>
            </label>
          ),
        )}
      </div>
      <p className="leading-5 text-muted-foreground">
        {refs.length
          ? 'Receives all checked replies. Clear all to start independently.'
          : 'Starts independently with other unconnected sessions.'}
      </p>
      {!!refs.length && (
        <>
          <label className="block pt-2">
            Loop
            <Select
              aria-label="Loop type"
              className="mt-2 w-full"
              value={!step.retries ? 'none' : step.repeat ? 'repeat' : 'review'}
              onChange={(e) =>
                update({
                  repeat: e.target.value === 'repeat',
                  retries: e.target.value === 'none' ? 0 : step.retries || 2,
                  returnTo: destination,
                })
              }
            >
              <option value="none">No loop</option>
              <option value="review">On review findings</option>
              <option value="repeat">Repeat a fixed number of times</option>
            </Select>
          </label>
          {!!step.retries && (
            <>
              <label className="block">
                Return to
                <Select
                  aria-label="Loop destination"
                  className="mt-2 w-full"
                  value={ancestors.includes(destination!) ? destination : ''}
                  onChange={(e) => update({ returnTo: Number(e.target.value) })}
                >
                  <option value="" disabled>
                    Choose an upstream step
                  </option>
                  {ancestors.map((j) => (
                    <option key={j} value={j}>
                      {label(j)}
                    </option>
                  ))}
                </Select>
              </label>
              <Select
                aria-label="Review retries"
                className="w-full"
                value={step.retries}
                onChange={(e) => update({ retries: Number(e.target.value) })}
              >
                {[1, 2, 3, 4, 5].map((n) => (
                  <option key={n} value={n}>
                    {step.repeat ? 'Repeat ' : 'Retry up to '}
                    {n} {n === 1 ? 'time' : 'times'}
                  </option>
                ))}
              </Select>
              <p className="leading-5 text-muted-foreground">
                {step.repeat
                  ? 'Sends this result back and repeats all steps on the return path.'
                  : 'Findings go back for fixes. Approval continues the run. Unclear or unresolved reviews pause it.'}
              </p>
            </>
          )}
        </>
      )}
    </div>
  )
}
