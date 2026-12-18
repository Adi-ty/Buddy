import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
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
    selected: true,
    sessionId: 's',
    eventId: 'e',
    at: Date.now() + 1,
    title: 'Handoff',
    body: 'Leave the ownership checks in main.',
  }
  assert.equal((await send(connection.socket, { operation: 'capture', value: input })).result, true)
  await service.call('configure', { projectId: project.id, capture: false })
  await service.refreshCapture()
  assert.equal(
    (await send(connection.socket, { operation: 'capture', value: { ...input, eventId: 'late' } }))
      .result,
    false,
  )
  const configPath = join(dir, 'memory', 'agent-all.json')
  const copyConfig = (write) => service.copyAgentConfig('buddy', 'script', write)
  const failCopy = () => {
    throw new Error('Clipboard unavailable')
  }
  mkdirSync(configPath)
  await assert.rejects(
    copyConfig(() => {}),
    /Access revoked/,
  )
  assert.equal(await service.call('globalAccess'), false)
  rmSync(configPath, { recursive: true })
  await copyConfig((text) => {
    assert.equal(JSON.parse(text).mcpServers['buddy-memory'].args[1], configPath)
    assert(!text.includes('token'))
  })
  const savedConfig = readFileSync(configPath, 'utf8')
  await assert.rejects(copyConfig(failCopy), /Clipboard/)
  assert.equal(readFileSync(configPath, 'utf8'), savedConfig)
  const globalRequest = {
    operation: 'agent',
    value: { credential: JSON.parse(savedConfig).credential, name: 'list_memory_projects' },
  }
  assert.equal((await send(connection.socket, globalRequest)).result.length, 1)
  await service.revoke('all')
  await assert.rejects(copyConfig(failCopy), /Clipboard/)
  assert.equal(await service.call('globalAccess'), false)
  assert.equal(existsSync(configPath), false)
  assert((await send(connection.socket, globalRequest)).error)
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

test('semantic worker cancellation, restart, and authorization after in-flight query inference', async (t) => {
  mkdirSync(resolve('.cache/tests'), { recursive: true })
  const dir = mkdtempSync(resolve('.cache/tests/memory-semantic-'))
  mkdirSync(join(dir, 'project'))
  const worker = join(dir, 'worker.mjs'),
    embedding = join(dir, 'embedding.mjs')
  const marker = join(dir, 'query-started')
  await build({
    entryPoints: ['src/main/memory/worker.ts'],
    outfile: worker,
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
  })
  writeFileSync(
    embedding,
    `
    import { parentPort } from 'node:worker_threads';
    import { writeFileSync } from 'node:fs';
    parentPort.on('message', ({ id, method, value }) => {
      const vector = Array.from({ length: 384 }, (_, i) => Number(i === 0));
      const reply = result => parentPort.postMessage({ id, result });
      if (method === 'load') reply(null);
      else if (method === 'chunks') reply([{ start: 0, end: value.body.length, heading: '', body: value.body, input: value.body }]);
      else if (method === 'query') { writeFileSync(${JSON.stringify(marker)}, 'started'); setTimeout(() => reply(vector), 300); }
      else setTimeout(() => reply(vector), 30);
    });
  `,
  )
  let service = new MemoryService(dir, pathToFileURL(worker), pathToFileURL(embedding))
  t.after(async () => {
    await service.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  const until = async (condition) => {
    for (let i = 0; i < 200; i++) {
      if (await condition()) return
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    assert.fail('Timed out waiting for semantic worker')
  }
  await service.start()
  const project = await service.call('addProject', join(dir, 'project'))
  const note = await service.call('save', {
    projectId: project.id,
    title: 'Local decisions',
    body: 'SQLite persistence remains private',
    kind: 'decision',
  })
  await assert.rejects(service.configureSearch('invalid'), /Invalid search setting/)
  await service.configureSearch(true)
  await until(async () => (await service.searchStatus()).indexed === 1)
  const credential = await service.call('grantAgent', project.id)
  const socket = JSON.parse(readFileSync(join(dir, 'memory-connection.json'))).socket
  const pending = send(socket, {
    operation: 'agent',
    value: { credential, name: 'search_project_memory', arguments: { query: 'architecture' } },
  })
  await until(() => existsSync(marker))
  await service.revoke(project.id)
  const denied = await pending
  assert(denied.error)
  assert(!JSON.stringify(denied).includes(note.body))
  await service.configureSearch(false)
  assert.equal((await service.searchStatus()).phase, 'off')
  assert.equal(
    (await service.call('search', { projectId: project.id, query: 'SQLite' })).items[0].id,
    note.id,
  )
  await service.configureSearch(true)
  await service.configureSearch(false)
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal((await service.searchStatus()).phase, 'off')
  await service.dispose()
  service = new MemoryService(dir, pathToFileURL(worker), pathToFileURL(embedding))
  await service.start()
  assert.equal((await service.searchStatus()).enabled, false)
})
