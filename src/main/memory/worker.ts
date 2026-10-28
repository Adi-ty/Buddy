import { parentPort, workerData } from 'node:worker_threads'
import { MemoryStore } from './store'
import { agentRequest } from './tools'

const store = new MemoryStore(workerData.path)
const methods = [
  'projects',
  'addProject',
  'search',
  'read',
  'save',
  'forget',
  'configure',
  'removeProject',
  'capture',
  'captureGrants',
  'grantAgent',
  'revokeAgent',
  'close',
] as const
parentPort!.on('message', ({ id, method, value }) => {
  try {
    const result =
      method === 'agent'
        ? agentRequest(store, value)
        : methods.includes(method)
          ? (store[method as (typeof methods)[number]] as (arg: unknown) => unknown).call(
              store,
              value,
            )
          : (() => {
              throw new Error('Invalid memory operation.')
            })()
    parentPort!.postMessage({ id, result })
    if (method === 'close') parentPort!.close()
  } catch (error) {
    parentPort!.postMessage({
      id,
      error: error instanceof Error ? error.message : 'Memory operation failed.',
    })
  }
})
parentPort!.postMessage({ ready: true })
