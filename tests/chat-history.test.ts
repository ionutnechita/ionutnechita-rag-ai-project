import { describe, expect, it } from "vitest"
import { toRequestMessages } from "@/lib/chat-history"
import { parseChatRequest } from "@/lib/chat-request"

describe("toRequestMessages", () => {
  it("sends only role and content", () => {
    const displayed = [{ id: "1", role: "user" as const, content: "Salut", createdAt: "2026-01-01T00:00:00Z" }]
    expect(toRequestMessages(displayed)).toEqual([{ role: "user", content: "Salut" }])
  })

  it("leaves out the error notice shown after a failed answer", () => {
    const displayed = [
      { role: "user" as const, content: "Prima" },
      { role: "assistant" as const, content: "Ne pare rău, a apărut o eroare.", local: true },
      { role: "user" as const, content: "A doua" },
    ]
    const sent = toRequestMessages(displayed)
    expect(sent).toEqual([
      { role: "user", content: "Prima" },
      { role: "user", content: "A doua" },
    ])

    // What the server then gives the model: no invented assistant turn.
    const parsed = parseChatRequest({ sessionId: "s", messages: sent })
    expect(parsed.ok && parsed.request.messages).toEqual([{ role: "user", content: "A doua" }])
  })
})
