import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { connect } from 'node:net'
import { build } from 'esbuild'
import { loadSource } from './load-source.mjs'
const { MemoryService } = await loadSource('tests/memory-entry.ts')
const send = (path, packet) =>
  new Promise((resolve, reject) => {
    const socket = connect(path)
    let result = ''
    socket.setTimeout(5000, () => socket.destroy(new Error('Memory response timed out')))
    socket.on('error', reject)
    socket.setEncoding('utf8')
    socket.on('connect', () => socket.end(JSON.stringify(packet) + '\n'))
    socket.on('data', (chunk) => {
      result += chunk
      if (result.includes('\n')) {
        socket.destroy()
        resolve(JSON.parse(result))
      }
    })
  })
test('worker serializes opt in, capture and pause; restart retains data and revocation rejects socket reads', async (t) => {
  mkdirSync(resolve('.cache/tests'), { recursive: true })
  const dir = mkdtempSync(resolve('.cache/tests/memory-service-'))
  const root = join(dir, 'project')
  mkdirSync(root)
  const worker = join(dir, 'worker.mjs')
  await build({
    entryPoints: ['src/main/memory/worker.ts'],
    outfile: worker,
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
  })
  let service = new MemoryService(dir, pathToFileURL(worker))
  t.after(async () => {
    await service.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  await service.start()
  const project = await service.call('addProject', root)
  await service.call('configure', { projectId: project.id, capture: true })
  await service.refreshCapture()
  const connection = JSON.parse(readFileSync(join(dir, 'memory-connection.json'), 'utf8'))
  const input = {
    ...connection.grants[0],
    cwd: root,
    harness: 'claude-code',
    event: 'Stop',
    sessionId: 's',
    eventId: 'e',
    at: Date.now() + 1,
    title: 'Handoff',
    body: 'Leave the ownership checks in main.',
  }
  assert.equal(
    (await send(connection.socket, { operation: 'capture', value: input })).result.confirmed,
    false,
  )
  await service.call('configure', { projectId: project.id, capture: false })
  await service.refreshCapture()
  assert.equal(
    (await send(connection.socket, { operation: 'capture', value: { ...input, eventId: 'late' } }))
      .result,
    null,
  )
  const grant = await service.call('grantAgent', project.id)
  const request = {
    operation: 'agent',
    value: { credential: grant, name: 'search_project_memory', arguments: { query: 'ownership' } },
  }
  assert.equal((await send(connection.socket, request)).result.total, 1)
  await service.dispose()
  service = new MemoryService(dir, pathToFileURL(worker))
  await service.start()
  const restarted = JSON.parse(readFileSync(join(dir, 'memory-connection.json'), 'utf8'))
  assert.equal((await send(restarted.socket, request)).result.total, 1)
  await service.revoke(project.id)
  const denied = await send(restarted.socket, request)
  assert(denied.error)
  assert(!JSON.stringify(denied).includes('ownership'))
  await service.call('removeProject', project.id)
  await service.refreshCapture()
  assert.equal((await service.call('projects')).length, 0)
})
