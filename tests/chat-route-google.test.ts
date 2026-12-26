import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NextRequest } from "next/server"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { readAnswer } from "@/lib/answer-stream"
import { createDataStreamParser, type DataStreamEvent } from "@/lib/data-stream"
import { resetDatabase } from "./helpers/reset-database"

// The real Google provider package runs here, unlike in chat-route.test.ts:
// only the network under it is replaced. Whatever the route asks of Google
// is answered by `respond` below, in the wire format of the Gemini API, so
// the whole path from that format to the events the page reads is covered
// without a request leaving the machine.
vi.mock("@/lib/ollama-client", () => ({
  createEmbedding: vi.fn(async () => [1, 0, 0]),
}))

interface GoogleCall {
  url: string
  headers: Headers
  signal: AbortSignal | null | undefined
  body: {
    contents: Array<{ role: string; parts: Array<{ text: string }> }>
    systemInstruction?: { parts: Array<{ text: string }> }
  }
}

let dir: string
let db: typeof import("@/lib/database")
let POST: typeof import("@/app/api/chat/route").POST
let calls: GoogleCall[] = []
let respond: (call: GoogleCall) => Response | Promise<Response>

const usageMetadata = { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 }

/** One event of a streamed Gemini answer: text, possibly a thought, possibly the end of the answer. */
const candidate = (text: string, extra: { finishReason?: string; thought?: boolean } = {}) => ({
  candidates: [
    {
      content: { role: "model", parts: text === "" ? [] : [{ text, ...(extra.thought ? { thought: true } : {}) }] },
      index: 0,
      ...(extra.finishReason ? { finishReason: extra.finishReason } : {}),
    },
  ],
  usageMetadata,
  modelVersion: "gemini-2.5-flash",
  responseId: "response-1",
})

/** The body Google sends for `streamGenerateContent?alt=sse`. */
const sse = (...events: unknown[]) => events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join("")

const streamed = (...events: unknown[]) =>
  new Response(sse(...events), { status: 200, headers: { "Content-Type": "text/event-stream" } })

/** How Google answers a request it refuses. */
const refused = (status: number, statusText: string, message: string) =>
  new Response(JSON.stringify({ error: { code: status, message, status: statusText } }), {
    status,
    headers: { "Content-Type": "application/json" },
  })

const request = (sessionId: string, messages: Array<{ role: string; content: string }>, signal?: AbortSignal) =>
  new NextRequest("http://localhost/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId, messages }),
    signal,
  })

const chat = (sessionId: string, ...messages: Array<{ role: string; content: string }>) =>
  POST(request(sessionId, messages))

const ask = (sessionId: string, question = "Salut") => chat(sessionId, { role: "user", content: question })

const events = async (response: Response): Promise<DataStreamEvent[]> => {
  const parser = createDataStreamParser()
  return [...parser.push(await response.text()), ...parser.flush()]
}

const stored = (sessionId: string) => db.getChatMessages(sessionId).map((m) => [m.role, m.content])

const settle = () => new Promise((resolve) => setTimeout(resolve, 100))

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "rag-chat-google-"))
  process.env.RAG_DB_PATH = join(dir, "rag.db")
  process.env.GOOGLE_GENERATIVE_AI_API_KEY = "test-key"
  vi.spyOn(console, "log").mockImplementation(() => {})
  db = await import("@/lib/database")
  ;({ POST } = await import("@/app/api/chat/route"))
})

beforeEach(async () => {
  await resetDatabase(db)
  calls = []
  respond = () => streamed(candidate("Bună!", { finishReason: "STOP" }))
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    // Nothing but the Gemini API is expected, and nothing is let through.
    if (!url.startsWith("https://generativelanguage.googleapis.com/")) {
      throw new Error(`Unexpected request to ${url}`)
    }
    const call: GoogleCall = {
      url,
      headers: new Headers(init?.headers),
      signal: init?.signal,
      body: JSON.parse(String(init?.body)),
    }
    calls.push(call)
    return respond(call)
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

afterAll(() => {
  delete process.env.RAG_DB_PATH
  delete process.env.GOOGLE_GENERATIVE_AI_API_KEY
  rmSync(dir, { recursive: true, force: true })
})

describe("POST /api/chat through the Google provider", () => {
  it("asks Gemini for a streamed answer, with the key in a header and the conversation in Gemini's roles", async () => {
    const session = db.createChatSession()
    const response = await chat(
      session.id,
      { role: "user", content: "Prima întrebare" },
      { role: "assistant", content: "Primul răspuns" },
      { role: "user", content: "A doua întrebare" },
    )
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("text/event-stream")
    expect(await events(response)).toEqual([{ type: "text", text: "Bună!" }])

    expect(calls).toHaveLength(1)
    const [call] = calls
    expect(call.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
    )
    expect(call.url).not.toContain("test-key")
    expect(call.headers.get("x-goog-api-key")).toBe("test-key")
    expect(call.body.contents).toEqual([
      { role: "user", parts: [{ text: "Prima întrebare" }] },
      { role: "model", parts: [{ text: "Primul răspuns" }] },
      { role: "user", parts: [{ text: "A doua întrebare" }] },
    ])
    expect(call.body.systemInstruction?.parts[0].text).toContain("Ești un asistent AI")
  })

  it("streams an answer that arrives in pieces and stores it whole", async () => {
    const session = db.createChatSession()
    respond = () =>
      streamed(candidate("Conform "), candidate("fișierului „a.txt”, "), candidate("da.", { finishReason: "STOP" }))

    expect(await events(await ask(session.id))).toEqual([
      { type: "text", text: "Conform " },
      { type: "text", text: "fișierului „a.txt”, " },
      { type: "text", text: "da." },
    ])
    await settle()
    expect(stored(session.id)).toEqual([
      ["user", "Salut"],
      ["assistant", "Conform fișierului „a.txt”, da."],
    ])
  })

  it("keeps the model's thoughts out of the answer", async () => {
    const session = db.createChatSession()
    respond = () =>
      streamed(candidate("Mă gândesc la pisici.", { thought: true }), candidate("Pisica toarce.", { finishReason: "STOP" }))

    expect(await events(await ask(session.id))).toEqual([{ type: "text", text: "Pisica toarce." }])
    await settle()
    expect(stored(session.id)).toEqual([
      ["user", "Salut"],
      ["assistant", "Pisica toarce."],
    ])
  })

  it.each([
    ["MAX_TOKENS", "length"],
    ["SAFETY", "content-filter"],
    ["RECITATION", "content-filter"],
  ] as const)("reports an answer that Gemini ends with %s as cut off", async (finishReason, reason) => {
    const session = db.createChatSession()
    respond = () => streamed(candidate("Prima jumătate"), candidate("", { finishReason }))

    expect(await events(await ask(session.id))).toEqual([
      { type: "text", text: "Prima jumătate" },
      { type: "cut-off", reason },
    ])
  })

  it("reports an answer as cut off when Gemini's stream ends without saying the answer is finished", async () => {
    const session = db.createChatSession()
    // The connection closes in an orderly way, but no event carries a finishReason.
    respond = () => streamed(candidate("Jumătate de"))

    expect(await events(await ask(session.id))).toEqual([
      { type: "text", text: "Jumătate de" },
      { type: "cut-off", reason: "interrupted" },
    ])
    // Kept like every answer that was cut off: it may be all but complete.
    await settle()
    expect(stored(session.id)).toEqual([
      ["user", "Salut"],
      ["assistant", "Jumătate de"],
    ])
  })

  it("says nothing was answered, and stores nothing, when Gemini blocks the question", async () => {
    const session = db.createChatSession()
    respond = () => streamed({ promptFeedback: { blockReason: "SAFETY" }, usageMetadata })

    // No text at all: the page shows its notice for an empty answer.
    expect(await events(await ask(session.id))).toEqual([{ type: "cut-off", reason: "content-filter" }])
    await settle()
    expect(stored(session.id)).toEqual([["user", "Salut"]])
  })

  it("ends the request to Google when the client goes away, and stores no partial answer", async () => {
    const session = db.createChatSession()
    // Google sends the beginning and then nothing more, until the request is ended.
    respond = (call) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(sse(candidate("Început "))))
            call.signal?.addEventListener("abort", () => controller.error(call.signal?.reason))
          },
        }),
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      )

    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    const client = new AbortController()
    const response = await POST(request(session.id, [{ role: "user", content: "Salut" }], client.signal))
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let received = ""
    while (!received.includes("Început")) {
      const { done, value } = await reader.read()
      if (done) break
      received += decoder.decode(value, { stream: true })
    }
    expect(calls[0].signal?.aborted).toBe(false)

    client.abort()
    for (;;) {
      const { done, value } = await reader.read().catch(() => ({ done: true, value: undefined }))
      if (done) break
      received += decoder.decode(value, { stream: true })
    }
    await settle()

    expect(calls[0].signal?.aborted).toBe(true)
    // A client that left is not a provider failure: nothing is reported or logged as one.
    expect(received).not.toContain('"type":"error"')
    expect(errors).not.toHaveBeenCalled()
    expect(stored(session.id)).toEqual([["user", "Salut"]])
    errors.mockRestore()
  })

  describe("when Google fails", () => {
    let errors: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
      errors = vi.spyOn(console, "error").mockImplementation(() => {})
    })

    afterEach(() => {
      errors.mockRestore()
    })

    it("names the status of a refused request and keeps Google's words and the key to the server log", async () => {
      const session = db.createChatSession()
      respond = () => refused(400, "INVALID_ARGUMENT", "API key not valid. Please pass a valid API key.")

      const response = await ask(session.id)
      const body = await response.text()
      expect(body).not.toMatch(/API key not valid|test-key/)
      const parser = createDataStreamParser()
      expect([...parser.push(body), ...parser.flush()]).toEqual([
        { type: "error", message: "The AI provider rejected the request (HTTP 400)" },
      ])
      // A request Google refuses outright is not sent again.
      expect(calls).toHaveLength(1)
      expect(errors).toHaveBeenCalled()
      await settle()
      expect(stored(session.id)).toEqual([["user", "Salut"]])
    })

    it("tries again when over the quota, then names the status", async () => {
      const session = db.createChatSession()
      respond = () => refused(429, "RESOURCE_EXHAUSTED", "Quota exceeded for quota metric")

      vi.useFakeTimers({ toFake: ["setTimeout"] })
      try {
        const response = await ask(session.id)
        const pending = events(response)
        for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(1000)
        expect(await pending).toEqual([{ type: "error", message: "The AI provider rejected the request (HTTP 429)" }])
      } finally {
        vi.useRealTimers()
      }
      expect(calls.length).toBeGreaterThan(1)
    })

    it("recovers when a retry is answered", async () => {
      const session = db.createChatSession()
      respond = () =>
        calls.length === 1
          ? refused(503, "UNAVAILABLE", "The model is overloaded.")
          : streamed(candidate("Bună!", { finishReason: "STOP" }))

      vi.useFakeTimers({ toFake: ["setTimeout"] })
      try {
        const response = await ask(session.id)
        const pending = events(response)
        for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(1000)
        expect(await pending).toEqual([{ type: "text", text: "Bună!" }])
      } finally {
        vi.useRealTimers()
      }
      expect(calls).toHaveLength(2)
      await settle()
      expect(stored(session.id)).toEqual([
        ["user", "Salut"],
        ["assistant", "Bună!"],
      ])
    })

    it("reports Google as unavailable when it cannot be reached", async () => {
      const session = db.createChatSession()
      respond = () => {
        throw new TypeError("fetch failed")
      }

      expect(await events(await ask(session.id))).toEqual([{ type: "error", message: "The AI provider is unavailable" }])
      await settle()
      expect(stored(session.id)).toEqual([["user", "Salut"]])
    })

    it("reports an error that Google sends in the middle of an answer, and does not store its beginning", async () => {
      const session = db.createChatSession()
      respond = () =>
        streamed(candidate("Încep"), { error: { code: 503, message: "The model is overloaded.", status: "UNAVAILABLE" } })

      const response = await ask(session.id)
      const body = await response.text()
      expect(body).not.toContain("overloaded")
      const parser = createDataStreamParser()
      expect([...parser.push(body), ...parser.flush()]).toEqual([
        { type: "text", text: "Încep" },
        { type: "error", message: "The AI provider is unavailable" },
      ])
      await settle()
      expect(stored(session.id)).toEqual([["user", "Salut"]])
    })

    it("reports a connection to Google that breaks in the middle of an answer", async () => {
      const session = db.createChatSession()
      respond = () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(sse(candidate("Încep"))))
              setTimeout(() => controller.error(new Error("socket hang up")), 20)
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        )

      expect(await events(await ask(session.id))).toEqual([
        { type: "text", text: "Încep" },
        { type: "error", message: "The AI provider is unavailable" },
      ])
      await settle()
      expect(stored(session.id)).toEqual([["user", "Salut"]])
    })
  })
})

// The page reads the response with readAnswer. Here it reads what the route
// really sends for what Gemini really sends, with nothing of ours replaced
// in between.
describe("the page's reader on the answers of POST /api/chat", () => {
  /** Gemini's events, each sent a little after the one before, as a model writes. */
  const paced = (...parts: unknown[]) =>
    new Response(
      new ReadableStream({
        async start(controller) {
          for (const part of parts) {
            controller.enqueue(new TextEncoder().encode(sse(part)))
            await new Promise((resolve) => setTimeout(resolve, 15))
          }
          controller.close()
        },
      }),
      { status: 200, headers: { "Content-Type": "text/event-stream" } },
    )

  it("shows the answer growing piece by piece and ends with the text that was stored", async () => {
    const session = db.createChatSession()
    respond = () => paced(candidate("Conform "), candidate("fișierului „a.txt”, "), candidate("da.", { finishReason: "STOP" }))

    const seen: string[] = []
    const answer = await readAnswer((await ask(session.id)).body, (text) => seen.push(text))

    expect(seen).toEqual(["Conform ", "Conform fișierului „a.txt”, ", "Conform fișierului „a.txt”, da."])
    expect(answer).toEqual({ text: "Conform fișierului „a.txt”, da.", cutOff: undefined })
    await settle()
    expect(stored(session.id).at(-1)).toEqual(["assistant", answer.text])
  })

  it("learns that an answer was cut off", async () => {
    const session = db.createChatSession()
    respond = () => streamed(candidate("Prima jumătate"), candidate("", { finishReason: "MAX_TOKENS" }))
    expect(await readAnswer((await ask(session.id)).body, () => {})).toEqual({ text: "Prima jumătate", cutOff: "length" })

    respond = () => streamed(candidate("Jumătate de"))
    expect(await readAnswer((await ask(session.id)).body, () => {})).toEqual({ text: "Jumătate de", cutOff: "interrupted" })
  })

  it("fails with the code the page has a message for", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    const session = db.createChatSession()
    const codeOf = async () =>
      readAnswer((await ask(session.id)).body, () => {}).then(
        () => "answered",
        (error: { code?: string }) => error.code,
      )

    respond = () => refused(400, "INVALID_ARGUMENT", "API key not valid. Please pass a valid API key.")
    expect(await codeOf()).toBe("provider_error")

    respond = () => paced(candidate("Încep"), { error: { code: 503, message: "The model is overloaded.", status: "UNAVAILABLE" } })
    expect(await codeOf()).toBe("provider_error")

    respond = () => streamed({ promptFeedback: { blockReason: "SAFETY" }, usageMetadata })
    expect(await codeOf()).toBe("empty_answer")

    respond = () => streamed(candidate("Doar un gând.", { thought: true }), candidate("", { finishReason: "STOP" }))
    expect(await codeOf()).toBe("empty_answer")
    errors.mockRestore()
  })
})
