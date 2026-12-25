type Db = typeof import("@/lib/database")

/**
 * Empties the scratch database of a test file, so that no test depends on
 * what the tests before it left behind (the order can be shuffled).
 */
export async function resetDatabase(db: Db): Promise<void> {
  for (const document of db.getAllDocuments()) {
    await db.deleteDocument(document.id)
  }
  for (const session of db.getAllChatSessions()) {
    db.deleteChatSession(session.id)
  }
}
