import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Tokenizer } from '@huggingface/tokenizers'
import { InferenceSession, Tensor } from 'onnxruntime-node'
import { chunkMemory } from './retrieval'
import { ensureModel } from './model-files'
import { EMBEDDING_MODEL, poolEmbedding, vectorBytes } from './model'

export class LocalEmbedding {
  private session: InferenceSession | null = null
  private tokenizer: Tokenizer | null = null
  async load(directory: string, download: boolean, progress?: (n: number) => void): Promise<void> {
    await ensureModel(directory, download, progress)
    // Only read the verified local files. No inference API or remote tokenizer.
    this.tokenizer = new Tokenizer(
      JSON.parse(await readFile(join(directory, 'tokenizer.json'), 'utf8')),
      JSON.parse(await readFile(join(directory, 'tokenizer_config.json'), 'utf8')),
    )
    this.session = await InferenceSession.create(join(directory, 'onnx/model_quantized.onnx'), {
      executionProviders: ['cpu'],
      intraOpNumThreads: 2,
      interOpNumThreads: 1,
    })
  }
  chunks(title: string, body: string) {
    if (!this.tokenizer) throw new Error('Search model is not ready.')
    return chunkMemory(
      title,
      body,
      (value) => this.tokenizer!.encode(value, { add_special_tokens: true }).ids.length,
    )
  }
  async embed(input: string): Promise<number[]> {
    if (!this.session || !this.tokenizer) throw new Error('Search model is not ready.')
    const tokens = this.tokenizer.encode(input, {
      add_special_tokens: true,
      return_token_type_ids: true,
    })
    if (tokens.ids.length > 512) throw new Error('Search input is too long.')
    const tensor = (data: number[]) =>
      new Tensor('int64', BigInt64Array.from(data, BigInt), [1, data.length])
    const outputs = await this.session.run({
      input_ids: tensor(tokens.ids),
      attention_mask: tensor(tokens.attention_mask),
      token_type_ids: tensor(tokens.token_type_ids),
    })
    const hidden = outputs.last_hidden_state
    if (
      !hidden ||
      hidden.dims.length !== 3 ||
      hidden.dims[0] !== 1 ||
      hidden.dims[1] !== tokens.ids.length ||
      hidden.dims[2] !== EMBEDDING_MODEL.dimensions ||
      !(hidden.data instanceof Float32Array)
    )
      throw new Error('Unexpected embedding output.')
    const vector = poolEmbedding(hidden.data, tokens.attention_mask, EMBEDDING_MODEL.dimensions)
    vectorBytes(vector)
    return vector
  }
  async dispose(): Promise<void> {
    await this.session?.release()
    this.session = null
    this.tokenizer = null
  }
}
