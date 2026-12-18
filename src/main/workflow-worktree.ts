import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
async function git(cwd: string, ...args: string[]) {
  const { stdout } = await run('git', args, {
    cwd,
    timeout: 120000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
  return stdout.trim()
}

// A checkout may contain the only copy of an agent's work. Preserve it on stop,
// retry and history deletion. Only reopen a checkout registered to this repository.
export async function workflowWorktree(
  base: string | undefined,
  root: string,
  runId: string,
  owner: number,
  existing?: string,
) {
  if (!base) throw Error('Worktree storage is unavailable.')
  if ((await git(root, 'rev-parse', '--show-toplevel').catch(() => '')) !== root)
    throw Error('Choose the root of a Git repository for isolated work.')
  mkdirSync(base, { recursive: true, mode: 0o700 })
  const cwd = join(realpathSync(base), runId + '-' + (owner + 1))
  if (existing && (cwd !== existing || !existsSync(cwd)))
    throw Error('The saved worktree is unavailable.')
  if (!existsSync(cwd)) {
    try {
      await git(root, 'worktree', 'add', '--detach', cwd, 'HEAD')
    } catch {
      throw Error('Could not create a detached worktree. Check Git, HEAD and available disk space.')
    }
  }
  const entries = await git(root, 'worktree', 'list', '--porcelain', '-z')
  if (
    realpathSync(cwd) !== cwd ||
    !entries.split('\0').includes('worktree ' + cwd) ||
    (await git(cwd, 'rev-parse', '--show-toplevel')) !== cwd ||
    (await git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir')) !==
      (await git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir'))
  )
    throw Error('Worktree no longer belongs to this project.')
  return cwd
}
