import { realpathSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { connect } from 'node:net'
import { createHash } from 'node:crypto'

export const memoryInstruction =
  'Before finishing, ask yourself whether this work settled a durable project decision, constraint or gotcha that a teammate cannot infer from the code. Only if so, end your answer with one line "BUDDY_MEMORY: <fact and why>" (max 600 characters). Omit secrets, personal data, routine progress and transient details. Otherwise add nothing.'

export function sensitive(text) {
  return /-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:api[_-]?key|(?:access|refresh|auth)[_-]?token|password|secret)["']?[ \t]*[:=][ \t]*["']?[^\s"']{6,}|\bBearer[ \t]+[\w.~+/-]{8,}|\b\w+:\/\/[^\s/:@]+:[^\s/@]+@|\b(?:sk-|ghp_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{10,}/i.test(
    text,
  )
}

export function selectedNote(reply) {
  if (typeof reply !== 'string' || reply.length > 24000) return null
  const note = /^BUDDY_MEMORY:[ \t]+(.{1,600})$/
    .exec(reply.trim().split(/\r?\n/).at(-1))?.[1]
    ?.trim()
  return note && !sensitive(note) && !/^(none|n\/a|null|nothing|skip)\.?$/i.test(note) ? note : null
}

function scope(harness, hook, grants, at) {
  if (
    !['claude-code', 'codex'].includes(harness) ||
    hook.agent_id ||
    hook.parent_session_id ||
    process.env.BUDDY_WORKFLOW === '1'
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
  return { grant, cwd }
}

export function memoryCapture(harness, hook, grants, at = Date.now()) {
  if (hook.hook_event_name !== 'Stop') return null
  const body = selectedNote(hook.last_assistant_message)
  const match = scope(harness, hook, grants, at)
  if (!body || !match) return null
  const { grant, cwd } = match
  return {
    selected: true,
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
    title: body.slice(0, 100),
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
      if (hook.hook_event_name === 'UserPromptSubmit' && scope(harness, hook, config.grants, at)) {
        clearTimeout(timer)
        return resolve({
          hookSpecificOutput: {
            hookEventName: 'UserPromptSubmit',
            additionalContext: memoryInstruction,
          },
        })
      }
      const value = memoryCapture(harness, hook, config.grants, at)
      if (!value || typeof config.socket !== 'string' || !isAbsolute(config.socket)) return done()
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
