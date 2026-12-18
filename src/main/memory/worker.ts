import { parentPort, workerData } from 'node:worker_threads'
import { MemoryStore } from './store'
import { agentRequest, prepareAgentRequest } from './tools'

const store = new MemoryStore(workerData.path)
const methods = [
  'projects',
  'globalAccess',
  'addProject',
  'search',
  'read',
  'save',
  'forget',
  'configure',
  'removeProject',
  'capture',
  'workflowNote',
  'captureGrants',
  'grantAgent',
  'revokeAgent',
  'rollbackAgent',
  'close',
  'retrieve',
  'indexStatus',
  'setSemantic',
  'indexNext',
  'commitIndex',
] as const
parentPort!.on('message', ({ id, method, value }) => {
  try {
    const result =
      method === 'agentPrepare'
        ? prepareAgentRequest(store, value)
        : method === 'agent'
          ? agentRequest(store, value, value?.queryVector)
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
