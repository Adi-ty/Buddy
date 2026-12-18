import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Turn, WorkflowCli } from './workflow-cli'
import { validSession } from '../shared/workflows'

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"
// Codex allocates its own UUID. Bind it through the launch's hook instead.
export function terminalIdentity(agent: Turn['agent']) {
  switch (agent) {
    case 'claude-code':
      return { session: randomUUID() }
    case 'opencode':
      return { session: 'ses_' + randomBytes(13).toString('hex') }
    case 'codex':
      return { attempt: randomUUID() }
  }
}

export function terminalArguments(turn: Turn, fresh: boolean) {
  const { agent, session, prompt } = turn
  const override = turn.model ? ['--model', turn.model] : []
  if (fresh && agent === 'codex') {
    if (!turn.attempt || session) throw new Error('Missing Codex launch identity.')
    // A shared daemon was started before this launch and cannot inherit
    // the attempt ID needed by the hook when native replies are unavailable.
    return ['--no-daemon', ...override, '--', prompt]
  }
  if (!validSession(agent, session)) throw new Error('Missing session ID.')
  const args =
    agent === 'claude-code'
      ? [fresh ? '--session-id' : '--resume', session]
      : agent === 'codex'
        ? ['resume', session]
        : ['--session', session]
  if (fresh && agent === 'claude-code' && turn.name) args.push('--name', turn.name)
  args.push(...override)
  if (prompt) args.push(agent === 'opencode' ? '--prompt' : '--', prompt)
  return args
}

// Discovery includes credentials and shell internals. Only transfer executable
// and profile locations, clearing overrides inherited from another Terminal.
const locations = [
  'PATH',
  'HOME',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'OPENCODE_CONFIG_DIR',
  'OPENCODE_CONFIG',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
]
export function terminalEnvironment(env: NodeJS.ProcessEnv, attempt?: string) {
  return [
    ...locations.map((key) =>
      env[key] === undefined ? 'unset ' + key : 'export ' + key + '=' + quote(env[key]),
    ),
    'unset BUDDY_WORKFLOW BUDDY_WORKFLOW_ATTEMPT',
    ...(attempt ? ['export BUDDY_WORKFLOW_ATTEMPT=' + quote(attempt)] : []),
  ]
}

// Terminal receives only the path of a private, self-removing script.
export async function terminal(turn: Turn, cli: WorkflowCli, fresh = false) {
  const { cwd, signal } = turn
  const args = terminalArguments(turn, fresh)
  signal.throwIfAborted()
  const dir = mkdtempSync(join(tmpdir(), 'buddy-terminal-'))
  const script = join(dir, 'Session.command')
  const clean = () => rmSync(dir, { recursive: true, force: true })
  try {
    writeFileSync(
      script,
      [
        '#!/bin/sh',
        'set -e',
        '/bin/rm -f "$0"',
        '/bin/rmdir ' + quote(dir),
        'cd ' + quote(cwd),
        ...terminalEnvironment(cli.env, turn.attempt),
        'exec ' + [cli.path, ...args].map(quote).join(' '),
        '',
      ].join('\n'),
      { mode: 0o700 },
    )
    await promisify(execFile)(
      '/usr/bin/open',
      [...(turn.prompt ? ['-g'] : []), '-a', 'Terminal', script],
      { timeout: 10000 },
    )
    setTimeout(clean, 60000).unref()
  } catch {
    clean()
    throw new Error('Could not open Terminal. Resume the session by ID.')
  }
}
