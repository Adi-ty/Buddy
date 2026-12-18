import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, rename, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { EMBEDDING_MODEL } from './model'

// Content-addressed files from the pinned upstream commit. Small files use Git
// blob IDs; ONNX uses its upstream LFS SHA-256. No executable remote code.
export const MODEL_FILES = [
  { path: 'config.json', size: 598, hash: '5cb7dfe1a7c1e36dbd9f613511127718b6095a02' },
  { path: 'tokenizer.json', size: 711396, hash: '688882a79f44442ddc1f60d70334a7ff5df0fb47' },
  { path: 'tokenizer_config.json', size: 366, hash: '37fca74771bc76a8e01178ce3a6055a0995f8093' },
  { path: 'special_tokens_map.json', size: 125, hash: 'a8b3208c2884c4efb86e49300fdd3dc877220cdf' },
  {
    path: 'onnx/model_quantized.onnx',
    size: 34014367,
    hash: '7d9092cb25f2bd1c023b7e8d2aa459044a02030ac880e5a59fdaf27af69f1ded',
  },
] as const
function hashFor(file: (typeof MODEL_FILES)[number]) {
  const hash = createHash(file.hash.length === 40 ? 'sha1' : 'sha256')
  if (file.hash.length === 40) hash.update(`blob ${file.size}\0`)
  return hash
}
async function valid(path: string, file: (typeof MODEL_FILES)[number]): Promise<boolean> {
  try {
    if ((await stat(path)).size !== file.size) return false
    const hash = hashFor(file)
    for await (const chunk of createReadStream(path)) hash.update(chunk)
    return hash.digest('hex') === file.hash
  } catch {
    return false
  }
}
export async function ensureModel(
  directory: string,
  download: boolean,
  progress: (percent: number) => void = () => {},
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<void> {
  const total = MODEL_FILES.reduce((n, f) => n + f.size, 0)
  let complete = 0
  for (const file of MODEL_FILES) {
    signal?.throwIfAborted()
    const path = join(directory, file.path)
    if (await valid(path, file)) {
      complete += file.size
      progress(Math.floor((complete / total) * 100))
      continue
    }
    if (!download) throw new Error('Download the search model in Buddy to enable semantic search.')
    await mkdir(dirname(path), { recursive: true, mode: 0o700 })
    const temporary = `${path}.partial`
    try {
      const response = await fetcher(
        `https://huggingface.co/${EMBEDDING_MODEL.repository}/resolve/${EMBEDDING_MODEL.revision}/${file.path}`,
        {
          signal: signal
            ? AbortSignal.any([signal, AbortSignal.timeout(120_000)])
            : AbortSignal.timeout(120_000),
        },
      )
      if (!response.ok || !response.body) throw new Error('Model download failed.')
      const output = await open(temporary, 'w', 0o600)
      let bytes = 0
      const hash = hashFor(file)
      try {
        for await (const chunk of response.body) {
          bytes += chunk.length
          if (bytes > file.size) throw new Error('Unexpected model download size.')
          hash.update(chunk)
          await output.writeFile(chunk)
          progress(Math.floor(((complete + bytes) / total) * 100))
        }
      } finally {
        await output.close()
      }
      if (bytes !== file.size || hash.digest('hex') !== file.hash)
        throw new Error('Model download failed verification.')
      await rename(temporary, path)
      complete += file.size
    } finally {
      await rm(temporary, { force: true })
    }
  }
}
