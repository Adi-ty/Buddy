import { parentPort } from 'node:worker_threads'
import { LocalEmbedding } from './embedding'

const engine = new LocalEmbedding()
let running = false
const queue: { id: number; method: string; value: Record<string, unknown> }[] = []
async function drain() {
  if (running) return
  running = true
  while (queue.length) {
    const { id, method, value } = queue.shift()!
    try {
      let result: unknown
      if (method === 'load')
        result = await engine.load(String(value.directory), !!value.download, (progress) =>
          parentPort!.postMessage({ progress }),
        )
      else if (method === 'chunks') result = engine.chunks(String(value.title), String(value.body))
      else if (method === 'embed' || method === 'query')
        result = await engine.embed(String(value.input))
      else throw new Error('Invalid embedding operation.')
      parentPort!.postMessage({ id, result })
    } catch {
      // Never send model/transport errors containing local paths or input text.
      parentPort!.postMessage({ id, error: 'Search model could not complete this operation.' })
    }
  }
  running = false
}
parentPort!.on('message', (packet) => {
  if (queue.length >= 16) {
    parentPort!.postMessage({ id: packet.id, error: 'Search model is busy.' })
    return
  }
  if (packet.method === 'query') queue.unshift(packet)
  else queue.push(packet)
  void drain()
})
