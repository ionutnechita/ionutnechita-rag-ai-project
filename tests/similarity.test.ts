import { describe, expect, it } from "vitest"
import { bufferToEmbedding, cosineSimilarity, embeddingToBuffer, rankBySimilarity } from "@/lib/similarity"

describe("cosineSimilarity", () => {
  it("matches the textbook values", () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1)
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0)
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1)
    expect(cosineSimilarity([1, 2, 3], [4, 5, 6])).toBeCloseTo(32 / (Math.sqrt(14) * Math.sqrt(77)))
  })

  it("ignores vector magnitude", () => {
    expect(cosineSimilarity([1, 2, 3], [10, 20, 30])).toBeCloseTo(1)
  })

  it("returns 0 instead of NaN when undefined", () => {
    expect(cosineSimilarity([0, 0], [1, 1])).toBe(0)
    expect(cosineSimilarity([], [])).toBe(0)
    expect(cosineSimilarity([1, 2, 3], [1, 2])).toBe(0)
    expect(cosineSimilarity([Number.NaN, 1], [1, 1])).toBe(0)
  })
})

describe("embedding serialisation", () => {
  it("round-trips float32 values", () => {
    const values = [0, 1, -1, 0.5, 3.25, -1024.125]
    expect(Array.from(bufferToEmbedding(embeddingToBuffer(values)))).toEqual(values)
  })

  it("reads only the bytes of the buffer view, not the whole backing store", () => {
    const blob = embeddingToBuffer([1, 2, 3])
    const backing = Buffer.alloc(64, 0xff)
    blob.copy(backing, 5) // deliberately misaligned for Float32Array
    const view = backing.subarray(5, 5 + blob.length)
    expect(Array.from(bufferToEmbedding(view))).toEqual([1, 2, 3])
  })

  it("ignores trailing bytes that do not form a float", () => {
    const blob = Buffer.concat([embeddingToBuffer([7]), Buffer.from([1, 2])])
    expect(Array.from(bufferToEmbedding(blob))).toEqual([7])
  })
})

describe("rankBySimilarity", () => {
  const candidates = [
    { id: "orthogonal", embedding: [0, 1] },
    { id: "same", embedding: [2, 0] },
    { id: "close", embedding: [1, 0.2] },
    { id: "opposite", embedding: [-1, 0] },
    { id: "other-model", embedding: [1, 0, 0] },
    { id: "zero", embedding: [0, 0] },
  ]

  it("orders best first and applies the limit", () => {
    const ranked = rankBySimilarity([1, 0], candidates, 3)
    expect(ranked.map((r) => r.item.id)).toEqual(["same", "close", "orthogonal"])
    expect(ranked[0].similarity).toBeCloseTo(1)
  })

  it("skips embeddings with a different dimension", () => {
    const ranked = rankBySimilarity([1, 0], candidates, 100)
    expect(ranked).toHaveLength(5)
    expect(ranked.map((r) => r.item.id)).not.toContain("other-model")
    expect(ranked.at(-1)?.item.id).toBe("opposite")
  })

  it("returns nothing for an empty corpus or a non-positive limit", () => {
    expect(rankBySimilarity([1, 0], [], 5)).toEqual([])
    expect(rankBySimilarity([1, 0], candidates, 0)).toEqual([])
  })
})
