// Changing any embedding or chunking setting requires a new index identity.
export const EMBEDDING_MODEL = {
  repository: 'Xenova/e5-small-v2',
  revision: '02af79985278377e65c724a76275707cb0333c70',
  dimensions: 384,
  identity: 'e5-small-v2:02af799:q8:ort1.21:tokens0.2:mean:normalized:passage-query:chunks-v1',
} as const

export function vectorBytes(value: unknown): Uint8Array {
  if (
    !Array.isArray(value) ||
    value.length !== EMBEDDING_MODEL.dimensions ||
    value.some((x) => typeof x !== 'number' || !Number.isFinite(x))
  )
    throw new Error('Invalid memory embedding.')
  const norm = Math.hypot(...value)
  if (!Number.isFinite(norm) || norm < 1e-10) throw new Error('Invalid memory embedding.')
  return new Uint8Array(new Float32Array(value.map((x) => x / norm)).buffer)
}

export function poolEmbedding(
  data: ArrayLike<number>,
  mask: readonly number[],
  dimensions: number,
): number[] {
  if (!mask.length || data.length !== mask.length * dimensions || !mask.some(Boolean))
    throw new Error('Invalid embedding output.')
  const pooled = new Array<number>(dimensions).fill(0)
  for (let row = 0; row < mask.length; row++) {
    if (!mask[row]) continue
    for (let d = 0; d < dimensions; d++) pooled[d] = pooled[d]! + data[row * dimensions + d]!
  }
  // Mean then normalization is identical to normalizing the masked sum.
  const norm = Math.hypot(...pooled)
  if (!Number.isFinite(norm) || norm < 1e-10) throw new Error('Invalid embedding output.')
  return pooled.map((value) => value / norm)
}
