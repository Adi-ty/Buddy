import type { Turn } from './workflow-cli'
import { isObject } from './tracking/codex-request'
import type { CodexRpcClient } from './tracking/codex-rpc'
import { textField } from './tracking/events'

// Subscribe before turn/start. The server can publish items before acknowledging
// the call. Only the acknowledged turn may supply the workflow result.
export class CodexWorkflow {
  private readonly turns = new Map<string, { reply?: string; status?: unknown }>()
  private id?: string
  private resolve!: (text: string) => void
  private reject!: (error: Error) => void
  private readonly result = new Promise<string>((resolve, reject) => {
    this.resolve = resolve
    this.reject = reject
  })

  receive(method: string, params: Record<string, unknown>) {
    const item = params.item
    const turn = params.turn
    if (
      method === 'item/completed' &&
      isObject(item) &&
      item.type === 'agentMessage' &&
      item.phase !== 'commentary' &&
      typeof item.text === 'string'
    ) {
      const id = textField(params.turnId, 128)
      if (id) this.update(id, { reply: item.text })
    } else if (method === 'turn/completed' && isObject(turn)) {
      const id = textField(turn.id, 128)
      if (id) this.update(id, { status: turn.status })
    } else if (['thread/closed', 'thread/deleted', 'thread/archived'].includes(method))
      this.disconnect()
  }
  private update(id: string, change: { reply?: string; status?: unknown }) {
    if (this.id && this.id !== id) return
    const value = { ...this.turns.get(id), ...change }
    this.turns.set(id, value)
    if (id !== this.id || !value.status) return
    if (value.status === 'completed' && value.reply?.trim()) this.resolve(value.reply.trim())
    else this.reject(new Error('Codex ended without a completed answer. Check the linked session.'))
  }
  disconnect() {
    this.reject(new Error('Codex disconnected. Check the linked session before continuing.'))
  }
  async run(client: CodexRpcClient, threadId: string, turn: Turn) {
    const { signal } = turn
    signal.throwIfAborted()
    const abort = () => this.reject(new Error('Stopped'))
    signal.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(
      () => this.reject(new Error('Timed out waiting for Codex. Check the linked session.')),
      (turn.minutes ?? 30) * 60000,
    )
    try {
      void client
        .call('turn/start', {
          threadId,
          input: [{ type: 'text', text: turn.prompt }],
          model: turn.model,
        })
        .then((response) => {
          const id = isObject(response.turn) && textField(response.turn.id, 128)
          if (!id) return this.disconnect()
          this.id = id
          this.update(id, {})
        }, this.reject)
      return await this.result
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
  }
}
