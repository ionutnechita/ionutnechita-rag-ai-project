import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NextRequest } from "next/server"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

let dir: string
let db: typeof import("@/lib/database")
let GET: typeof import("@/app/api/progress/stream/route").GET

const decoder = new TextDecoder()

const open = async (signal?: AbortSignal) => {
  const response = await GET(new NextRequest("http://localhost/api/progress/stream", { signal }))
  const reader = response.body!.getReader()
  const next = async () => {
    const { done, value } = await reader.read()
    return done ? null : JSON.parse(decoder.decode(value).replace(/^data: /, ""))
  }
  return { response, reader, next }
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "rag-sse-"))
  process.env.RAG_DB_PATH = join(dir, "rag.db")
  db = await import("@/lib/database")
  ;({ GET } = await import("@/app/api/progress/stream/route"))
  await db.saveDocument({ id: "d1", name: "a.txt", type: "text/plain", size: 1, path: "/x/a.txt", chunks: 1 })
})

afterAll(() => {
  delete process.env.RAG_DB_PATH
  rmSync(dir, { recursive: true, force: true })
})

beforeEach(async () => {
  await db.updateDocumentProgress("d1", 0, "processing")
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe("GET /api/progress/stream", () => {
  it("sends the current state, then updates, and closes when every document is done", async () => {
    const { response, next } = await open()
    expect(response.headers.get("content-type")).toBe("text/event-stream")

    expect(await next()).toMatchObject({ type: "initial", documents: [{ id: "d1", status: "processing", progress: 0 }] })

    await db.updateDocumentProgress("d1", 50)
    await vi.advanceTimersByTimeAsync(1000)
    expect(await next()).toMatchObject({ type: "update", documents: [{ id: "d1", progress: 50 }] })

    await db.updateDocumentProgress("d1", 100, "completed")
    await vi.advanceTimersByTimeAsync(1000)
    expect(await next()).toMatchObject({ type: "update", documents: [{ id: "d1", status: "completed" }] })

    expect(await next()).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("stops polling when the client disconnects", async () => {
    const controller = new AbortController()
    const { next } = await open(controller.signal)
    expect(await next()).toMatchObject({ type: "initial" })
    expect(vi.getTimerCount()).toBe(1)

    controller.abort()
    expect(await next()).toBeNull()
    expect(vi.getTimerCount()).toBe(0)

    // A second abort-like event after completion must not throw.
    await vi.advanceTimersByTimeAsync(5000)
  })

  it("stops polling when the response body is cancelled", async () => {
    const { reader, next } = await open()
    expect(await next()).toMatchObject({ type: "initial" })
    expect(vi.getTimerCount()).toBe(1)

    await reader.cancel()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("does not start polling for a request that is already aborted", async () => {
    const { next } = await open(AbortSignal.abort())
    expect(await next()).toBeNull()
    expect(vi.getTimerCount()).toBe(0)
  })
})
