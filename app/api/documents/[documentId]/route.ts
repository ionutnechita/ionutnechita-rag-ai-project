import { NextResponse } from "next/server"
import { unlink } from "fs/promises"
import { deleteDocument } from "@/lib/database"
import { storedUploadPath } from "@/lib/upload"

export async function DELETE(request: Request, { params }: { params: Promise<{ documentId: string }> }) {
  try {
    const { documentId } = await params
    const document = await deleteDocument(documentId)

    if (!document) {
      return NextResponse.json({ error: "Document not found" }, { status: 404 })
    }

    // Remove the uploaded file too. The row is already gone, so a file that is
    // missing (or was recorded on another machine) must not fail the request.
    try {
      await unlink(storedUploadPath(document.path))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error(`Failed to remove the uploaded file of document ${documentId}:`, error)
      }
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    console.error("Failed to delete document:", error)
    return NextResponse.json({ error: "Failed to delete document" }, { status: 500 })
  }
}
