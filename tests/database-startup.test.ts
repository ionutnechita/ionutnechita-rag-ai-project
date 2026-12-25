import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Database from "better-sqlite3"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

let dir: string
let db: typeof import("@/lib/database")

// A database as a previous run left it: the server was restarted in the
// middle of an upload.
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "rag-startup-"))
  const dbPath = join(dir, "rag.db")

  const legacy = new Database(dbPath)
  legacy.exec(`
    CREATE TABLE documents (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, path TEXT NOT NULL,
      chunks INTEGER NOT NULL,
      status TEXT DEFAULT 'processing' CHECK (status IN ('processing', 'completed', 'failed')),
      progress INTEGER DEFAULT 0, created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE embeddings (
      id INTEGER PRIMARY KEY AUTOINCREMENT, document_id TEXT NOT NULL, chunk_index INTEGER NOT NULL,
      content TEXT NOT NULL, embedding BLOB NOT NULL, file_name TEXT NOT NULL, file_type TEXT NOT NULL,
      total_chunks INTEGER NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (document_id) REFERENCES documents (id)
    );
    CREATE TABLE chat_sessions (
      id TEXT PRIMARY KEY, title TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL, content TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (session_id) REFERENCES chat_sessions (id) ON DELETE CASCADE
    );

    INSERT INTO documents (id, name, type, size, path, chunks, status, progress) VALUES
      ('done', 'a.pdf', 'application/pdf', 1, '/x/a.pdf', 1, 'completed', 100),
      ('stuck', 'b.pdf', 'application/pdf', 1, '/x/b.pdf', 4, 'processing', 50);
    INSERT INTO embeddings (document_id, chunk_index, content, embedding, file_name, file_type, total_chunks) VALUES
      ('done', 0, 'kept', x'0000803f', 'a.pdf', 'application/pdf', 1),
      ('stuck', 0, 'partial', x'0000803f', 'b.pdf', 'application/pdf', 4);
    INSERT INTO chat_sessions (id, title) VALUES ('live', 'Chat Principal_1');
    INSERT INTO chat_messages (session_id, role, content) VALUES ('live', 'user', 'kept');
  `)
  legacy.close()

  process.env.RAG_DB_PATH = dbPath
  db = await import("@/lib/database")
})

afterAll(() => {
  delete process.env.RAG_DB_PATH
  rmSync(dir, { recursive: true, force: true })
})

describe("opening an existing database", () => {
  it("keeps the data", () => {
    expect(db.getDocumentById("done")).toMatchObject({ status: "completed", progress: 100 })
    expect(db.getChatMessages("live").map((m) => m.content)).toEqual(["kept"])
  })

  it("marks uploads interrupted by a restart as failed", () => {
    expect(db.getDocumentById("stuck")).toMatchObject({ status: "failed", progress: 50 })
  })

  it("enforces foreign keys", () => {
    expect(() => db.saveChatMessage({ sessionId: "ghost", role: "user", content: "x" })).toThrow(/FOREIGN KEY/)
  })

  it("does not touch interrupted uploads while the production build is running", async () => {
    const other = join(dir, "build.db")
    const seed = new Database(other)
    seed.exec(`
      CREATE TABLE documents (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, size INTEGER NOT NULL, path TEXT NOT NULL,
        chunks INTEGER NOT NULL, status TEXT DEFAULT 'processing', progress INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );
      INSERT INTO documents (id, name, type, size, path, chunks) VALUES ('busy', 'c.pdf', 'application/pdf', 1, '/x', 1);
    `)
    seed.close()

    // A fresh copy of the module, as a build worker would load it.
    const globalForDb = globalThis as { __ragDatabase?: unknown }
    const saved = globalForDb.__ragDatabase
    delete globalForDb.__ragDatabase
    process.env.RAG_DB_PATH = other
    vi.stubEnv("NEXT_PHASE", "phase-production-build")
    vi.resetModules()
    try {
      const building = await import("@/lib/database")
      expect(building.getDocumentById("busy")?.status).toBe("processing")
    } finally {
      vi.unstubAllEnvs()
      globalForDb.__ragDatabase = saved
    }
  })
})
