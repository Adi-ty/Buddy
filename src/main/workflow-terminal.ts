import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { Turn } from './workflow-cli'
import { validSession } from './workflow-cli'

const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'"
// Terminal receives only the path of a private, self-removing script.
// Never interpolate a prompt or a project path as shell syntax.
export async function terminal(turn: Turn, path: string, fresh = false) {
  const { agent, cwd, session, prompt, signal } = turn
  if (!validSession(agent, session)) throw new Error('Missing session ID.')
  const args =
    agent === 'claude-code'
      ? [fresh ? '--session-id' : '--resume', session]
      : agent === 'codex'
        ? ['resume', session]
        : ['--session', session]
  if (prompt) {
    if (agent !== 'claude-code') throw new Error('Interactive launch requires Claude Code.')
    args.push('--', prompt)
  }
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
        'exec ' + [path, ...args].map(quote).join(' '),
        '',
      ].join('\n'),
      { mode: 0o700 },
    )
    await promisify(execFile)('/usr/bin/open', ['-a', 'Terminal', script], { timeout: 10000 })
    setTimeout(clean, 60000).unref()
  } catch {
    clean()
    throw new Error('Could not open Terminal. Resume the session by ID.')
  }
}
