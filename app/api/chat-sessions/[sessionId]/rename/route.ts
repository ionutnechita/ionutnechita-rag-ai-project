import { NextResponse } from "next/server"
import { updateChatSessionTitle } from "@/lib/database"
import { isRecord, parseTitle, readJsonBody } from "@/lib/http"

export async function PATCH(request: Request, { params }: { params: Promise<{ sessionId: string }> }) {
  try {
    const { sessionId } = await params
    const body = await readJsonBody(request)
    const title = isRecord(body) ? parseTitle(body.title) : null

    if (!title) {
      return NextResponse.json({ error: "Invalid title" }, { status: 400 })
    }

    if (!updateChatSessionTitle(sessionId, title)) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 })
    }
    return NextResponse.json({ success: true })
  } catch (error) {
    console.error("Failed to rename chat session:", error)
    return NextResponse.json({ error: "Failed to rename chat session" }, { status: 500 })
  }
}
