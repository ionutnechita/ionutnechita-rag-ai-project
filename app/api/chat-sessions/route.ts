import { NextResponse } from "next/server"
import { getAllChatSessions, createChatSession } from "@/lib/database"
import { isRecord, parseTitle, readJsonBody } from "@/lib/http"

export async function GET() {
  try {
    const sessions = getAllChatSessions()
    return NextResponse.json({ sessions })
  } catch (error) {
    console.error("Failed to get chat sessions:", error)
    return NextResponse.json({ error: "Failed to get chat sessions" }, { status: 500 })
  }
}

export async function POST(request: Request) {
  try {
    // The body is optional: a missing or malformed one creates a session with the default title.
    const body = await readJsonBody(request)
    const requested = isRecord(body) ? body.title : undefined
    const title = requested === undefined || requested === null || requested === "" ? "New Chat" : parseTitle(requested)

    if (!title) {
      return NextResponse.json({ error: "Invalid title" }, { status: 400 })
    }

    const session = createChatSession(title)
    return NextResponse.json({ session })
  } catch (error) {
    console.error("Failed to create chat session:", error)
    return NextResponse.json({ error: "Failed to create chat session" }, { status: 500 })
  }
}
