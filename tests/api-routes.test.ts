import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NextRequest } from "next/server"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { buildPdf } from "./helpers/pdf"
import { resetDatabase } from "./helpers/reset-database"

// The embedding model is the external boundary: no Ollama server is needed.
vi.mock("@/lib/ollama-client", () => ({
  createEmbedding: vi.fn(async (text: string) => [text.length, 1, 0]),
}))

let dir: string
let uploadDir: string
let db: typeof import("@/lib/database")

const params = <T>(value: T) => ({ params: Promise.resolve(value) })

const jsonRequest = (method: string, body?: unknown, rawBody?: string) =>
  new Request("http://localhost/api", {
    method,
    headers: { "Content-Type": "application/json" },
    body: rawBody ?? (body === undefined ? undefined : JSON.stringify(body)),
  })

const uploadRequest = (files: Array<{ name: string; content: string | Uint8Array; type?: string }>) => {
  const form = new FormData()
  for (const file of files) {
    form.append("files", new File([file.content as BlobPart], file.name, { type: file.type ?? "" }))
  }
  return new NextRequest("http://localhost/api/upload", { method: "POST", body: form })
}

const waitFor = async (condition: () => boolean) => {
  for (let i = 0; i < 200 && !condition(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  expect(condition()).toBe(true)
}

// Embeddings are created after the response was sent. A test that uploads a
// good file waits for them, so the background work never outlives the test.
const embedded = (documents: Array<{ id: string }>) =>
  waitFor(() => documents.every((document) => db.getDocumentById(document.id)?.status === "completed"))

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "rag-api-"))
  uploadDir = join(dir, "uploads")
  process.env.RAG_DB_PATH = join(dir, "data", "rag.db")
  process.env.RAG_UPLOAD_DIR = uploadDir
  vi.spyOn(console, "log").mockImplementation(() => {})
  db = await import("@/lib/database")
})

// Every test starts from an empty database and an empty upload directory.
beforeEach(async () => {
  await resetDatabase(db)
  rmSync(uploadDir, { recursive: true, force: true })
})

afterEach(() => {
  delete process.env.MAX_UPLOAD_MB
  delete process.env.PDF_MAX_PAGES
})

afterAll(() => {
  delete process.env.RAG_DB_PATH
  delete process.env.RAG_UPLOAD_DIR
  delete process.env.MAX_UPLOAD_MB
  rmSync(dir, { recursive: true, force: true })
})

describe("chat session routes", () => {
  it("creates sessions with a default or a given title and rejects bad ones", async () => {
    const { GET, POST } = await import("@/app/api/chat-sessions/route")

    const created = await POST(jsonRequest("POST", { title: "  Discuție  " }))
    expect(created.status).toBe(200)
    expect((await created.json()).session.title).toBe("Discuție")

    const noBody = await POST(new Request("http://localhost/api", { method: "POST" }))
    expect(noBody.status).toBe(200)
    expect((await noBody.json()).session.title).toBe("New Chat")

    expect((await POST(jsonRequest("POST", { title: 42 }))).status).toBe(400)
    expect((await POST(jsonRequest("POST", { title: "x".repeat(201) }))).status).toBe(400)

    const list = await (await GET()).json()
    expect(list.sessions).toHaveLength(2)
  })

  it("answers 404 for unknown sessions and 400 for bad input", async () => {
    const session = await import("@/app/api/chat-sessions/[sessionId]/route")
    const rename = await import("@/app/api/chat-sessions/[sessionId]/rename/route")
    const messages = await import("@/app/api/chat-sessions/[sessionId]/messages/route")
    const missing = params({ sessionId: "missing" })

    expect((await session.GET(jsonRequest("GET"), missing)).status).toBe(404)
    expect((await session.DELETE(jsonRequest("DELETE"), missing)).status).toBe(404)
    expect((await messages.GET(jsonRequest("GET"), missing)).status).toBe(404)
    expect((await rename.PATCH(jsonRequest("PATCH", { title: "x" }), missing)).status).toBe(404)

    const existing = params({ sessionId: db.createChatSession("a").id })
    expect((await rename.PATCH(jsonRequest("PATCH", undefined, "{not json"), existing)).status).toBe(400)
    expect((await rename.PATCH(jsonRequest("PATCH", { title: "   " }), existing)).status).toBe(400)
    expect((await rename.PATCH(jsonRequest("PATCH", ["x"]), existing)).status).toBe(400)

    expect((await rename.PATCH(jsonRequest("PATCH", { title: " Nou " }), existing)).status).toBe(200)
    expect((await (await session.GET(jsonRequest("GET"), existing)).json()).session.title).toBe("Nou")
    expect((await (await messages.GET(jsonRequest("GET"), existing)).json()).messages).toEqual([])
    expect((await session.DELETE(jsonRequest("DELETE"), existing)).status).toBe(200)
    expect((await session.DELETE(jsonRequest("DELETE"), existing)).status).toBe(404)
  })
})

describe("upload and document routes", () => {
  it("rejects invalid uploads without writing anything", async () => {
    const { POST } = await import("@/app/api/upload/route")

    const cases: Array<[number, Parameters<typeof uploadRequest>[0]]> = [
      [415, [{ name: "virus.exe", content: "MZ" }]],
      [415, [{ name: "page.html", content: "<script>alert(1)</script>", type: "text/plain" }]],
      [415, [{ name: "fake.pdf", content: "this is not a pdf", type: "application/pdf" }]],
      [415, [{ name: "binary.txt", content: new Uint8Array([1, 0, 2, 0]) }]],
      [400, [{ name: "empty.txt", content: "" }]],
      // One bad file rejects the whole request, including the good one before it.
      [415, [{ name: "ok.txt", content: "Text bun." }, { name: "bad.zip", content: "PK" }]],
    ]
    for (const [status, files] of cases) {
      const response = await POST(uploadRequest(files))
      expect(response.status).toBe(status)
      expect(typeof (await response.json()).error).toBe("string")
    }

    const noFiles = new NextRequest("http://localhost/api/upload", { method: "POST", body: new FormData() })
    expect((await POST(noFiles)).status).toBe(400)

    const notMultipart = new NextRequest("http://localhost/api/upload", { method: "POST", body: "plain" })
    expect((await POST(notMultipart)).status).toBe(400)

    const huge = new NextRequest("http://localhost/api/upload", {
      method: "POST",
      body: "x",
      headers: { "content-length": String(1024 * 1024 * 1024) },
    })
    expect((await POST(huge)).status).toBe(413)

    expect(existsSync(uploadDir) ? readdirSync(uploadDir) : []).toEqual([])
    expect(db.getAllDocuments()).toEqual([])
  })

  it("enforces the size limit", async () => {
    const { POST } = await import("@/app/api/upload/route")
    process.env.MAX_UPLOAD_MB = "0.001"
    const response = await POST(uploadRequest([{ name: "big.txt", content: "a".repeat(5000) }]))
    delete process.env.MAX_UPLOAD_MB
    expect(response.status).toBe(413)
    expect(existsSync(uploadDir) ? readdirSync(uploadDir) : []).toEqual([])
  })

  it("stops reading a streamed body without Content-Length once it exceeds the limit", async () => {
    const { POST } = await import("@/app/api/upload/route")
    const encoder = new TextEncoder()
    const filler = encoder.encode("a".repeat(64 * 1024))
    const total = 8 * 1024 * 1024
    let sent = 0

    // A multipart body that is produced on demand, as with chunked transfer encoding.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode('--b\r\nContent-Disposition: form-data; name="files"; filename="big.txt"\r\n\r\n'),
        )
      },
      pull(controller) {
        if (sent < total) {
          sent += filler.byteLength
          controller.enqueue(filler)
        } else {
          controller.enqueue(encoder.encode("\r\n--b--\r\n"))
          controller.close()
        }
      },
    })

    // Limit: 20 files of about 1 kB each plus 1 MB of multipart overhead.
    process.env.MAX_UPLOAD_MB = "0.001"
    const response = await POST(
      new NextRequest("http://localhost/api/upload", {
        method: "POST",
        body,
        headers: { "content-type": "multipart/form-data; boundary=b" },
        duplex: "half",
      }),
    )
    delete process.env.MAX_UPLOAD_MB

    expect(response.status).toBe(413)
    expect((await response.json()).error).toBe("Upload too large")
    expect(sent).toBeLessThan(total / 2)
  })

  it("keeps files inside the upload directory whatever the client names them", async () => {
    const { POST } = await import("@/app/api/upload/route")
    const outside = join(dir, "pwned.txt")

    const response = await POST(
      uploadRequest([
        { name: "../../pwned.txt", content: "Conținut inofensiv." },
        { name: "..\\..\\pwned.txt", content: "Conținut inofensiv." },
      ]),
    )
    expect(response.status).toBe(200)
    const body = await response.json()
    expect(body.documents.map((d: { name: string }) => d.name)).toEqual(["pwned.txt", "pwned.txt"])

    expect(existsSync(outside)).toBe(false)
    const stored = readdirSync(uploadDir)
    // Same name twice: two distinct files, nothing overwritten.
    expect(stored).toHaveLength(2)
    for (const name of stored) {
      expect(name).toMatch(/^[0-9a-f-]{36}-pwned\.txt$/)
    }
    for (const document of body.documents) {
      // The server's directory layout is not part of the API.
      expect(document).not.toHaveProperty("path")
      expect(db.getDocumentById(document.id)?.path.startsWith(uploadDir)).toBe(true)
    }
    await embedded(body.documents)
  })

  it("processes a text upload, embeds it and deletes it with its file", async () => {
    const { POST } = await import("@/app/api/upload/route")
    const documents = await import("@/app/api/documents/route")
    const { DELETE } = await import("@/app/api/documents/[documentId]/route")
    const progress = await import("@/app/api/progress/[documentId]/route")

    const response = await POST(
      uploadRequest([{ name: "Notițe.txt", content: "Prima propoziție. A doua propoziție.", type: "text/plain" }]),
    )
    expect(response.status).toBe(200)
    const { documents: uploaded, failures } = await response.json()
    expect(failures).toEqual([])
    expect(uploaded).toHaveLength(1)
    const [document] = uploaded
    expect(document).toMatchObject({ name: "Notițe.txt", type: "text/plain", chunks: 1, status: "processing" })
    const storedPath = db.getDocumentById(document.id)!.path
    expect(readFileSync(storedPath, "utf-8")).toBe("Prima propoziție. A doua propoziție.")

    await waitFor(() => db.getDocumentById(document.id)?.status === "completed")
    const listed = await (await documents.GET()).json()
    expect(listed.documents.map((d: { id: string }) => d.id)).toContain(document.id)
    expect(JSON.stringify(listed)).not.toContain(uploadDir)

    const id = params({ documentId: document.id })
    const state = await progress.GET(new NextRequest("http://localhost/api"), id)
    expect(await state.json()).toEqual({ id: document.id, status: "completed", progress: 100 })

    const results = await db.searchSimilarChunks("propoziție", 50)
    expect(results.some((r) => r.documentId === document.id && r.content.includes("[Sursă: Notițe.txt]"))).toBe(true)

    expect((await DELETE(jsonRequest("DELETE"), id)).status).toBe(200)
    expect(existsSync(storedPath)).toBe(false)
    expect(db.getDocumentById(document.id)).toBeNull()
    expect((await DELETE(jsonRequest("DELETE"), id)).status).toBe(404)
    expect((await progress.GET(new NextRequest("http://localhost/api"), id)).status).toBe(404)
  })

  it("reports files without text and removes them, keeping the good ones", async () => {
    const { POST } = await import("@/app/api/upload/route")
    const mixed = await POST(
      uploadRequest([
        { name: "blank.txt", content: " \n \n" },
        { name: "broken.xml", content: "<a><b></a>" },
        { name: "bun.xml", content: "<a>Text util.</a>" },
      ]),
    )
    expect(mixed.status).toBe(200)
    const body = await mixed.json()
    expect(body.documents.map((d: { name: string }) => d.name)).toEqual(["bun.xml"])
    expect(body.failures).toEqual([
      { name: "blank.txt", error: "No text could be extracted" },
      { name: "broken.xml", error: "Failed to process file" },
    ])
    expect(readdirSync(uploadDir)).toHaveLength(1)

    const onlyBad = await POST(uploadRequest([{ name: "blank.txt", content: "   " }]))
    expect(onlyBad.status).toBe(422)
    expect(readdirSync(uploadDir)).toHaveLength(1)
    await embedded(body.documents)
  })

  it("refuses a PDF without text, such as a scan, and one that cannot be parsed, and removes both", async () => {
    const { POST } = await import("@/app/api/upload/route")
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    // The same pages as buildPdf writes, with nothing drawn on them.
    const scan = Buffer.from(buildPdf(2).toString("latin1").replace(/\(Pagina \d\)/g, "()       "), "latin1")
    const broken = Buffer.from("%PDF-1.4\nnot really a PDF\n%%EOF\n", "latin1")

    const response = await POST(
      uploadRequest([
        { name: "scan.pdf", content: scan, type: "application/pdf" },
        { name: "stricat.pdf", content: broken, type: "application/pdf" },
      ]),
    )
    expect(response.status).toBe(422)
    expect((await response.json()).failures).toEqual([
      { name: "scan.pdf", error: "No text could be extracted" },
      { name: "stricat.pdf", error: "Failed to process file" },
    ])
    expect(readdirSync(uploadDir)).toEqual([])
    expect(db.getAllDocuments()).toEqual([])
    errors.mockRestore()
  })

  it("stops quietly when a document is deleted while its embeddings are being created", async () => {
    const { POST } = await import("@/app/api/upload/route")
    const { DELETE } = await import("@/app/api/documents/[documentId]/route")
    const { createEmbedding } = await import("@/lib/ollama-client")
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})

    // The embedding model answers only when the test lets it.
    let answer = () => {}
    let asked = 0
    vi.mocked(createEmbedding).mockImplementation(async (text: string) => {
      asked++
      await new Promise<void>((resolve) => (answer = resolve))
      return [text.length, 1, 0]
    })

    try {
      const paragraphs = Array.from({ length: 40 }, (_, i) => `Paragraful ${i}. ${"Text de umplutură. ".repeat(40)}`)
      const response = await POST(uploadRequest([{ name: "lung.txt", content: paragraphs.join("\n\n") }]))
      const [document] = (await response.json()).documents
      expect(document.chunks).toBeGreaterThan(1)
      await waitFor(() => asked === 1)

      const deleted = await DELETE(jsonRequest("DELETE"), params({ documentId: document.id }))
      expect(deleted.status).toBe(200)
      answer()
      await new Promise((resolve) => setTimeout(resolve, 50))

      // No further chunk is sent to the model, nothing is left behind and nothing is reported as failed.
      expect(asked).toBe(1)
      expect(readdirSync(uploadDir)).toEqual([])
      expect(db.getAllDocuments()).toEqual([])
      expect(await db.searchSimilarChunks("Paragraful", 5)).toEqual([])
      expect(errors.mock.calls).toEqual([])
    } finally {
      vi.mocked(createEmbedding).mockImplementation(async (text: string) => [text.length, 1, 0])
      errors.mockRestore()
    }
  })

  it("answers 422 for a PDF with too many pages and removes it", async () => {
    const { POST } = await import("@/app/api/upload/route")
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    process.env.PDF_MAX_PAGES = "2"

    const tooLong = await POST(uploadRequest([{ name: "lung.pdf", content: buildPdf(3), type: "application/pdf" }]))
    expect(tooLong.status).toBe(422)
    expect(await tooLong.json()).toEqual({
      error: "lung.pdf: PDF has too many pages (limit 2)",
      failures: [{ name: "lung.pdf", error: "PDF has too many pages (limit 2)" }],
    })
    expect(readdirSync(uploadDir)).toEqual([])
    expect(db.getAllDocuments()).toEqual([])
    errors.mockRestore()

    const fits = await POST(uploadRequest([{ name: "scurt.pdf", content: buildPdf(2), type: "application/pdf" }]))
    expect(fits.status).toBe(200)
    await embedded((await fits.json()).documents)
  })

  it("never deletes a file outside the upload directory", async () => {
    const { DELETE } = await import("@/app/api/documents/[documentId]/route")
    const victim = join(dir, "victim.txt")
    writeFileSync(victim, "keep me")
    await db.saveDocument({ id: "evil", name: "x", type: "text/plain", size: 1, path: victim, chunks: 0 })

    expect((await DELETE(jsonRequest("DELETE"), params({ documentId: "evil" }))).status).toBe(200)
    expect(existsSync(victim)).toBe(true)
  })

  it("stores a long non-ASCII file name", async () => {
    const { POST } = await import("@/app/api/upload/route")
    const response = await POST(uploadRequest([{ name: "я".repeat(119) + ".txt", content: "Text scurt." }]))
    expect(response.status).toBe(200)

    const [document] = (await response.json()).documents
    expect(document.name).toMatch(/^я+\.txt$/)
    expect(readdirSync(uploadDir).filter((name) => name.startsWith(document.id))).toHaveLength(1)
    await embedded([document])
  })
})
