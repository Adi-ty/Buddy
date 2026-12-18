import { CompanionHandle } from './companion-handle'
import { harnessFor } from '@/lib/harness'
import { useEffect, useEffectEvent, useState } from 'react'
import { ArrowUpRight, ChevronDown, ChevronUp } from 'lucide-react'
import {
  companionRecords,
  companionSignal,
  sessionNotification,
  signalRevision,
  sessionLastTool,
} from '@shared/sessions'
import { useBuddySnapshot } from '@/lib/use-buddy-snapshot'
import { useSessionClock } from '@/lib/use-session-clock'
import { SessionAvatar } from './session-avatar'
import { SessionRow } from './session-row'
import { SignalBoundary } from './ui/signal-boundary'
import { Button } from './ui/button'
import { cn } from '@/lib/utils'
import { useNotice } from '@/lib/use-notice'
import { Notice } from './ui/notice'
import { familyInputSession, sessionFamilies } from '@shared/session-families'
import { SubagentList } from './subagent-list'
import type { BuddySnapshot } from '@shared/contracts'
import { SessionRequests } from './session-requests'

export function OverlayView() {
  const { snapshot, failed } = useBuddySnapshot()
  useEffect(() => {
    document.documentElement.classList.add('overlay-window')
    return () => document.documentElement.classList.remove('overlay-window')
  }, [])
  return failed ? (
    <div className="overlay-surface p-3 text-xs" role="alert">
      The companion couldn’t reconnect. Open Buddy from its menu to retry.
    </div>
  ) : snapshot ? (
    <OverlaySessions snapshot={snapshot} />
  ) : null
}

export function OverlaySessions({ snapshot }: { snapshot: BuddySnapshot }) {
  const now = useSessionClock(snapshot.sessions, snapshot.overlay.expanded)
  const { notice, setNotice, reportError } = useNotice()
  const [selection, setSelection] = useState<{
    familyId: string
    sessionId: string
  } | null>(null)
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const details = (event.target as HTMLElement).closest(
        'details[open]',
      ) as HTMLDetailsElement | null
      if (details) {
        details.open = false
        details.querySelector('summary')?.focus()
      } else if (selection) setSelection(null)
      else {
        void window.buddy.setOverlayExpanded(false).catch(() =>
          setNotice({
            error: true,
            text: 'Couldn’t collapse the companion. Try its collapse button.',
          }),
        )
      }
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [selection, setNotice])
  const families = sessionFamilies(
    companionRecords(
      snapshot.sessions,
      now,
      [...snapshot.sessions, ...snapshot.history],
      snapshot.overlay.completionHoldIds,
    ),
    [...snapshot.sessions, ...snapshot.history],
    now,
  )
  const sessions = families.map((family) => family.summary)
  const expanded = snapshot.overlay.expanded
  const owners = new Map(
    families.flatMap((family) =>
      family.members.map((member) => [member.id, family.root.id] as const),
    ),
  )
  const requests = (snapshot.requests ?? [])
    .filter((request) => owners.has(request.sessionId))
    .sort((a, b) => a.createdAt - b.createdAt)
  const next = requests[0]
  const familyId = next && owners.get(next.sessionId)
  const showNextRequest = useEffectEvent(() => {
    if (!expanded || !familyId || !next) return
    // Keep the current answer intact when another session asks for input.
    if (requests.some((request) => request.sessionId === selection?.sessionId)) return
    setSelection({ familyId, sessionId: next.sessionId })
  })
  const requestIds = JSON.stringify(requests.map((request) => request.id))
  useEffect(() => {
    showNextRequest()
  }, [expanded, familyId, requestIds])
  const subagents = snapshot.sessions.filter((session) => session.parentId).length
  if (!sessions.length) return null
  const attention = sessions.filter((session) => session.status === 'needs-attention')
  const signal = companionSignal(sessions, now)
  const finished = sessions.filter(
    (session) => sessionNotification(session, now) === 'success',
  ).length
  const errors = sessions.filter((session) => session.status === 'error').length
  const working = sessions.filter((session) => session.status === 'working').length
  const invoke = (action: Promise<void>) => {
    setNotice(null)
    void action.catch(() =>
      setNotice({ error: true, text: 'Couldn’t open. Try again from Buddy’s menu.' }),
    )
  }
  const summary = attention.length
    ? `${attention.length} waiting for you`
    : errors
      ? `${errors} ${errors === 1 ? 'error' : 'errors'}`
      : finished
        ? `${finished} finished${working ? ` · ${working} working` : ''}`
        : working
          ? `${working} working`
          : 'All quiet'
  const signalColor =
    signal === 'attention'
      ? 'text-attention'
      : signal === 'error'
        ? 'text-error'
        : signal === 'success'
          ? 'text-success'
          : 'text-muted-foreground'
  return (
    <SignalBoundary
      signal={signal}
      revision={signalRevision(sessions, signal, now)}
      className="overlay-surface"
    >
      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {summary}
      </span>
      {expanded ? (
        <>
          <header className="flex h-14 shrink-0 items-center gap-2 border-b border-border px-3">
            <CompanionHandle
              className="flex-1"
              onError={(error) => reportError(error, 'Couldn’t move the companion. Try again.')}
            >
              <span className="min-w-0">
                <span className="block truncate text-sm font-semibold">
                  {sessions.length} {sessions.length === 1 ? 'session' : 'sessions'}
                  {subagents > 0 && ` · ${subagents} ${subagents === 1 ? 'subagent' : 'subagents'}`}
                </span>
                <span className={cn('mt-0.5 block text-[11px]', signalColor)}>{summary}</span>
              </span>
            </CompanionHandle>
            <Button
              variant="ghost"
              size="icon"
              aria-label="Collapse sessions"
              onClick={() => invoke(window.buddy.setOverlayExpanded(false))}
            >
              <ChevronUp />
            </Button>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto p-3">
            <div className="space-y-2">
              {families.map((family) => {
                const session = family.root
                const selected =
                  selection?.familyId === session.id
                    ? ([session, ...family.descendants].find(
                        (item) => item.id === selection.sessionId,
                      ) ?? familyInputSession(family, snapshot.requests))
                    : undefined
                return (
                  <SessionRow
                    key={session.id}
                    session={session}
                    harness={harnessFor(snapshot, session.harness)}
                    selected={Boolean(selected)}
                    summary={family.summary}
                    subagentCount={family.descendants.length}
                    subagentFailureCount={
                      family.descendants.filter((item) => item.status === 'error').length
                    }
                    compact
                    expandable
                    now={now}
                    onSelect={() =>
                      setSelection(
                        selected
                          ? null
                          : {
                              familyId: session.id,
                              sessionId: familyInputSession(family, requests).id,
                            },
                      )
                    }
                  >
                    {selected && (
                      <>
                        {selected.id !== session.id && (
                          <p className="mt-2 truncate font-medium" title={selected.name}>
                            {selected.name}
                          </p>
                        )}
                        <SessionRequests session={selected} snapshot={snapshot} overlay />
                        <p className="mt-3 break-all text-muted-foreground">
                          {selected.cwd ?? selected.project}
                        </p>
                        <p className="mt-1.5">
                          {sessionLastTool(selected)
                            ? `Last tool: ${sessionLastTool(selected)}`
                            : 'No tool activity yet'}
                        </p>
                        <SubagentList
                          root={session}
                          sessions={family.descendants}
                          snapshot={snapshot}
                          selectedId={selected.id}
                          onSelect={(id) => setSelection({ familyId: session.id, sessionId: id })}
                          now={now}
                          collapsible
                        />
                      </>
                    )}
                  </SessionRow>
                )
              })}
            </div>
          </div>
          <footer className="flex h-11 shrink-0 items-center justify-between gap-2 border-t border-border px-3">
            {notice ? (
              <Notice message={notice} className="border-0 bg-transparent p-0 text-[11px]" />
            ) : (
              <span className="text-[11px] text-muted-foreground">
                {snapshot.overlay.shortcutAvailable ? '⌘⇧Space for details' : 'Live agent activity'}
              </span>
            )}
            <Button variant="ghost" size="sm" onClick={() => invoke(window.buddy.openDashboard())}>
              Dashboard <ArrowUpRight />
            </Button>
          </footer>
        </>
      ) : (
        <div className="overlay-compact">
          <CompanionHandle
            className="min-w-0 flex-1"
            onError={(error) => reportError(error, 'Couldn’t move the companion. Try again.')}
          >
            <span className="flex shrink-0 items-center -space-x-1.5">
              {sessions.slice(0, 2).map((session) => (
                <span
                  key={session.id}
                  className="relative rounded-lg bg-background ring-2 ring-background"
                  title={session.name}
                  role="img"
                  aria-label={`${session.name} · ${session.project}`}
                >
                  <SessionAvatar
                    avatar={session}
                    harness={harnessFor(snapshot, session.harness)}
                    className="size-8"
                    compactBadge
                  />
                  {sessionNotification(session, now) && (
                    <span
                      className={`avatar-signal avatar-signal-${sessionNotification(session, now)}`}
                      aria-hidden="true"
                    >
                      {session.status === 'completed' ? '✓' : '!'}
                    </span>
                  )}
                </span>
              ))}
              {sessions.length > 2 && (
                <span className="pl-3 text-xs text-muted-foreground">+{sessions.length - 2}</span>
              )}
            </span>
            <span className="min-w-0 flex-1 text-left text-[11px]">
              <span
                className={cn('block truncate font-medium', signalColor)}
                title={families[0]!.root.name}
              >
                {families[0]!.root.name}
              </span>
              <span className="mt-0.5 block truncate text-[10px] text-muted-foreground">
                {harnessFor(snapshot, families[0]!.root.harness).name} ·{' '}
                {sessions.length > 1 ? `${sessions.length} sessions · ` : ''}
                {summary}
              </span>
            </span>
          </CompanionHandle>
          <Button
            variant="ghost"
            size="icon"
            className="size-8 shrink-0"
            onClick={() => invoke(window.buddy.setOverlayExpanded(true))}
            aria-label={`Expand ${sessions.length} sessions${attention.length ? `, ${attention.length} need attention` : ''}`}
            aria-expanded={false}
            title="Show sessions"
          >
            <ChevronDown size={14} />
          </Button>
        </div>
      )}
    </SignalBoundary>
  )
}
