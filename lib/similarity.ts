/**
 * Cosine similarity of two vectors, in [-1, 1].
 * Returns 0 when it is undefined (different dimensions, an empty or all-zero
 * vector, or non-finite components) so callers never have to sort NaN.
 */
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length === 0 || a.length !== b.length) {
    return 0
  }

  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }

  const similarity = dot / (Math.sqrt(normA) * Math.sqrt(normB))
  return Number.isFinite(similarity) ? similarity : 0
}

/** Serialises an embedding as little-endian float32 values for a BLOB column. */
export function embeddingToBuffer(embedding: ArrayLike<number>): Buffer {
  const buffer = Buffer.alloc(embedding.length * 4)
  for (let i = 0; i < embedding.length; i++) {
    buffer.writeFloatLE(embedding[i], i * 4)
  }
  return buffer
}

/**
 * Reads back a BLOB written by embeddingToBuffer. Honours the buffer's offset
 * and length: a Node Buffer may be a view into a larger pooled ArrayBuffer, so
 * wrapping `buffer.buffer` directly can return unrelated bytes.
 */
export function bufferToEmbedding(buffer: Buffer): Float32Array {
  const length = Math.floor(buffer.byteLength / 4)
  const embedding = new Float32Array(length)
  for (let i = 0; i < length; i++) {
    embedding[i] = buffer.readFloatLE(i * 4)
  }
  return embedding
}

/**
 * Returns the `limit` candidates most similar to `query`, best first.
 * Candidates whose embedding has another dimension (created with a different
 * embedding model) are skipped because their score would be meaningless.
 */
export function rankBySimilarity<T extends { embedding: ArrayLike<number> }>(
  query: ArrayLike<number>,
  candidates: readonly T[],
  limit: number,
): Array<{ item: T; similarity: number }> {
  if (!Number.isFinite(limit) || limit <= 0) {
    return []
  }

  return candidates
    .filter((candidate) => candidate.embedding.length === query.length)
    .map((item) => ({ item, similarity: cosineSimilarity(query, item.embedding) }))
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, Math.floor(limit))
}
