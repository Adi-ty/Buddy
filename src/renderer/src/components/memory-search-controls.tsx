import { useEffect, useRef, useState } from 'react'
import type { MemorySearchStatus } from '@shared/memory'
import { Button } from './ui/button'

export function MemorySearchControls() {
  const [status, setStatus] = useState<MemorySearchStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [statusFailed, setStatusFailed] = useState(false)
  const generation = useRef(0)
  useEffect(() => {
    let live = true
    let timer: ReturnType<typeof setTimeout>
    const refresh = async () => {
      const current = generation.current
      try {
        const value = await window.buddy.memory.searchStatus()
        if (live && current === generation.current) {
          setStatus(value)
          setStatusFailed(false)
        }
      } catch {
        if (live && current === generation.current) setStatusFailed(true)
      } finally {
        if (live) timer = setTimeout(() => void refresh(), 2000)
      }
    }
    void refresh()
    return () => {
      live = false
      generation.current++
      clearTimeout(timer)
    }
  }, [])
  const configure = async (enabled: boolean) => {
    const current = ++generation.current
    setBusy(true)
    setError('')
    try {
      await window.buddy.memory.configureSearch(enabled)
      const value = await window.buddy.memory.searchStatus()
      if (current === generation.current) {
        setStatus(value)
        setStatusFailed(false)
      }
    } catch {
      if (current === generation.current) setError('Couldn’t change search settings. Try again.')
    } finally {
      if (current === generation.current) setBusy(false)
    }
  }
  const working = status && ['downloading', 'loading'].includes(status.phase)
  const message = !status
    ? 'Checking search settings…'
    : status.phase === 'off'
      ? 'Optional 35 MB download for English memories. Runs locally for all projects.'
      : status.phase === 'downloading'
        ? `Downloading search model · ${status.progress}%`
        : status.phase === 'loading'
          ? 'Preparing local search…'
          : status.phase === 'indexing' ||
              (status.phase === 'ready' && status.indexed < status.total)
            ? `Preparing memories · ${status.indexed} of ${status.total}. Keyword search is available.`
            : status.phase === 'ready'
              ? 'On for all projects. Search stays on this Mac.'
              : status.phase === 'unavailable'
                ? status.reason === 'macos'
                  ? 'Search by meaning needs macOS 13.3 or later. Keyword search is available.'
                  : 'This build can use keyword search. Semantic search is unavailable.'
                : 'Couldn’t prepare semantic search. Keyword search still works.'
  return (
    <section
      aria-label="Search by meaning"
      className="mb-5 flex flex-wrap items-center justify-between gap-3"
    >
      <div className="min-w-0 flex-1 basis-64">
        <h2 className="text-sm font-medium">Search by meaning</h2>
        <p role="status" className="mt-1 max-w-prose text-xs leading-5 text-muted-foreground">
          {message}
        </p>
        {(error || statusFailed) && (
          <p role="alert" className="mt-1 text-xs text-danger">
            {error || 'Search settings are unavailable. Reopen Memory to try again.'}
          </p>
        )}
      </div>
      {status && (
        <div className="flex shrink-0 gap-2">
          {status.phase !== 'unavailable' && (!status.enabled || status.phase === 'error') && (
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void configure(true)}
            >
              {status.phase === 'error' ? 'Retry' : 'Download & enable'}
            </Button>
          )}
          {status.enabled && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void configure(false)}>
              {working ? 'Cancel' : 'Turn off'}
            </Button>
          )}
        </div>
      )}
    </section>
  )
}
