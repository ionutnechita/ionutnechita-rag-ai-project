import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NextRequest } from "next/server"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { buildPdf } from "./helpers/pdf"

// Counts the PDF worker threads that are alive at the same time.
const workers = vi.hoisted(() => ({ live: 0, most: 0, started: 0 }))

vi.mock("worker_threads", async (importOriginal) => {
  const actual = await importOriginal<typeof import("worker_threads")>()
  class CountedWorker extends actual.Worker {
    constructor(...args: ConstructorParameters<typeof actual.Worker>) {
      super(...args)
      workers.started++
      workers.live++
      workers.most = Math.max(workers.most, workers.live)
      this.once("exit", () => {
        workers.live--
      })
    }
  }
  return { ...actual, default: { ...actual, Worker: CountedWorker }, Worker: CountedWorker }
})

vi.mock("@/lib/ollama-client", () => ({
  createEmbedding: vi.fn(async (text: string) => [text.length, 1, 0]),
}))

let dir: string
let db: typeof import("@/lib/database")

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "rag-pdf-queue-"))
  process.env.RAG_DB_PATH = join(dir, "data", "rag.db")
  process.env.RAG_UPLOAD_DIR = join(dir, "uploads")
  vi.spyOn(console, "log").mockImplementation(() => {})
  db = await import("@/lib/database")
})

afterAll(() => {
  delete process.env.RAG_DB_PATH
  delete process.env.RAG_UPLOAD_DIR
  delete process.env.PDF_MAX_CONCURRENT
  rmSync(dir, { recursive: true, force: true })
})

const upload = async (name: string, pages: number) => {
  const { POST } = await import("@/app/api/upload/route")
  const form = new FormData()
  form.append("files", new File([buildPdf(pages) as BlobPart], name, { type: "application/pdf" }))
  return POST(new NextRequest("http://localhost/api/upload", { method: "POST", body: form }))
}

describe("concurrent PDF uploads", () => {
  it("parses at most PDF_MAX_CONCURRENT PDFs at a time; the others wait and still succeed", async () => {
    process.env.PDF_MAX_CONCURRENT = "2"

    const responses = await Promise.all(Array.from({ length: 7 }, (_, i) => upload(`doc-${i}.pdf`, 40 + i)))

    expect(responses.map((response) => response.status)).toEqual(Array(7).fill(200))
    const documents = (await Promise.all(responses.map((response) => response.json()))).flatMap((body) => body.documents)
    expect(documents.map((document) => document.name).sort()).toEqual(
      Array.from({ length: 7 }, (_, i) => `doc-${i}.pdf`),
    )
    expect(workers.started).toBe(7)
    expect(workers.most).toBe(2)
    expect(workers.live).toBe(0)

    // The embeddings are created after the response; do not let them outlive the test.
    for (let i = 0; i < 300 && !documents.every((d) => db.getDocumentById(d.id)?.status === "completed"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  })

  it("parses two PDFs at a time by default", async () => {
    delete process.env.PDF_MAX_CONCURRENT
    workers.most = 0

    const responses = await Promise.all(Array.from({ length: 5 }, (_, i) => upload(`default-${i}.pdf`, 40)))

    expect(responses.map((response) => response.status)).toEqual(Array(5).fill(200))
    expect(workers.most).toBe(2)

    const documents = (await Promise.all(responses.map((response) => response.json()))).flatMap((body) => body.documents)
    for (let i = 0; i < 300 && !documents.every((d) => db.getDocumentById(d.id)?.status === "completed"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  })
})
