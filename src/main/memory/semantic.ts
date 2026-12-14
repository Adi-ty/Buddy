import { Worker } from 'node:worker_threads'
import { join } from 'node:path'
import { release } from 'node:os'
import type { MemoryStore } from './store'
import type { MemoryChunk } from './retrieval'
import type { MemorySearchStatus } from '../../shared/memory'

type StoreCall = <
  K extends keyof Pick<MemoryStore, 'indexStatus' | 'setSemantic' | 'indexNext' | 'commitIndex'>,
>(
  method: K,
  ...args: Parameters<MemoryStore[K]>
) => Promise<ReturnType<MemoryStore[K]>>

// The bundled ONNX binary targets macOS 13.3 (Darwin 22.4). Buddy itself
// continues to support 13.0 with keyword search; don't load that binary there.
function supportedOS(): boolean {
  if (process.platform !== 'darwin') return true
  const [major = 0, minor = 0] = release().split('.').map(Number)
  return major > 22 || (major === 22 && minor >= 4)
}

export class SemanticSearch {
  private worker: Worker | null = null
  private pending = new Map<
    number,
    {
      resolve: (v: unknown) => void
      reject: (e: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()
  private sequence = 0
  private generation = 0
  private phase: MemorySearchStatus['phase'] = 'off'
  private progress = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private indexing = false
  private indexAgain = false
  private settings = Promise.resolve()
  constructor(
    private directory: string,
    private workerPath: URL,
    private call: StoreCall,
  ) {}
  async start(): Promise<void> {
    if ((await this.call('indexStatus')).enabled) this.launch(false)
  }
  async status(): Promise<MemorySearchStatus> {
    const { enabled, available, total, indexed } = await this.call('indexStatus')
    return {
      enabled,
      phase: !available || !supportedOS() ? 'unavailable' : this.phase,
      ...(supportedOS() ? {} : { reason: 'macos' as const }),
      progress: this.progress,
      total,
      indexed,
    }
  }
  configure(enabled: unknown): Promise<void> {
    if (typeof enabled !== 'boolean') return Promise.reject(new Error('Invalid search setting.'))
    const action = this.settings
      .catch(() => {})
      .then(async () => {
        await this.stop()
        await this.call('setSemantic', enabled)
        if (enabled) this.launch(true)
      })
    this.settings = action
    return action
  }
  private launch(download: boolean): void {
    const generation = this.generation
    this.phase = download ? 'downloading' : 'loading'
    this.progress = 0
    void (async () => {
      const status = await this.call('indexStatus')
      if (generation !== this.generation) return
      if (!status.available || !supportedOS()) {
        this.phase = 'unavailable'
        return
      }
      const worker = new Worker(this.workerPath)
      this.worker = worker
      worker.on('message', (message) => {
        if (generation !== this.generation) return
        if (typeof message.progress === 'number') {
          this.progress = message.progress
          if (this.progress === 100) this.phase = 'loading'
          return
        }
        const pending = this.pending.get(message.id)
        if (!pending) return
        this.pending.delete(message.id)
        clearTimeout(pending.timer)
        if (message.error) pending.reject(new Error('Search model is unavailable.'))
        else pending.resolve(message.result)
      })
      const fail = () => {
        if (generation === this.generation) void this.fail()
      }
      worker.once('error', fail)
      worker.once('exit', fail)
      await this.request(
        'load',
        { directory: join(this.directory, 'e5-small-v2-02af799'), download },
        600_000,
      )
      if (generation !== this.generation) return
      this.phase = 'ready'
      this.kick()
    })().catch(() => {
      if (generation === this.generation) void this.fail()
    })
  }
  private async fail(): Promise<void> {
    const expected = this.generation + 1
    await this.stop()
    if (this.generation === expected) this.phase = 'error'
  }
  private request(method: string, value: unknown, timeout = 30_000): Promise<unknown> {
    if (!this.worker || this.pending.size >= 16)
      return Promise.reject(new Error('Search model is busy.'))
    const id = ++this.sequence
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('Search model timed out.'))
      }, timeout)
      this.pending.set(id, { resolve, reject, timer })
      this.worker!.postMessage({ id, method, value })
    })
  }
  async query(query: unknown): Promise<number[] | undefined> {
    if (
      !['ready', 'indexing'].includes(this.phase) ||
      typeof query !== 'string' ||
      !query.trim() ||
      query.length > 500
    )
      return undefined
    const generation = this.generation
    try {
      const result = await this.request('query', { input: `query: ${query}` }, 1500)
      return generation === this.generation ? (result as number[]) : undefined
    } catch {
      return undefined
    }
  }
  kick(): void {
    if (this.indexing) {
      this.indexAgain = true
      return
    }
    if (this.timer || this.phase !== 'ready') return
    const generation = this.generation
    this.indexing = true
    void (async () => {
      const memory = await this.call('indexNext')
      if (generation !== this.generation || !memory) return
      this.phase = 'indexing'
      const chunks = (await this.request('chunks', {
        title: memory.title,
        body: memory.body,
      })) as MemoryChunk[]
      const embedded = []
      for (const chunk of chunks) {
        if (generation !== this.generation) return
        const vector = await this.request('embed', { input: chunk.input })
        embedded.push({ ...chunk, vector })
      }
      if (generation !== this.generation) return
      await this.call('commitIndex', { id: memory.id, revision: memory.revision, chunks: embedded })
      if (generation !== this.generation) return
      this.phase = 'ready'
      this.timer = setTimeout(() => {
        this.timer = null
        this.kick()
      }, 100)
    })()
      .catch(() => {
        if (generation === this.generation) void this.fail()
      })
      .finally(() => {
        if (generation !== this.generation) return
        this.indexing = false
        if (this.indexAgain) {
          this.indexAgain = false
          this.kick()
        }
      })
  }
  async stop(): Promise<void> {
    this.generation++
    this.phase = 'off'
    this.indexing = false
    this.indexAgain = false
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    const worker = this.worker
    this.worker = null
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(new Error('Search stopped.'))
    }
    this.pending.clear()
    if (worker) await worker.terminate()
  }
  async dispose(): Promise<void> {
    await this.settings.catch(() => {})
    await this.stop()
  }
}
