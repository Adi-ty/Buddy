import { randomUUID } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import { createServer, type Server, type Socket } from 'node:net'
import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync, rmdirSync } from 'node:fs'
import { join } from 'node:path'
import { socketDirectory } from '../tracking/socket-directory'
import type { MemoryStore } from './store'
import { SemanticSearch } from './semantic'

// Callers cannot pass SQL or choose files. The worker serializes every operation,
// including authorization, revocation and deletion, without blocking Electron.
type Method = Exclude<keyof MemoryStore, 'authorize'>
export class MemoryService {
  private worker: Worker
  private pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >()
  private next = 0
  private unavailable = false
  private ready: Promise<void>
  private server: Server | null = null
  private sockets = new Set<Socket>()
  private socketPath = ''
  private directory = ''
  private stopping = false
  private configQueue = Promise.resolve()
  private semantic: SemanticSearch
  constructor(
    private profile: string,
    workerPath: URL,
    private sessionTitle: (sessionId: string, harness: string) => string | null = () => null,
    embeddingWorker = new URL('./memory-embedding.js', workerPath),
  ) {
    const directory = join(profile, 'memory')
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    chmodSync(directory, 0o700)
    this.semantic = new SemanticSearch(
      join(directory, 'models'),
      embeddingWorker,
      (method, ...args) => this.call(method, ...args),
    )
    this.worker = new Worker(workerPath, { workerData: { path: join(directory, 'memory.sqlite') } })
    this.ready = new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error('Memory could not start. Restart Buddy.'))
        void this.worker.terminate()
      }, 10000)
      this.worker.on('message', (message) => {
        if (message.ready) {
          clearTimeout(timeout)
          resolve()
          return
        }
        const pending = this.pending.get(message.id)
        if (!pending) return
        this.pending.delete(message.id)
        if (message.error) pending.reject(new Error(message.error))
        else pending.resolve(message.result)
      })
      const fail = () => {
        clearTimeout(timeout)
        this.unavailable = true
        const error = new Error('Memory is unavailable. Restart Buddy to reconnect.')
        reject(error)
        for (const pending of this.pending.values()) pending.reject(error)
        this.pending.clear()
      }
      this.worker.on('error', fail)
      this.worker.on('exit', fail)
    })
    // Startup is awaited by start(), but a worker failure before then must not
    // create an unhandled rejection or disable session tracking.
    void this.ready.catch(() => {})
  }
  async call<K extends Method>(
    method: K,
    ...args: Parameters<MemoryStore[K]>
  ): Promise<Awaited<ReturnType<MemoryStore[K]>>> {
    const value = args[0]
    if (method === 'search') {
      const input = value as { query?: unknown }
      const vector = await this.semantic.query(input?.query)
      return this.request('retrieve', { ...input, vector }) as Promise<
        Awaited<ReturnType<MemoryStore[K]>>
      >
    }
    const result = await this.request(method, value)
    if (['save', 'workflowNote', 'capture', 'configure'].includes(method)) this.semantic.kick()
    return result as Awaited<ReturnType<MemoryStore[K]>>
  }
  searchStatus() {
    return this.semantic.status()
  }
  configureSearch(enabled: unknown) {
    return this.semantic.configure(enabled)
  }
  private async request(method: string, value?: unknown): Promise<unknown> {
    await this.ready
    if (this.unavailable || (this.stopping && method !== 'close'))
      throw new Error('Memory is unavailable. Restart Buddy to reconnect.')
    if (this.pending.size >= 64) throw new Error('Memory is busy. Try again shortly.')
    const id = ++this.next
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.worker.postMessage({ id, method, value })
    })
  }
  async start(): Promise<void> {
    await this.ready
    await this.semantic.start()
    this.directory = socketDirectory(this.profile)
    this.socketPath = join(this.directory, 'memory.sock')
    this.server = createServer({ allowHalfOpen: true }, (socket) => {
      if (this.stopping || this.sockets.size >= 16) {
        socket.destroy()
        return
      }
      this.sockets.add(socket)
      socket.setTimeout(5000, () => socket.destroy())
      socket.on('error', () => socket.destroy())
      socket.once('close', () => this.sockets.delete(socket))
      let buffer = '',
        handled = false
      socket.setEncoding('utf8')
      socket.on('data', (chunk: string) => {
        if (handled) return
        buffer += chunk
        if (Buffer.byteLength(buffer) > 128 * 1024) {
          socket.destroy()
          return
        }
        if (!buffer.includes('\n')) return
        handled = true
        void (async () => {
          try {
            const p = JSON.parse(buffer.slice(0, buffer.indexOf('\n')))
            if (!p || !['capture', 'agent'].includes(p.operation))
              throw new Error('Invalid request.')
            if (p.operation === 'capture' && p.value?.selected !== true)
              throw new Error('Update the observer.')
            if (p.operation === 'capture' && p.value && typeof p.value.sessionId === 'string') {
              const title = this.sessionTitle(p.value.sessionId, p.value.harness)
              if (title) p.value.title = Array.from(title).slice(0, 180).join('')
            }
            let result: unknown
            if (p.operation === 'agent') {
              const prepared = (await this.request('agentPrepare', p.value)) as {
                name: string
                args: { query?: unknown }
              }
              const queryVector =
                prepared.name === 'search_project_memory'
                  ? await this.semantic.query(prepared.args.query)
                  : undefined
              result = await this.request('agent', { ...p.value, queryVector })
            } else {
              result = await this.call('capture', p.value)
            }
            if (!this.stopping) socket.end(JSON.stringify({ result }) + '\n')
          } catch {
            // Never expose filesystem/SQL errors or captured text to external
            // clients. UI errors use the trusted worker channel separately.
            if (!socket.destroyed)
              socket.end(
                JSON.stringify({ error: 'Memory unavailable or access revoked. Check Buddy.' }) +
                  '\n',
              )
          }
        })()
      })
    })
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(this.socketPath, () => {
        this.server!.removeListener('error', reject)
        resolve()
      })
    })
    this.server.on('error', () => {
      for (const socket of this.sockets) socket.destroy()
    })
    chmodSync(this.socketPath, 0o600)
    await this.refreshCapture()
  }
  refreshCapture(): Promise<void> {
    // Serialize config snapshots so an older enable operation cannot overwrite
    // a pause/forget. The database also validates the current token on arrival.
    const operation = this.configQueue
      .catch(() => {})
      .then(async () => {
        const grants = await this.call('captureGrants')
        if (this.stopping) return
        const path = join(this.profile, 'memory-connection.json')
        writeFileSync(`${path}.tmp`, JSON.stringify({ socket: this.socketPath, grants }), {
          mode: 0o600,
        })
        chmodSync(`${path}.tmp`, 0o600)
        renameSync(`${path}.tmp`, path)
      })
    this.configQueue = operation
    return operation
  }
  async agentConfig(projectId: unknown, executable: string, script: string): Promise<string> {
    const credential = await this.call('grantAgent', projectId)
    // Grant file is readable only by this OS user. It is never included in
    // renderer snapshots, copied config, logs or the process argument list.
    const config = join(this.profile, 'memory', `agent-${credential.projectId}.json`)
    const temporary = config + '.' + randomUUID()
    try {
      writeFileSync(
        temporary,
        JSON.stringify({ connection: join(this.profile, 'memory-connection.json'), credential }),
        { mode: 0o600, flag: 'wx' },
      )
      renameSync(temporary, config)
    } catch {
      try {
        unlinkSync(temporary)
      } catch {
        /* No temporary file. */
      }
      await this.call('rollbackAgent', credential)
      throw new Error(
        'Could not save the agent credential. Access revoked. Check storage and reconnect.',
      )
    }
    return JSON.stringify(
      {
        mcpServers: {
          'buddy-memory': {
            command: executable,
            args: [script, config],
            env: { ELECTRON_RUN_AS_NODE: '1' },
          },
        },
      },
      null,
      2,
    )
  }
  async revoke(projectId: unknown): Promise<void> {
    await this.call('revokeAgent', projectId)
    // ID is now validated by the worker before it can form a path.
    try {
      unlinkSync(join(this.profile, 'memory', `agent-${projectId}.json`))
    } catch {
      /* Already absent. */
    }
  }
  async dispose(): Promise<void> {
    if (this.stopping) return
    this.stopping = true
    await this.semantic.dispose()
    for (const socket of this.sockets) socket.destroy()
    this.server?.close()
    for (const path of [join(this.profile, 'memory-connection.json'), this.socketPath]) {
      try {
        if (path) unlinkSync(path)
      } catch {
        /* Already absent. */
      }
    }
    try {
      if (this.directory) rmdirSync(this.directory)
    } catch {
      /* Already absent. */
    }
    try {
      await this.request('close')
    } finally {
      await this.worker.terminate()
    }
  }
}
