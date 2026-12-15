import { randomUUID, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import { openCodeReply } from '../workflow-opencode'
import { socketDirectory } from './socket-directory'
import { normalizeObservation, type Observation } from './events'

interface Packet {
  finalReply?: unknown
  externalPrompt?: boolean
  background?: boolean
  attempt?: string
}
export class ObservationBridge {
  private readonly token = randomBytes(32).toString('hex')
  private readonly server: Server
  private readonly sockets = new Set<Socket>()
  private readonly directory: string
  private readonly socketPath: string
  private watches = new Map<
    string,
    { since: number; receive: (event: Observation, text: string) => void }
  >()
  watch(id: string, receive: (event: Observation, text: string) => void) {
    if (this.watches.has(id)) throw new Error('Another workflow is watching this session.')
    this.watches.set(id, { since: Date.now(), receive })
    try {
      this.publish()
    } catch (error) {
      this.watches.delete(id)
      throw error
    }
    return () => {
      this.watches.delete(id)
      this.publish()
    }
  }
  private launches = new Map<string, (event: Observation) => void>()
  onLaunch(attempt: string, receive: (event: Observation) => void) {
    if (this.launches.has(attempt)) throw new Error('Duplicate workflow launch.')
    this.launches.set(attempt, receive)
    return () => {
      this.launches.delete(attempt)
    }
  }
  // A child may exit without its final hook. Only reconcile a prompt
  // positively attributed to this exact invocation, never an external turn.
  private attempts = new Map<string, Observation | null>()
  async background<T>(launch: (attempt: string) => Promise<T>) {
    const attempt = randomUUID()
    this.attempts.set(attempt, null)
    try {
      return await launch(attempt)
    } catch (error) {
      const prompt = this.attempts.get(attempt)
      if (prompt)
        this.onObservation({
          ...prompt,
          id: randomUUID(),
          at: Date.now(),
          event: 'Interrupt',
          status: 'interrupted',
          turnActive: false,
        })
      throw error
    } finally {
      this.attempts.delete(attempt)
    }
  }
  ingest(event: Observation, packet: Packet = {}) {
    const reduced = this.onObservation(event)
    if (reduced === false || event.parentId || reduced?.parentId) return
    const id = event.harness + ':' + event.sessionId
    const prompt = event.event === 'UserPromptSubmit'
    const ended =
      event.action === 'close' ||
      reduced?.turnActive === false ||
      event.turnActive === false ||
      event.status === 'completed' ||
      event.status === 'interrupted'
    if (!reduced?.replyOnly && (prompt || ended || event.event === 'SessionStart')) {
      for (const [key, owned] of this.attempts)
        if (owned && owned.harness === event.harness && owned.sessionId === event.sessionId)
          this.attempts.set(key, null)
    }
    if (!packet.background && packet.attempt && (prompt || event.event === 'SessionStart'))
      this.launches.get(packet.attempt)?.(event)
    if (prompt && packet.background && packet.attempt && this.attempts.has(packet.attempt))
      this.attempts.set(packet.attempt, event)
    if (prompt && packet.externalPrompt && !packet.background) this.externalPrompt?.(id)
    const watch = !packet.background && this.watches.get(id)
    if (!watch || event.at < watch.since) return
    const effective = { ...event, cwd: event.cwd ?? reduced?.cwd ?? null }
    if (
      event.status === 'interrupted' ||
      (event.status === 'error' && event.turnActive === false)
    ) {
      watch.receive(effective, '')
      return
    }
    // Native completion updates status. Only the Stop hook carries the answer.
    if (event.source === 'app-server') return
    if (reduced && reduced.status !== 'completed') return
    if (event.status !== 'completed' && !(event.idleCompletesTurn && reduced?.completedNow)) return
    const text =
      event.harness === 'opencode' ? openCodeReply(event.sessionId, watch.since) : packet.finalReply
    watch.receive(effective, typeof text === 'string' && text.length <= 24000 ? text : '')
  }
  constructor(
    private readonly profile: string,
    private readonly onObservation: (event: Observation) =>
      | false
      | {
          status: string
          completedNow: boolean
          replyOnly?: boolean
          turnActive?: boolean
          parentId: string | null
          cwd: string | null
        },
    private readonly externalPrompt?: (id: string) => void,
  ) {
    this.directory = socketDirectory(profile)
    this.socketPath = join(this.directory, 'events.sock')
    this.server = createServer({ allowHalfOpen: true }, (socket) => {
      if (this.sockets.size >= 32) {
        socket.destroy()
        return
      }
      this.sockets.add(socket)
      socket.setTimeout(250, () => socket.destroy())
      socket.once('close', () => this.sockets.delete(socket))
      socket.on('error', () => socket.destroy())
      let input = ''
      let handled = false
      socket.setEncoding('utf8')
      socket.on('data', (chunk: string) => {
        input += chunk
        if (Buffer.byteLength(input) > 180_000) {
          socket.destroy()
          return
        }
        if (handled || !input.includes('\n')) return
        handled = true
        try {
          const packet = JSON.parse(input.slice(0, input.indexOf('\n'))) as Packet & {
            token: unknown
            observation: unknown
          }
          if (
            typeof packet.token !== 'string' ||
            packet.token.length !== this.token.length ||
            !timingSafeEqual(Buffer.from(packet.token), Buffer.from(this.token))
          )
            throw new Error('Invalid credential')
          const event = normalizeObservation(packet.observation)
          if (!event) throw new Error('Invalid observation')
          this.ingest(event, packet)
          socket.end('ok\n')
        } catch {
          socket.end('ignored\n')
        }
      })
    })
  }
  async start(): Promise<void> {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 })
    const stat = lstatSync(this.directory)
    if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid?.())
      throw new Error('Unsafe bridge directory')
    chmodSync(this.directory, 0o700)
    if (existsSync(this.socketPath)) {
      if (!lstatSync(this.socketPath).isSocket())
        throw new Error('Unexpected file at bridge socket')
      unlinkSync(this.socketPath)
    }
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(this.socketPath, () => {
        this.server.removeListener('error', reject)
        resolve()
      })
    })
    this.server.on('error', (error) => console.error('Observation bridge error', error))
    chmodSync(this.socketPath, 0o600)
    this.publish()
  }
  private publish() {
    const path = join(this.profile, 'bridge.json')
    writeFileSync(
      `${path}.tmp`,
      JSON.stringify({
        version: 1,
        token: this.token,
        socket: this.socketPath,
        watching: [...this.watches.keys()],
      }),
      { mode: 0o600 },
    )
    chmodSync(`${path}.tmp`, 0o600)
    renameSync(`${path}.tmp`, path)
  }
  dispose(): void {
    for (const socket of this.sockets) socket.destroy()
    this.server.close()
    try {
      unlinkSync(this.socketPath)
      rmdirSync(this.directory)
    } catch {
      /* Already gone. */
    }
  }
}
