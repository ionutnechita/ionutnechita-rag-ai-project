import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { DocumentLimitError, processDocument, xmlToText } from "@/lib/document-processor"
import { buildPdf } from "./helpers/pdf"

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

  describe("PDF limits", () => {
    afterEach(() => {
      delete process.env.PDF_MAX_PAGES
      delete process.env.PDF_TIMEOUT_SECONDS
      delete process.env.PDF_WORKER_MEMORY_MB
      vi.restoreAllMocks()
    })

    it("reads every page of a PDF within the page limit", async () => {
      const path = join(dir, "three.pdf")
      await writeFile(path, buildPdf(3))
      process.env.PDF_MAX_PAGES = "3"

      const chunks = await processDocument(path, "application/pdf", "three.pdf")
      expect(chunks).toHaveLength(1)
      expect(chunks[0].content).toContain("Pagina 1\nPagina 2\nPagina 3")
    })

    it("refuses a PDF with more pages than the limit, logging one line and no stack trace", async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {})
      const warnings = vi.spyOn(console, "warn").mockImplementation(() => {})
      const path = join(dir, "four.pdf")
      await writeFile(path, buildPdf(4))
      process.env.PDF_MAX_PAGES = "3"

      const failure = await processDocument(path, "application/pdf", "four.pdf").catch((error) => error)
      expect(failure).toBeInstanceOf(DocumentLimitError)
      expect(failure.message).toBe("PDF has too many pages (limit 3)")

      expect(errors).not.toHaveBeenCalled()
      expect(warnings.mock.calls).toEqual([["Document refused: four.pdf: PDF has too many pages (limit 3)"]])
    })

    it("still logs the error of a PDF that cannot be parsed", async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {})
      const path = join(dir, "broken.pdf")
      await writeFile(path, "%PDF-1.4\nnot really a PDF")

      const failure = await processDocument(path, "application/pdf", "broken.pdf").catch((error) => error)
      expect(failure).toBeInstanceOf(Error)
      expect(failure).not.toBeInstanceOf(DocumentLimitError)
      expect(errors).toHaveBeenCalledTimes(1)
    })

    it("gives up, and stops the parser, when extraction exceeds the time limit", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {})
      const path = join(dir, "slow.pdf")
      await writeFile(path, buildPdf(3000))
      process.env.PDF_TIMEOUT_SECONDS = "0.05"

      const started = Date.now()
      const failure = await processDocument(path, "application/pdf", "slow.pdf").catch((error) => error)
      expect(failure).toBeInstanceOf(DocumentLimitError)
      expect(failure.message).toBe("PDF text extraction took too long (limit 0.05 s)")
      expect(Date.now() - started).toBeLessThan(2000)

      // The parser is gone: nothing keeps using the CPU after the rejection.
      const before = process.cpuUsage()
      await new Promise((resolve) => setTimeout(resolve, 300))
      const used = process.cpuUsage(before)
      expect((used.user + used.system) / 1000).toBeLessThan(150)
    })

    it("refuses a PDF that needs more memory than the parser may use, without stopping the server", async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {})
      vi.spyOn(console, "warn").mockImplementation(() => {})
      const path = join(dir, "hungry.pdf")
      await writeFile(path, buildPdf(3))
      // Less than the PDF library itself needs.
      process.env.PDF_WORKER_MEMORY_MB = "4"

      const failure = await processDocument(path, "application/pdf", "hungry.pdf").catch((error) => error)
      expect(failure).toBeInstanceOf(DocumentLimitError)
      expect(failure.message).toBe("PDF needs too much memory to parse (limit 4 MB)")
      expect(errors).not.toHaveBeenCalled()

      // The next document is parsed as usual.
      delete process.env.PDF_WORKER_MEMORY_MB
      expect(await processDocument(path, "application/pdf", "hungry.pdf")).toHaveLength(1)
    })

    it("falls back to the defaults for unusable settings", async () => {
      process.env.PDF_MAX_PAGES = "zero"
      process.env.PDF_TIMEOUT_SECONDS = "-1"
      const chunks = await processDocument(join(__dirname, "fixtures", "hello.pdf"), "application/pdf", "hello.pdf")
      expect(chunks[0].content).toContain("Salut din PDF")
    })

    it("does not refuse every PDF when the time limit is longer than a timer can wait", async () => {
      // Node timers hold at most 2^31-1 ms; beyond that they fire at once.
      process.env.PDF_TIMEOUT_SECONDS = "3000000"
      const chunks = await processDocument(join(__dirname, "fixtures", "hello.pdf"), "application/pdf", "hello.pdf")
      expect(chunks[0].content).toContain("Salut din PDF")
    })
  })

  it("rejects unsupported types", async () => {
    await expect(processDocument(join(dir, "x.bin"), "application/zip", "x.bin")).rejects.toThrow(/Unsupported/)
  })
})
