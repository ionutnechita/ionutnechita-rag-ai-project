import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { processDocument, xmlToText } from "@/lib/document-processor"

let dir: string

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "rag-docs-"))
})

afterAll(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe("xmlToText", () => {
  it("extracts text nodes in order and ignores attributes", async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <factură id="42" monedă="RON">
        <client tip="pf">Ștefan Țăranu</client>
        <linie cantitate="2">Pâine <b>albă</b></linie>
        <gol/>
      </factură>`
    const text = await xmlToText(xml)
    expect(text).toContain("Ștefan Țăranu")
    expect(text).toContain("Pâine")
    expect(text).toContain("albă")
    expect(text).not.toContain("42")
    expect(text).not.toContain("RON")
    expect(text.indexOf("Ștefan")).toBeLessThan(text.indexOf("Pâine"))
  })

  it("rejects malformed XML", async () => {
    await expect(xmlToText("<a><b></a>")).rejects.toThrow()
  })

  it("does not expand custom entities", async () => {
    const xml = `<?xml version="1.0"?><!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/hostname">]><a>ok &x;</a>`
    const text = await xmlToText(xml).catch(() => "")
    expect(text === "" || text.startsWith("ok")).toBe(true)
    expect(text.length).toBeLessThan(20)
  })
})

describe("processDocument", () => {
  it("chunks a UTF-8 text file and tags every chunk with its source", async () => {
    const path = join(dir, "note.txt")
    const body = Array.from({ length: 80 }, (_, i) => `Rândul ${i} vorbește despre țări și orașe.`).join(" ")
    await writeFile(path, body, "utf-8")

    const chunks = await processDocument(path, "text/plain", "note.txt")
    expect(chunks.length).toBeGreaterThan(1)
    chunks.forEach((chunk, index) => {
      expect(chunk.content.startsWith("[Sursă: note.txt]\n\n")).toBe(true)
      expect(chunk.metadata).toEqual({
        fileName: "note.txt",
        fileType: "text/plain",
        chunkIndex: index,
        totalChunks: chunks.length,
        source: "note.txt",
      })
    })
  })

  it("processes XML files", async () => {
    const path = join(dir, "doc.xml")
    await writeFile(path, "<doc><p>Primul paragraf.</p><p>Al doilea paragraf.</p></doc>", "utf-8")
    const chunks = await processDocument(path, "application/xml", "doc.xml")
    expect(chunks).toHaveLength(1)
    expect(chunks[0].content).toContain("Primul paragraf. Al doilea paragraf.")
  })

  it("returns no chunks for an empty file", async () => {
    const path = join(dir, "empty.txt")
    await writeFile(path, "  \n", "utf-8")
    expect(await processDocument(path, "text/plain", "empty.txt")).toEqual([])
  })

  it("extracts text from a PDF", async () => {
    const chunks = await processDocument(join(__dirname, "fixtures", "hello.pdf"), "application/pdf", "hello.pdf")
    expect(chunks).toHaveLength(1)
    expect(chunks[0].content).toContain("Salut din PDF")
  })

  it("rejects unsupported types", async () => {
    await expect(processDocument(join(dir, "x.bin"), "application/zip", "x.bin")).rejects.toThrow(/Unsupported/)
  })
})
