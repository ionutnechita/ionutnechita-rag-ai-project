import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Database from "better-sqlite3"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import type { ProcessedChunk } from "@/lib/document-processor"
import { resetDatabase } from "./helpers/reset-database"

type Db = typeof import("@/lib/database")

let dir: string
let dbPath: string
let db: Db

const chunk = (fileName: string, index: number, total: number, text: string): ProcessedChunk => ({
  content: text,
  metadata: { fileName, fileType: "text/plain", chunkIndex: index, totalChunks: total, source: fileName },
})

const document = (id: string, name = `${id}.txt`) => ({
  id,
  name,
  type: "text/plain",
  size: 10,
  path: `/tmp/${name}`,
  chunks: 2,
})

// Deterministic fake embeddings: one axis per keyword.
const keywords = ["pisică", "câine", "pește"]
const embed = async (text: string) => keywords.map((word) => (text.includes(word) ? 1 : 0))

const raw = <T>(sql: string, ...params: unknown[]) => {
  const connection = new Database(dbPath, { readonly: true })
  try {
    return connection.prepare(sql).all(...params) as T[]
  } finally {
    connection.close()
  }
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "rag-db-"))
  // A nested directory that does not exist yet: the module must create it.
  dbPath = join(dir, "nested", "data", "test.db")
  process.env.RAG_DB_PATH = dbPath
  vi.spyOn(console, "log").mockImplementation(() => {})
  db = await import("@/lib/database")
})

// Every test starts from an empty database, whatever ran before it.
beforeEach(async () => {
  await resetDatabase(db)
})

afterAll(() => {
  delete process.env.RAG_DB_PATH
  rmSync(dir, { recursive: true, force: true })
})

describe("schema", () => {
  it("is created on first start and matches scripts/init-database.sql", () => {
    const fromScript = new Database(":memory:")
    fromScript.exec(readFileSync(join(__dirname, "..", "scripts", "init-database.sql"), "utf-8"))
    const query = "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name"
    type Entry = { type: string; name: string; sql: string }
    const squash = (entries: Entry[]) => entries.map((e) => ({ ...e, sql: e.sql.replace(/\s+/g, " ") }))
    const expected = squash(fromScript.prepare(query).all() as Entry[])
    fromScript.close()

    expect(expected.length).toBeGreaterThan(4)
    expect(squash(raw<Entry>(query))).toEqual(expected)
  })
})

describe("chat sessions", () => {
  it("creates, lists, renames and deletes sessions", () => {
    const session = db.createChatSession("Întrebări")
    expect(db.getChatSession(session.id)?.title).toBe("Întrebări")
    expect(db.getAllChatSessions().map((s) => s.id)).toContain(session.id)

    expect(db.updateChatSessionTitle(session.id, "Țări")).toBe(true)
    expect(db.getChatSession(session.id)?.title).toBe("Țări")

    expect(db.deleteChatSession(session.id)).toBe(true)
    expect(db.getChatSession(session.id)).toBeNull()
  })

  it("returns timestamps as ISO 8601 UTC, the same from every query", async () => {
    const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/
    const session = db.createChatSession("timp")
    db.saveChatMessage({ sessionId: session.id, role: "user", content: "x" })
    await db.saveDocument(document("doc-time"))

    const stored = db.getChatSession(session.id)!
    const listed = db.getAllChatSessions().find((s) => s.id === session.id)!
    expect(stored.createdAt).toMatch(iso)
    expect(stored.updatedAt).toMatch(iso)
    expect(listed).toEqual(stored)
    expect(db.getChatMessages(session.id)[0].createdAt).toMatch(iso)
    expect(db.getDocumentById("doc-time")?.createdAt).toMatch(iso)
    expect(db.getAllDocuments().find((d) => d.id === "doc-time")?.createdAt).toMatch(iso)
    // Parsed as UTC: within a minute of now, whatever the local time zone is.
    expect(Math.abs(Date.parse(stored.createdAt) - Date.now())).toBeLessThan(60_000)

    db.deleteChatSession(session.id)
    await db.deleteDocument("doc-time")
  })

  it("reports missing sessions instead of silently succeeding", () => {
    expect(db.getChatSession("nope")).toBeNull()
    expect(db.updateChatSessionTitle("nope", "x")).toBe(false)
    expect(db.deleteChatSession("nope")).toBe(false)
  })

  it("treats SQL metacharacters as data", () => {
    const title = `x'); DROP TABLE chat_sessions; --`
    const session = db.createChatSession(title)
    expect(db.getChatSession(session.id)?.title).toBe(title)
    expect(db.getChatSession(`' OR '1'='1`)).toBeNull()
    db.deleteChatSession(session.id)
  })

  it("returns messages in insertion order and removes them with the session", () => {
    const session = db.createChatSession()
    const other = db.createChatSession()
    for (let i = 0; i < 6; i++) {
      db.saveChatMessage({ sessionId: session.id, role: i % 2 ? "assistant" : "user", content: `m${i}` })
    }
    db.saveChatMessage({ sessionId: other.id, role: "user", content: "kept" })

    expect(db.getChatMessages(session.id).map((m) => m.content)).toEqual(["m0", "m1", "m2", "m3", "m4", "m5"])

    db.deleteChatSession(session.id)
    expect(db.getChatMessages(session.id)).toEqual([])
    expect(raw("SELECT id FROM chat_messages WHERE session_id = ?", session.id)).toEqual([])
    expect(db.getChatMessages(other.id).map((m) => m.content)).toEqual(["kept"])
    db.deleteChatSession(other.id)
  })

  it("refuses messages for a session that does not exist", () => {
    expect(() => db.saveChatMessage({ sessionId: "ghost", role: "user", content: "x" })).toThrow(/FOREIGN KEY/)
  })
})

describe("documents and search", () => {
  // doc-a: two chunks (pisică + câine, pește); doc-b: one chunk (pisică).
  const indexTwoDocuments = async () => {
    await db.saveDocument(document("doc-a"))
    await db.saveDocument(document("doc-b"))
    await db.saveEmbeddings(
      "doc-a",
      [chunk("doc-a.txt", 0, 2, "o pisică și un câine"), chunk("doc-a.txt", 1, 2, "doar un pește")],
      embed,
    )
    await db.saveEmbeddings("doc-b", [chunk("doc-b.txt", 0, 1, "numai pisică")], embed)
  }

  it("returns no results, without calling the embedding model, when nothing is indexed", async () => {
    const spy = vi.fn(embed)
    expect(await db.searchSimilarChunks("pisică", 5, spy)).toEqual([])
    expect(spy).not.toHaveBeenCalled()
  })

  it("stores embeddings, tracks progress and ranks chunks by similarity", async () => {
    await db.saveDocument(document("doc-a"))
    expect(db.getDocumentById("doc-a")).toMatchObject({ status: "processing", progress: 0 })
    await db.deleteDocument("doc-a")

    await indexTwoDocuments()

    expect(db.getDocumentById("doc-a")).toMatchObject({ status: "completed", progress: 100 })
    expect(db.getAllDocuments().map((d) => d.id).sort()).toEqual(["doc-a", "doc-b"])

    const results = await db.searchSimilarChunks("pisică", 2, embed)
    expect(results.map((r) => r.content)).toEqual(["numai pisică", "o pisică și un câine"])
    expect(results[0]).toMatchObject({ documentId: "doc-b", fileName: "doc-b.txt", chunkIndex: 0, totalChunks: 1 })
    expect(results[0].similarity).toBeCloseTo(1)
    expect(results[1].similarity).toBeCloseTo(Math.SQRT1_2)

    expect(await db.searchSimilarChunks("pește", 10, embed)).toHaveLength(3)
  })

  it("returns an empty result when the embedding model is unavailable", async () => {
    vi.spyOn(console, "error").mockImplementationOnce(() => {})
    const failing = async () => {
      throw new Error("connection refused")
    }
    expect(await db.searchSimilarChunks("pisică", 5, failing)).toEqual([])
  })

  it("marks the document as failed when embeddings cannot be created", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    await db.saveDocument(document("doc-fail"))
    const failing = async () => {
      throw new Error("connection refused")
    }
    await expect(db.saveEmbeddings("doc-fail", [chunk("doc-fail.txt", 0, 1, "x")], failing)).rejects.toThrow()
    expect(db.getDocumentById("doc-fail")?.status).toBe("failed")
    await db.deleteDocument("doc-fail")
    errors.mockRestore()
  })

  it("deletes a document together with its embeddings", async () => {
    await indexTwoDocuments()
    expect(raw("SELECT id FROM embeddings WHERE document_id = ?", "doc-a")).toHaveLength(2)

    const deleted = await db.deleteDocument("doc-a")
    expect(deleted?.path).toBe("/tmp/doc-a.txt")
    expect(db.getDocumentById("doc-a")).toBeNull()
    expect(raw("SELECT id FROM embeddings WHERE document_id = ?", "doc-a")).toEqual([])

    const results = await db.searchSimilarChunks("pisică", 10, embed)
    expect(results.map((r) => r.documentId)).toEqual(["doc-b"])

    expect(await db.deleteDocument("doc-a")).toBeNull()
  })

  it("stops embedding a document that was deleted in the meantime", async () => {
    await db.saveDocument(document("doc-gone"))
    const calls: string[] = []
    const deletingEmbed = async (text: string) => {
      calls.push(text)
      await db.deleteDocument("doc-gone")
      return embed(text)
    }
    // Deleting a document is not a failure: nothing is logged as an error
    // and the background task ends normally.
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    await db.saveEmbeddings(
      "doc-gone",
      [chunk("doc-gone.txt", 0, 3, "a"), chunk("doc-gone.txt", 1, 3, "b"), chunk("doc-gone.txt", 2, 3, "c")],
      deletingEmbed,
    )
    const logged = errors.mock.calls.length
    errors.mockRestore()

    expect(logged).toBe(0)
    expect(calls).toEqual(["a"])
    expect(raw("SELECT id FROM embeddings WHERE document_id = ?", "doc-gone")).toEqual([])
  })
})
