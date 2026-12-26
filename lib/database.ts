import Database from "better-sqlite3"
import { mkdirSync } from "fs"
import { dirname, join, resolve } from "path"
import { createEmbedding } from "./ollama-client"
import type { ProcessedChunk } from "./document-processor"
import { bufferToEmbedding, embeddingToBuffer, rankBySimilarity } from "./similarity"

export type EmbedFunction = (text: string) => Promise<number[]>

// Keep in sync with scripts/init-database.sql (tests/database.test.ts checks it).
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    size INTEGER NOT NULL,
    path TEXT NOT NULL,
    chunks INTEGER NOT NULL,
    status TEXT DEFAULT 'processing' CHECK (status IN ('processing', 'completed', 'failed')),
    progress INTEGER DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS embeddings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    document_id TEXT NOT NULL,
    chunk_index INTEGER NOT NULL,
    content TEXT NOT NULL,
    embedding BLOB NOT NULL,
    file_name TEXT NOT NULL,
    file_type TEXT NOT NULL,
    total_chunks INTEGER NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (document_id) REFERENCES documents (id)
  );

  CREATE TABLE IF NOT EXISTS chat_sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS chat_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (session_id) REFERENCES chat_sessions (id) ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS idx_embeddings_document_id ON embeddings(document_id);
  CREATE INDEX IF NOT EXISTS idx_embeddings_file_name ON embeddings(file_name);
  CREATE INDEX IF NOT EXISTS idx_chat_messages_session_id ON chat_messages(session_id);
  CREATE INDEX IF NOT EXISTS idx_chat_messages_created_at ON chat_messages(created_at);
  CREATE INDEX IF NOT EXISTS idx_chat_sessions_updated_at ON chat_sessions(updated_at);
  CREATE INDEX IF NOT EXISTS idx_documents_status ON documents(status);
`

function openDatabase(): Database.Database {
  const dbPath = resolve(/*turbopackIgnore: true*/ process.env.RAG_DB_PATH || join(process.cwd(), "data", "rag.db"))
  mkdirSync(dirname(dbPath), { recursive: true })

  const connection = new Database(dbPath)
  // better-sqlite3 enables foreign keys by default; say so explicitly because
  // the cascade from chat_sessions to chat_messages depends on it.
  connection.pragma("foreign_keys = ON")
  connection.exec(SCHEMA)

  // Embeddings are created by a background task of the server process, so a
  // document still "processing" when the server starts was interrupted by a
  // restart and would otherwise stay in that state forever. The production
  // build also loads this module, possibly next to a running server: skip it.
  if (process.env.NEXT_PHASE !== "phase-production-build") {
    connection.exec(`UPDATE documents SET status = 'failed' WHERE status = 'processing'`)
  }

  return connection
}

// One connection per process, also across dev-server module reloads.
const globalForDb = globalThis as typeof globalThis & { __ragDatabase?: Database.Database }
const db = globalForDb.__ragDatabase ?? (globalForDb.__ragDatabase = openDatabase())

// SQLite stores CURRENT_TIMESTAMP as "YYYY-MM-DD HH:MM:SS" in UTC without a
// zone, which JavaScript's Date parses as local time. Hand out ISO 8601 UTC.
const CREATED_AT = `strftime('%Y-%m-%dT%H:%M:%SZ', created_at)`
const UPDATED_AT = `strftime('%Y-%m-%dT%H:%M:%SZ', updated_at)`

export interface Document {
  id: string
  name: string
  type: string
  size: number
  path: string
  chunks: number
  status?: "processing" | "completed" | "failed"
  progress?: number
  createdAt?: string
}

export type PublicDocument = Omit<Document, "path">

/** A document as API clients see it: without the absolute path on the server's disk. */
export function toPublicDocument(document: Document): PublicDocument {
  const publicDocument: PublicDocument & { path?: string } = { ...document }
  delete publicDocument.path
  return publicDocument
}

export interface ChatSession {
  id: string
  title: string
  createdAt: string
  updatedAt: string
}

export interface ChatMessage {
  id?: number
  sessionId: string
  role: "user" | "assistant"
  content: string
  createdAt?: string
}

// Chat Sessions
export function createChatSession(title = "New Chat"): ChatSession {
  const id = `chat_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
  const stmt = db.prepare(`
    INSERT INTO chat_sessions (id, title)
    VALUES (?, ?)
  `)

  stmt.run(id, title)

  return {
    id,
    title,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
}

export function getAllChatSessions(): ChatSession[] {
  const stmt = db.prepare(`
    SELECT id, title, ${CREATED_AT} as createdAt, ${UPDATED_AT} as updatedAt
    FROM chat_sessions
    ORDER BY updated_at DESC
  `)

  return stmt.all() as ChatSession[]
}

export function getChatSession(id: string): ChatSession | null {
  const stmt = db.prepare(`
    SELECT id, title, ${CREATED_AT} as createdAt, ${UPDATED_AT} as updatedAt
    FROM chat_sessions
    WHERE id = ?
  `)

  const result = stmt.get(id) as ChatSession | undefined
  return result || null
}

/** Returns false when the session does not exist. */
export function updateChatSessionTitle(id: string, title: string): boolean {
  const stmt = db.prepare(`
    UPDATE chat_sessions 
    SET title = ?, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `)

  return stmt.run(title, id).changes > 0
}

/** Deletes a session and its messages. Returns false when the session does not exist. */
export function deleteChatSession(id: string): boolean {
  const remove = db.transaction((sessionId: string) => {
    db.prepare(`DELETE FROM chat_messages WHERE session_id = ?`).run(sessionId)
    return db.prepare(`DELETE FROM chat_sessions WHERE id = ?`).run(sessionId).changes > 0
  })

  return remove(id)
}

// Chat Messages
export function saveChatMessage(message: Omit<ChatMessage, "id" | "createdAt">): void {
  const stmt = db.prepare(`
    INSERT INTO chat_messages (session_id, role, content)
    VALUES (?, ?, ?)
  `)

  stmt.run(message.sessionId, message.role, message.content)

  // Update session timestamp
  const updateStmt = db.prepare(`
    UPDATE chat_sessions 
    SET updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `)
  updateStmt.run(message.sessionId)
}

export function getChatMessages(sessionId: string): ChatMessage[] {
  const stmt = db.prepare(
    `SELECT id, session_id as sessionId, role, content, ${CREATED_AT} as createdAt
    FROM chat_messages
    WHERE session_id = ?
    ORDER BY created_at ASC, id ASC`
  )

  return stmt.all(sessionId) as unknown as ChatMessage[]
}

// Documents
export async function saveDocument(doc: Omit<Document, "createdAt">): Promise<Document> {
  const stmt = db.prepare(`
    INSERT INTO documents (id, name, type, size, path, chunks, status, progress)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `)

  stmt.run(doc.id, doc.name, doc.type, doc.size, doc.path, doc.chunks, doc.status || "processing", doc.progress || 0)

  return {
    ...doc,
    createdAt: new Date().toISOString(),
  }
}

export async function saveEmbeddings(
  documentId: string,
  chunks: ProcessedChunk[],
  embed: EmbedFunction = createEmbedding,
): Promise<void> {
  const stmt = db.prepare(`
    INSERT INTO embeddings (document_id, chunk_index, content, embedding, file_name, file_type, total_chunks)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)

  let processedChunks = 0
  let progress = 0

  console.log(`Starting embedding creation for document ${documentId} with ${chunks.length} chunks using Ollama...`)

  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]

    if (!getDocumentById(documentId)) {
      console.log(`Document ${documentId} was deleted, stopping embedding creation`)
      return
    }

    try {
      console.log(`Creating embedding for chunk ${i + 1}/${chunks.length}...`)
      const embedding = await embed(chunk.content)
      // Creating an embedding takes a while, and the document may have been
      // deleted meanwhile. Storing a chunk for it would be refused; that is
      // the end of the work, not a failure of it.
      if (!getDocumentById(documentId)) {
        console.log(`Document ${documentId} was deleted, stopping embedding creation`)
        return
      }
      const embeddingBuffer = embeddingToBuffer(embedding)

      stmt.run(
        documentId,
        chunk.metadata.chunkIndex,
        chunk.content,
        embeddingBuffer,
        chunk.metadata.fileName,
        chunk.metadata.fileType,
        chunk.metadata.totalChunks,
      )

      processedChunks++
      progress = Math.round((processedChunks / chunks.length) * 100)

      await updateDocumentProgress(documentId, progress)
      console.log(`Progress: ${progress}% (${processedChunks}/${chunks.length})`)
    } catch (error) {
      if (!getDocumentById(documentId)) {
        console.log(`Document ${documentId} was deleted, stopping embedding creation`)
        return
      }
      console.error(`Failed to create embedding for chunk ${i}:`, error)
      const errorRate = (i + 1 - processedChunks) / (i + 1)
      if (errorRate > 0.5) {
        console.error(`Too many embedding failures (${Math.round(errorRate * 100)}%), marking document as failed`)
        await updateDocumentProgress(documentId, progress, "failed")
        throw error
      }
    }
  }

  console.log(`Successfully created embeddings for document ${documentId}`)
  await updateDocumentProgress(documentId, 100, "completed")
}

interface EmbeddingRow {
  document_id: string
  chunk_index: number
  content: string
  embedding: Buffer
  file_name: string
  file_type: string
  total_chunks: number
}

export interface SimilarChunk {
  documentId: string
  chunkIndex: number
  content: string
  similarity: number
  fileName: string
  fileType: string
  totalChunks: number
}

export async function searchSimilarChunks(
  query: string,
  limit = 10,
  embed: EmbedFunction = createEmbedding,
): Promise<SimilarChunk[]> {
  try {
    const rows = db
      .prepare(
        `SELECT document_id, chunk_index, content, embedding, file_name, file_type, total_chunks
         FROM embeddings`,
      )
      .all() as EmbeddingRow[]
    console.log(`Found ${rows.length} chunks in database`)

    // Nothing to search: do not call the embedding model at all.
    if (rows.length === 0) {
      return []
    }

    const queryEmbedding = await embed(query)
    const candidates = rows.map((row) => ({ row, embedding: bufferToEmbedding(row.embedding) }))

    const results = rankBySimilarity(queryEmbedding, candidates, limit).map(({ item, similarity }) => ({
      documentId: item.row.document_id,
      chunkIndex: item.row.chunk_index,
      content: item.row.content,
      similarity,
      fileName: item.row.file_name,
      fileType: item.row.file_type,
      totalChunks: item.row.total_chunks,
    }))
    console.log(
      `Returning top ${results.length} similar chunks with similarities:`,
      results.map((r) => ({ fileName: r.fileName, similarity: r.similarity.toFixed(3) })),
    )

    return results
  } catch (error) {
    console.error("Search error:", error)
    return []
  }
}

export async function updateDocumentProgress(documentId: string, progress: number, status?: string): Promise<void> {
  const stmt = db.prepare(`
    UPDATE documents 
    SET progress = ?, status = COALESCE(?, status)
    WHERE id = ?
  `)

  stmt.run(progress, status, documentId)
}

export function getAllDocuments(): Document[] {
  const stmt = db.prepare(`
    SELECT id, name, type, size, path, chunks, status, progress, ${CREATED_AT} as createdAt
    FROM documents
    ORDER BY created_at DESC
  `)

  return stmt.all() as Document[]
}

export function getDocumentById(id: string): Document | null {
  const stmt = db.prepare<[string], Document>(`
    SELECT id, name, type, size, path, chunks, status, progress, ${CREATED_AT} as createdAt
    FROM documents
    WHERE id = ?
  `)

  const result = stmt.get(id) as Document | undefined
  return result || null
}

/**
 * Deletes a document and its embeddings. Returns the deleted document so the
 * caller can remove the uploaded file, or null when it does not exist.
 */
export async function deleteDocument(documentId: string): Promise<Document | null> {
  const remove = db.transaction((id: string) => {
    const document = getDocumentById(id)
    if (!document) {
      return null
    }

    // The embeddings table of existing databases has no ON DELETE CASCADE.
    db.prepare(`DELETE FROM embeddings WHERE document_id = ?`).run(id)
    db.prepare(`DELETE FROM documents WHERE id = ?`).run(id)
    return document
  })

  const deleted = remove(documentId)
  if (deleted) {
    console.log(`Document ${documentId} and its embeddings deleted successfully`)
  }
  return deleted
}
