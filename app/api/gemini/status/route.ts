import { NextResponse } from "next/server"
import { AI_MODELS } from "@/lib/constants"

export async function GET() {
  try {
    const apiKey = process.env.GOOGLE_GENERATIVE_AI_API_KEY
    const model = AI_MODELS.GEMINI.CHAT

    if (!apiKey) {
      return NextResponse.json({
        connected: false,
        model,
        apiKeyConfigured: false,
        error: "API key not configured",
      })
    }

    // No request is made to Gemini here: only the presence and the shape of
    // the key are checked, so "connected" means "looks configured".
    const isValidKey = apiKey.startsWith("AIza") && apiKey.length > 30

    return NextResponse.json({
      connected: isValidKey,
      model,
      apiKeyConfigured: true,
      error: isValidKey ? undefined : "Invalid API key format",
    })
  } catch (error) {
    console.error("Gemini status check failed:", error)
    return NextResponse.json(
      {
        connected: false,
        model: AI_MODELS.GEMINI.CHAT,
        apiKeyConfigured: false,
        error: "Status check failed",
      },
      { status: 500 },
    )
  }
}
