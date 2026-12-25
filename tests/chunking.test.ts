import { describe, expect, it } from "vitest"
import { normalizeText, splitIntoChunks } from "@/lib/chunking"

const words = (text: string) => text.split(/\s+/).filter(Boolean)

describe("normalizeText", () => {
  it("composes decomposed Romanian diacritics", () => {
    const decomposed = "ma\u0306na\u0306sti\u0306re s\u0326i t\u0326ara\u0306"
    expect(normalizeText(decomposed)).toBe("mănăstĭre și țară")
  })

  it("collapses blanks, unifies newlines and strips NUL bytes", () => {
    expect(normalizeText("  a \t b\u0000\r\nc\n\n\n\nd\u00a0e  ")).toBe("a b\nc\n\nd e")
  })
})

describe("splitIntoChunks", () => {
  it("returns no chunks for empty or blank input", () => {
    expect(splitIntoChunks("")).toEqual([])
    expect(splitIntoChunks(" \n\t ")).toEqual([])
  })

  it("keeps a short text as one chunk with its punctuation", () => {
    const text = "Prețul este 3.14 lei! Vezi raport.pdf pentru detalii? Da."
    expect(splitIntoChunks(text)).toEqual([text])
  })

  it("never exceeds the chunk size", () => {
    const text = Array.from({ length: 200 }, (_, i) => `Propoziția numărul ${i} conține câteva cuvinte.`).join(" ")
    const chunks = splitIntoChunks(text, 300, 60)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(300)
    }
  })

  it("keeps every word, in order, and overlaps consecutive chunks", () => {
    const text = Array.from({ length: 120 }, (_, i) => `Fraza ${i} are șapte cuvinte în total.`).join(" ")
    const chunks = splitIntoChunks(text, 250, 50)

    let rebuilt = chunks[0]
    for (let i = 1; i < chunks.length; i++) {
      const previous = chunks[i - 1]
      const current = chunks[i]
      // Longest suffix of the previous chunk that prefixes the current one.
      let shared = 0
      for (let n = Math.min(previous.length, current.length); n > 0; n--) {
        if (previous.endsWith(current.slice(0, n))) {
          shared = n
          break
        }
      }
      expect(shared).toBeGreaterThan(0)
      expect(shared).toBeLessThanOrEqual(50)
      rebuilt += current.slice(shared)
    }

    expect(words(rebuilt)).toEqual(words(text))
  })

  it("splits text without sentence punctuation on word boundaries", () => {
    const text = Array.from({ length: 500 }, (_, i) => `cuvânt${i}`).join(" ")
    const chunks = splitIntoChunks(text, 200, 0)
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(200)
    }
    expect(words(chunks.join(" "))).toEqual(words(text))
  })

  it("hard-splits a single word longer than the chunk size without losing characters", () => {
    const text = "ș".repeat(450) + "😀".repeat(30)
    const chunks = splitIntoChunks(text, 100, 0)
    expect(chunks.join("")).toBe(text)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(100)
      // No lone surrogates.
      expect(chunk.isWellFormed()).toBe(true)
    }
  })

  it("terminates when the chunk size cannot hold a surrogate pair", () => {
    const chunks = splitIntoChunks("a😀b", 1, 0)
    expect(chunks.join("")).toBe("a😀b")
    for (const chunk of chunks) {
      expect(chunk.length).toBe(1)
    }
  })

  it("does not produce overlap when overlap is 0", () => {
    const text = Array.from({ length: 50 }, (_, i) => `Unu doi trei ${i}.`).join(" ")
    const chunks = splitIntoChunks(text, 100, 0)
    expect(chunks.join(" ")).toBe(text)
  })

  it("rejects invalid sizes", () => {
    expect(() => splitIntoChunks("a", 0, 0)).toThrow(RangeError)
    expect(() => splitIntoChunks("a", 100, 100)).toThrow(RangeError)
    expect(() => splitIntoChunks("a", 100, -1)).toThrow(RangeError)
  })
})
