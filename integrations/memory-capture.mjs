import { realpathSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { connect } from 'node:net'
import { createHash } from 'node:crypto'

// This is intentionally separate from observation metadata. Nothing is sent
// unless a locally enabled project has a current capture grant. No transcripts,
// tool input/output, prompts, or subagent content are collected.
export function memoryCapture(harness, hook, grants, at = Date.now()) {
  if (harness !== 'claude-code' || hook.hook_event_name !== 'Stop' || hook.agent_id) return null
  const body = hook.last_assistant_message
  if (typeof body !== 'string' || !body.trim() || body.length > 24000) return null
  // Conservative exclusion, not a guarantee of secret detection. Never log a
  // skipped payload. User-authored notes remain an explicit local action.
  if (
    /-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:api[_-]?key|access[_-]?token|password|secret)\s*[:=]\s*["']?\S{6,}|\b(?:sk-|ghp_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{10,}/i.test(
      body,
    )
  )
    return null
  if (!Array.isArray(grants) || typeof hook.session_id !== 'string' || hook.session_id.length > 128)
    return null
  let cwd
  try {
    cwd = realpathSync(hook.cwd)
  } catch {
    return null
  }
  const grant = grants
    .filter((g) => {
      if (!g || typeof g.root !== 'string') return false
      const child = relative(g.root, cwd)
      return child === '' || (!isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`))
    })
    .sort((a, b) => b.root.length - a.root.length)[0]
  if (
    !grant ||
    typeof grant.token !== 'string' ||
    !/^[a-f0-9]{64}$/.test(grant.token) ||
    at < grant.since
  )
    return null
  return {
    projectId: grant.projectId,
    token: grant.token,
    cwd,
    harness,
    event: 'Stop',
    sessionId: hook.session_id,
    eventId: createHash('sha256')
      .update(JSON.stringify([hook.session_id, body.trim()]))
      .digest('hex'),
    at,
    title: 'Claude session handoff',
    body: body.trim(),
  }
}

export function captureMemory(configPath, harness, hook, at) {
  return new Promise((resolve) => {
    let socket
    const done = () => {
      clearTimeout(timer)
      socket?.destroy()
      resolve()
    }
    const timer = setTimeout(done, 100)
    try {
      const config = JSON.parse(
        readFileSync(join(dirname(configPath), 'memory-connection.json'), 'utf8'),
      )
      const value = memoryCapture(harness, hook, config.grants, at)
      if (!value || typeof config.socket !== 'string') return done()
      socket = connect(config.socket)
      socket.once('error', done)
      socket.once('data', done)
      socket.once('close', done)
      socket.once('connect', () =>
        socket.end(JSON.stringify({ operation: 'capture', value }) + '\n'),
      )
    } catch {
      done()
    }
  })
}
