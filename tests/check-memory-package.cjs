// Run with the packaged Electron executable and ELECTRON_RUN_AS_NODE=1.
// Arguments: app.asar path, previously downloaded model directory. No network.
const assert = require('node:assert/strict')
const { Worker } = require('node:worker_threads')
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { tmpdir } = require('node:os')
const { pathToFileURL } = require('node:url')
const { createServer } = require('node:net')

function channel(worker) {
  let sequence = 0
  const pending = new Map()
  worker.on('message', (message) => {
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    clearTimeout(entry.timer)
    if (message.error) entry.reject(new Error(message.error))
    else entry.resolve(message.result)
  })
  worker.on('error', (error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(error)
    }
    pending.clear()
  })
  return (method, value) =>
    new Promise((resolve, reject) => {
      const id = ++sequence
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`Timed out: ${method}`))
      }, 30000)
      pending.set(id, { resolve, reject, timer })
      worker.postMessage({ id, method, value })
    })
}

async function main() {
  assert(process.versions.electron, 'Run with the packaged Electron executable')
  const asar = resolve(process.argv[2]),
    model = resolve(process.argv[3])
  const directory = mkdtempSync(join(tmpdir(), 'buddy-hybrid-package-'))
  const database = new Worker(pathToFileURL(join(asar, 'out/main/memory-worker.js')), {
    workerData: { path: join(directory, 'memory.sqlite') },
  })
  const inference = new Worker(pathToFileURL(join(asar, 'out/main/memory-embedding.js')))
  const call = channel(database),
    embed = channel(inference)
  let server, client
  try {
    assert.equal(
      (await call('indexStatus')).available,
      true,
      'Packaged SQLite vector extension must load',
    )
    await embed('load', { directory: model, download: false })
    mkdirSync(join(directory, 'project'))
    const project = await call('addProject', join(directory, 'project'))
    const memory = await call('save', {
      projectId: project.id,
      title: 'Storage decision',
      body: 'Project notes are persisted locally with SQLite. No server receives memory.',
      kind: 'decision',
    })
    const chunks = await embed('chunks', { title: memory.title, body: memory.body })
    for (const chunk of chunks) chunk.vector = await embed('embed', { input: chunk.input })
    assert(await call('commitIndex', { id: memory.id, revision: memory.revision, chunks }))
    const vector = await embed('query', { input: 'query: Where is architecture knowledge kept?' })
    assert.equal(vector.length, 384)
    const results = await call('retrieve', {
      projectId: project.id,
      query: 'architecture knowledge',
      vector,
    })
    assert.equal(results.items[0].id, memory.id)
    assert(results.items[0].excerpt)

    const credential = await call('grantAgent', project.id)
    const socket = join(directory, 'memory.sock')
    server = createServer({ allowHalfOpen: true }, (connection) => {
      let data = '',
        handled = false
      connection.setEncoding('utf8')
      connection.on('error', () => connection.destroy())
      connection.on('data', async (chunk) => {
        if (handled) return
        data += chunk
        if (!data.includes('\n')) return
        handled = true
        try {
          const packet = JSON.parse(data)
          const result = await call('agent', { ...packet.value, queryVector: vector })
          connection.end(JSON.stringify({ result }) + '\n')
        } catch {
          connection.end(JSON.stringify({ error: 'Unavailable' }) + '\n')
        }
      })
    })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(socket, resolve)
    })
    const connection = join(directory, 'connection.json'),
      grant = join(directory, 'grant.json')
    writeFileSync(connection, JSON.stringify({ socket }), { mode: 0o600 })
    writeFileSync(grant, JSON.stringify({ connection, credential }), { mode: 0o600 })
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
    const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js')
    client = new Client({ name: 'packaged-memory-check', version: '1' })
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(asar, 'out/main/memory-mcp.js'), grant],
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        stderr: 'pipe',
      }),
    )
    const answer = await client.callTool({
      name: 'search_project_memory',
      arguments: { query: 'architecture knowledge' },
    })
    assert(!answer.isError)
    assert(answer.content[0].text.includes(memory.id))
    await call('revokeAgent', project.id)
    const revoked = await client.callTool({
      name: 'search_project_memory',
      arguments: { query: 'architecture knowledge' },
    })
    assert(revoked.isError)
    console.log(
      'PASS: packaged ASAR, native SQLite vectors, real local model, bounded MCP context and revocation; offline',
    )
  } finally {
    await client?.close()
    server?.close()
    await inference.terminate()
    await database.terminate()
    rmSync(directory, { recursive: true, force: true })
  }
}
main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
