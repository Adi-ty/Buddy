import { validSession } from '../shared/workflows'
import { spawn } from 'node:child_process'
import type { HarnessId } from '../shared/harnesses'

export class WorkflowError extends Error {
  constructor(
    readonly kind: 'denied' | 'manual' | 'timeout' | 'unavailable' | 'failed' | 'cancelled',
    message: string,
  ) {
    super(message)
  }
}

export interface Turn {
  agent: HarnessId
  model?: string
  name?: string
  attempt?: string
  minutes?: number
  onSession?: (id: string) => void
  onActivity?: (activity: string) => void
  session?: string
  cwd: string
  prompt: string
  signal: AbortSignal
}
export function argumentsFor(agent: HarnessId, id?: string, name?: string, model?: string) {
  const override = model ? ['--model', model] : []
  switch (agent) {
    case 'codex':
      return ['exec', ...(id ? ['resume'] : []), '--json', ...override, ...(id ? [id] : []), '-']
    case 'claude-code':
      return [
        '-p',
        '--output-format',
        'stream-json',
        '--verbose',
        ...override,
        ...(id ? ['--resume', id] : name ? ['--name', name] : []),
      ]
    case 'opencode':
      return ['run', '--format', 'json', ...override, ...(id ? ['--session', id] : [])]
  }
}
// Only consume completed assistant messages. Tool output and diagnostics never
// become instructions or handoffs to another CLI.
export function parseTurn(agent: HarnessId, output: string, expected?: string) {
  let session: unknown,
    reply: unknown,
    completed = false
  if (agent === 'claude-code') {
    const result = JSON.parse(output.trim().split('\n').at(-1)!)
    session = result.session_id
    if (result.permission_denials?.length) {
      const tools = [
        ...new Set(
          result.permission_denials
            .map((d: { tool_name?: string }) => d.tool_name)
            .filter((v: unknown) => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(v)),
        ),
      ]
      throw new WorkflowError(
        'denied',
        'Permission denied for ' +
          (tools.join(', ') || 'agent tools') +
          '. Check the work in Terminal before continuing.',
      )
    }
    reply = result.result
    completed = result.type === 'result' && result.subtype === 'success' && !result.is_error
  } else {
    for (const line of output.trim().split('\n')) {
      if (!line.trim()) continue
      const event = JSON.parse(line)
      if (event.type === 'error' || event.type === 'turn.failed') throw new Error('Agent failed.')
      if (agent === 'codex') {
        if (event.type === 'thread.started') session = event.thread_id
        if (event.type === 'item.completed' && event.item?.type === 'agent_message')
          reply = event.item.text
        if (event.type === 'turn.completed') completed = true
      } else {
        if (event.sessionID) session = event.sessionID
        if (event.type === 'text') reply = event.part?.text
        if (event.type === 'step_finish') completed = event.part?.reason === 'stop'
      }
    }
  }
  if (
    !completed ||
    !validSession(agent, session) ||
    (expected && session !== expected) ||
    typeof reply !== 'string' ||
    !reply.trim() ||
    reply.length > 24000
  )
    throw new Error('Invalid or incomplete agent response.')
  return { session, reply: reply.trim() }
}

export type WorkflowCli = { path: string; env: NodeJS.ProcessEnv }

export function launchTurn(
  { agent, session, name, model, cwd, prompt, signal, minutes = 30, onSession, onActivity }: Turn,
  cli: WorkflowCli,
) {
  signal.throwIfAborted()
  return new Promise<{ session: string; reply: string }>((resolve, reject) => {
    const env = { ...cli.env, BUDDY_WORKFLOW: '1' }
    const child = spawn(cli.path, argumentsFor(agent, session, name, model), {
      cwd,
      env,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let output = '',
      stopped = false
    let reason = '',
      diagnostic = '',
      partial = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (data: string) => {
      diagnostic = (diagnostic + data).slice(-4096)
    })
    let failureKind: WorkflowError['kind'] = 'failed'
    const fail = (detail?: string) => {
      if (signal.aborted) return reject(new WorkflowError('cancelled', 'Stopped'))
      if (reason || detail) return reject(new WorkflowError(failureKind, reason || detail!))
      if (/unauthorized|log in|login|authentication|api key/i.test(diagnostic))
        return reject(new WorkflowError('unavailable', 'Check CLI authentication.'))
      if (/permission denied|access denied/i.test(diagnostic))
        return reject(new WorkflowError('denied', 'Permission denied. Review in Terminal.'))
      if (/session.*(missing|not found)/i.test(diagnostic))
        return reject(new WorkflowError('unavailable', 'Session unavailable.'))
      reject(new WorkflowError('failed', 'Check CLI access and permissions.'))
    }
    const inspect = (line: string) => {
      let event
      try {
        event = JSON.parse(line)
      } catch {
        return
      }
      if (!event) return
      try {
        const id =
          agent === 'codex'
            ? event.thread_id
            : agent === 'opencode'
              ? event.sessionID
              : event.session_id
        if (validSession(agent, id) && (!session || id === session)) onSession?.(id)
        const kind = event.item?.type ?? event.type
        if (typeof kind === 'string' && /^[a-z._]{1,48}$/.test(kind)) onActivity?.(kind)
      } catch {
        reason = 'Could not register this session. Check other runs and local storage.'
        stop()
      }
    }
    const stop = () => {
      if (stopped) return
      stopped = true
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid, 'SIGTERM')
        } catch {
          child.kill()
        }
        force = setTimeout(() => {
          try {
            process.kill(-child.pid!, 'SIGKILL')
          } catch {
            /* Already exited */
          }
        }, 3000)
      }
    }
    let force: ReturnType<typeof setTimeout> | undefined
    const deadline = setTimeout(() => {
      failureKind = 'timeout'
      reason = 'Turn timed out after ' + minutes + ' minutes.'
      stop()
    }, minutes * 60000)
    signal.addEventListener('abort', stop, { once: true })
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (data: string) => {
      if (stopped) return
      partial += data
      const lines = partial.split('\n')
      partial = lines.pop()!
      for (const line of lines) inspect(line)
      if (output.length + data.length > 8_000_000) {
        reason = 'CLI output exceeded 8 MB.'
        stop()
      } else output += data
    })
    child.on('error', (e: NodeJS.ErrnoException) => {
      failureKind = 'unavailable'
      fail('Could not start CLI (' + e.code + ').')
    })
    child.stdin.on('error', stop)
    child.on('close', (code) => {
      clearTimeout(force)
      clearTimeout(deadline)
      signal.removeEventListener('abort', stop)
      if (partial && !stopped) inspect(partial)
      if (stopped) return fail()
      try {
        const result = parseTurn(agent, output, session)
        if (code === 0) return resolve(result)
      } catch (error) {
        if (error instanceof WorkflowError) return reject(error)
        if (code === 0)
          return fail(
            error instanceof SyntaxError
              ? 'CLI returned malformed JSON.'
              : error instanceof Error
                ? error.message
                : undefined,
          )
      }
      fail(
        diagnostic.trim()
          ? undefined
          : 'CLI exited (' + (code ?? 'signal') + '). Check login and session access.',
      )
    })
    child.stdin.end(prompt + '\n')
  })
}
