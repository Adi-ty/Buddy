import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadSource } from './load-source.mjs'
const { ensureModel } = await loadSource('src/main/memory/model-files.ts')
test('offline startup never downloads; a corrupted download is rejected and cleaned up', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'buddy-model-'))
  let requests = 0
  const fake = async (url) => {
    requests++
    assert.match(
      url,
      /^https:\/\/huggingface.co\/Xenova\/e5-small-v2\/resolve\/[a-f0-9]{40}\/config.json$/,
    )
    return new Response(' '.repeat(598))
  }
  try {
    await assert.rejects(ensureModel(directory, false, undefined, fake), /download/i)
    assert.equal(requests, 0)
    await assert.rejects(ensureModel(directory, true, undefined, fake), /verification/i)
    assert.equal(requests, 1)
    assert.deepEqual(await readdir(directory), [])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
test('cancellation before download sends no network request', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'buddy-model-'))
  const abort = new AbortController()
  abort.abort()
  try {
    await assert.rejects(
      ensureModel(
        directory,
        true,
        undefined,
        () => assert.fail('unexpected network'),
        abort.signal,
      ),
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
