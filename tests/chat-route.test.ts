import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { APICallError, simulateReadableStream } from "ai"
import { MockLanguageModelV4 } from "ai/test"
import { NextRequest } from "next/server"
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { createDataStreamParser } from "@/lib/data-stream"
import { resetDatabase } from "./helpers/reset-database"

// The two external boundaries are stubbed: the Gemini chat model and the Ollama embedding model.
const state = vi.hoisted(() => ({ model: undefined as unknown, requestedModel: "" }))

vi.mock("@ai-sdk/google", () => ({
  google: (modelId: string) => {
    state.requestedModel = modelId
    return state.model
  },
}))

vi.mock("@/lib/ollama-client", () => ({
  createEmbedding: vi.fn(async (text: string) => [text.includes("pisic") ? 1 : 0, text.includes("câin") ? 1 : 0, 0.01]),
}))

let dir: string
let db: typeof import("@/lib/database")
let POST: typeof import("@/app/api/chat/route").POST

type DoStream = MockLanguageModelV4["doStream"]

const finish = {
  type: "finish" as const,
  finishReason: { unified: "stop" as const, raw: undefined },
  usage: {
    inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 1, text: 1, reasoning: undefined },
  },
}

/** What a provider streams for an answer made of the given pieces of text. */
const answerChunks = (...deltas: string[]) => [
  { type: "text-start" as const, id: "text-1" },
  ...deltas.map((delta) => ({ type: "text-delta" as const, id: "text-1", delta })),
  { type: "text-end" as const, id: "text-1" },
  finish,
]

const answering = (...deltas: string[]) => {
  const calls: Array<{ prompt: unknown }> = []
  const doStream: DoStream = async (options) => {
    calls.push({ prompt: options.prompt })
    return { stream: simulateReadableStream({ chunks: answerChunks(...deltas) }) }
  }
  state.model = new MockLanguageModelV4({ doStream })
  return calls
}

const chat = (body: unknown, signal?: AbortSignal) =>
  POST(
    new NextRequest("http://localhost/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
      signal,
    }),
  )

const failing = () => {
  state.model = new MockLanguageModelV4({
    doStream: async () => {
      throw new APICallError({
        message: "API key not valid: test-key",
        url: "https://generativelanguage.googleapis.com/",
        requestBodyValues: {},
        statusCode: 400,
      })
    },
  })
}

const stored = (sessionId: string) => db.getChatMessages(sessionId).map((m) => [m.role, m.content])

const history = (sessionId: string) => db.getChatMessages(sessionId).map((m) => ({ role: m.role, content: m.content }))

const readStream = async (response: Response) => {
  const parser = createDataStreamParser()
  const events = [...parser.push(await response.text()), ...parser.flush()]
  return {
    text: events.flatMap((event) => (event.type === "text" ? [event.text] : [])).join(""),
    errors: events.flatMap((event) => (event.type === "error" ? [event.message] : [])),
  }
}

const waitFor = async (condition: () => boolean) => {
  for (let i = 0; i < 200 && !condition(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  expect(condition()).toBe(true)
}

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "rag-chat-"))
  process.env.RAG_DB_PATH = join(dir, "rag.db")
  process.env.GOOGLE_GENERATIVE_AI_API_KEY = "test-key"
  vi.spyOn(console, "log").mockImplementation(() => {})
  db = await import("@/lib/database")
  ;({ POST } = await import("@/app/api/chat/route"))
})

// Every test starts without documents and sessions, whatever ran before it.
beforeEach(async () => {
  await resetDatabase(db)
})

afterEach(() => {
  process.env.GOOGLE_GENERATIVE_AI_API_KEY = "test-key"
})

afterAll(() => {
  delete process.env.RAG_DB_PATH
  delete process.env.GOOGLE_GENERATIVE_AI_API_KEY
  rmSync(dir, { recursive: true, force: true })
})

describe("POST /api/chat", () => {
  it("rejects malformed requests with 400 and a JSON error", async () => {
    answering("never")
    for (const body of ["{broken", {}, { sessionId: "s", messages: [] }, { sessionId: "s", messages: "hi" }]) {
      const response = await chat(body)
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ code: "invalid_request" })
    }
  })

  it("answers 404 for an unknown session", async () => {
    answering("never")
    const response = await chat({ sessionId: "missing", messages: [{ role: "user", content: "Salut" }] })
    expect(response.status).toBe(404)
    expect(await response.json()).toMatchObject({ code: "session_not_found" })
  })

  it("answers 503 right away when no API key is configured", async () => {
    const calls = answering("never")
    delete process.env.GOOGLE_GENERATIVE_AI_API_KEY
    const session = db.createChatSession()

    const response = await chat({ sessionId: session.id, messages: [{ role: "user", content: "Salut" }] })
    expect(response.status).toBe(503)
    const body = await response.json()
    expect(body.code).toBe("provider_not_configured")
    expect(JSON.stringify(body)).not.toContain("test-key")
    expect(calls).toHaveLength(0)
    expect(db.getChatMessages(session.id)).toEqual([])
  })

  it("streams the answer and stores the exchange when no documents exist", async () => {
    const calls = answering("Nu am ", "informații.")
    const session = db.createChatSession()

    const response = await chat({ sessionId: session.id, messages: [{ role: "user", content: "Ce scrie în raport?" }] })
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("text/event-stream")
    expect(await readStream(response)).toEqual({ text: "Nu am informații.", errors: [] })

    expect(state.requestedModel).toBe("gemini-2.5-flash")
    expect(JSON.stringify(calls[0].prompt)).toContain("Nu am găsit informații relevante")

    await waitFor(() => db.getChatMessages(session.id).length === 2)
    expect(db.getChatMessages(session.id).map((m) => [m.role, m.content])).toEqual([
      ["user", "Ce scrie în raport?"],
      ["assistant", "Nu am informații."],
    ])
  })

  it("answers in the wire format that the page's stream parser is written for", async () => {
    answering("Conform ", 'fișierului "a.txt"\n')
    const session = db.createChatSession()

    const response = await chat({ sessionId: session.id, messages: [{ role: "user", content: "Salut" }] })
    expect(await response.text()).toBe(
      'data: {"type":"start"}\n\n' +
        'data: {"type":"start-step"}\n\n' +
        'data: {"type":"text-start","id":"text-1"}\n\n' +
        'data: {"type":"text-delta","id":"text-1","delta":"Conform "}\n\n' +
        'data: {"type":"text-delta","id":"text-1","delta":"fișierului \\"a.txt\\"\\n"}\n\n' +
        'data: {"type":"text-end","id":"text-1"}\n\n' +
        'data: {"type":"finish-step"}\n\n' +
        'data: {"type":"finish","finishReason":"stop"}\n\n' +
        "data: [DONE]\n\n",
    )
  })

  it("tells the page when the provider cut the answer off, and stores what there is of it", async () => {
    for (const reason of ["length", "content-filter"] as const) {
      const session = db.createChatSession()
      state.model = new MockLanguageModelV4({
        doStream: async () => ({
          stream: simulateReadableStream({
            chunks: [
              ...answerChunks("Prima jumătate").slice(0, -1),
              { ...finish, finishReason: { unified: reason, raw: undefined } },
            ],
          }),
        }),
      })

      const response = await chat({ sessionId: session.id, messages: [{ role: "user", content: "Salut" }] })
      const parser = createDataStreamParser()
      expect([...parser.push(await response.text()), ...parser.flush()]).toEqual([
        { type: "text", text: "Prima jumătate" },
        { type: "cut-off", reason },
      ])

      await waitFor(() => db.getChatMessages(session.id).length === 2)
      expect(stored(session.id)).toEqual([
        ["user", "Salut"],
        ["assistant", "Prima jumătate"],
      ])
    }
  })

  it("puts the most similar chunks, with their file names, into the system prompt", async () => {
    await db.saveDocument({ id: "d1", name: "animale.txt", type: "text/plain", size: 1, path: "/x/animale.txt", chunks: 2 })
    const chunk = (index: number, content: string) => ({
      content,
      metadata: { fileName: "animale.txt", fileType: "text/plain", chunkIndex: index, totalChunks: 2, source: "animale.txt" },
    })
    await db.saveEmbeddings("d1", [chunk(0, "Despre câini și lesă."), chunk(1, "Despre pisici și tors.")])

    const calls = answering("Conform fișierului animale.txt, pisicile torc.")
    const session = db.createChatSession()
    const response = await chat({
      sessionId: session.id,
      messages: [
        { role: "user", content: "Salut" },
        { role: "assistant", content: "Bună!" },
        { role: "user", content: "Ce fac pisicile?" },
      ],
    })
    expect((await readStream(response)).text).toBe("Conform fișierului animale.txt, pisicile torc.")

    const prompt = calls[0].prompt as Array<{ role: string; content: unknown }>
    expect(prompt.map((message) => message.role)).toEqual(["system", "user", "assistant", "user"])
    const system = String(prompt[0].content)
    expect(system).toContain("=== Din fișierul: animale.txt ===")
    expect(system).toContain("Fragment 2/2")
    // Best match first.
    expect(system.indexOf("Despre pisici")).toBeGreaterThan(-1)
    expect(system.indexOf("Despre pisici")).toBeLessThan(system.indexOf("Despre câini"))
  })

  it("reports a provider failure in the stream without leaking details and keeps the question", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    failing()
    const session = db.createChatSession()

    const response = await chat({ sessionId: session.id, messages: [{ role: "user", content: "Salut" }] })
    const { text, errors: streamed } = await readStream(response)
    expect(text).toBe("")
    expect(streamed).toEqual(["The AI provider rejected the request (HTTP 400)"])
    expect(errors).toHaveBeenCalled()
    errors.mockRestore()

    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(stored(session.id)).toEqual([["user", "Salut"]])
  })

  it("names the status of a request the provider kept rejecting after retries", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    const session = db.createChatSession()
    let attempts = 0
    state.model = new MockLanguageModelV4({
      doStream: async () => {
        attempts++
        // Out of quota: an error the SDK retries, then reports wrapped in a RetryError.
        throw new APICallError({
          message: "Quota exceeded for key test-key",
          url: "https://generativelanguage.googleapis.com/",
          requestBodyValues: {},
          statusCode: 429,
          isRetryable: true,
        })
      },
    })

    vi.useFakeTimers({ toFake: ["setTimeout"] })
    try {
      const response = await chat({ sessionId: session.id, messages: [{ role: "user", content: "Salut" }] })
      const body = response.text()
      for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(1000)
      expect(await body).not.toContain("test-key")
      const parser = createDataStreamParser()
      expect([...parser.push(await body), ...parser.flush()]).toEqual([
        { type: "error", message: "The AI provider rejected the request (HTTP 429)" },
      ])
    } finally {
      vi.useRealTimers()
    }
    expect(attempts).toBeGreaterThan(1)
    errors.mockRestore()
  })

  it("does not store the beginning of an answer that the provider broke off", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    const session = db.createChatSession()
    state.model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "text-start" as const, id: "text-1" },
            { type: "text-delta" as const, id: "text-1", delta: "Încep" },
            { type: "error" as const, error: new Error("upstream detail") },
          ],
        }),
      }),
    })

    const response = await chat({ sessionId: session.id, messages: [{ role: "user", content: "Salut" }] })
    expect(await readStream(response)).toEqual({ text: "Încep", errors: ["The AI provider is unavailable"] })
    expect(errors).toHaveBeenCalled()
    errors.mockRestore()

    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(stored(session.id)).toEqual([["user", "Salut"]])
  })

  it("reports a provider connection that breaks mid-answer as an error event, and logs it", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    const session = db.createChatSession()
    // A lost connection does not arrive as an error part: reading the provider's stream throws.
    state.model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "text-start" as const, id: "text-1" })
            controller.enqueue({ type: "text-delta" as const, id: "text-1", delta: "Încep" })
            // What the provider packages throw for a response that started well (HTTP 200).
            const broken = new APICallError({
              message: "Failed to process successful response",
              url: "https://generativelanguage.googleapis.com/",
              requestBodyValues: {},
              statusCode: 200,
              cause: new Error("socket hang up: test-key"),
            })
            setTimeout(() => controller.error(broken), 20)
          },
        }),
      }),
    })

    const response = await chat({ sessionId: session.id, messages: [{ role: "user", content: "Salut" }] })
    const body = await response.text()
    expect(body).not.toContain("test-key")
    const parser = createDataStreamParser()
    const events = [...parser.push(body), ...parser.flush()]
    expect(events.at(-1)).toEqual({ type: "error", message: "The AI provider is unavailable" })
    expect(errors).toHaveBeenCalled()
    errors.mockRestore()

    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(stored(session.id)).toEqual([["user", "Salut"]])
  })

  it("stores the question before the model is called", async () => {
    const session = db.createChatSession()
    let storedAtCall: unknown
    const calls = answering("Bună!")
    const model = state.model as MockLanguageModelV4
    const doStream = model.doStream.bind(model)
    model.doStream = async (options) => {
      storedAtCall = stored(session.id)
      return doStream(options)
    }

    await readStream(await chat({ sessionId: session.id, messages: [{ role: "user", content: "Salut" }] }))
    expect(calls).toHaveLength(1)
    expect(storedAtCall).toEqual([["user", "Salut"]])
  })

  it("keeps the question, and no partial answer, when the client aborts mid-answer", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    const session = db.createChatSession()
    state.model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: answerChunks("Început ", "niciodată trimis"),
          chunkDelayInMs: 300,
        }),
      }),
    })

    const controller = new AbortController()
    const response = await chat(
      { sessionId: session.id, messages: [{ role: "user", content: "Întrebare lungă" }] },
      controller.signal,
    )
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    let received = ""
    while (!received.includes("Început")) {
      const { done, value } = await reader.read()
      if (done) break
      received += decoder.decode(value, { stream: true })
    }
    controller.abort()
    await reader.cancel().catch(() => {})

    // Longer than the model would have needed to finish.
    await new Promise((resolve) => setTimeout(resolve, 800))
    expect(received).not.toContain("niciodată trimis")
    expect(stored(session.id)).toEqual([["user", "Întrebare lungă"]])
    errors.mockRestore()
  })

  it("drops the answer without a word of error when its chat is deleted while it streams", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    const session = db.createChatSession()
    state.model = new MockLanguageModelV4({
      doStream: async () => ({
        stream: simulateReadableStream({ chunks: answerChunks("Început ", "și sfârșit"), chunkDelayInMs: 40 }),
      }),
    })

    const response = await chat({ sessionId: session.id, messages: [{ role: "user", content: "Salut" }] })
    const reader = response.body!.getReader()
    await reader.read()
    // The user deletes the chat; the answer is still on its way.
    expect(db.deleteChatSession(session.id)).toBe(true)
    while (!(await reader.read()).done) {
      // read to the end, as a browser that stays on the page does
    }
    await new Promise((resolve) => setTimeout(resolve, 100))

    expect(db.getChatSession(session.id)).toBeNull()
    expect(db.getChatMessages(session.id)).toEqual([])
    // Deleting a chat is not a failure of the server.
    expect(errors.mock.calls).toEqual([])
    errors.mockRestore()
  })

  it("does not store a question twice when it is retried after a failed answer", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    const session = db.createChatSession()
    const question = { role: "user", content: "Ce scrie în raport?" }

    failing()
    await readStream(await chat({ sessionId: session.id, messages: [question] }))
    expect(stored(session.id)).toEqual([["user", "Ce scrie în raport?"]])
    errors.mockRestore()

    // The client still shows the failed question and its error text, and sends both again.
    answering("Acum merge.")
    const retry = await chat({
      sessionId: session.id,
      messages: [question, { role: "assistant", content: "Ne pare rău, a apărut o eroare." }, question],
    })
    expect((await readStream(retry)).text).toBe("Acum merge.")

    await waitFor(() => db.getChatMessages(session.id).length === 2)
    expect(stored(session.id)).toEqual([
      ["user", "Ce scrie în raport?"],
      ["assistant", "Acum merge."],
    ])
  })

  it("sends the model alternating turns after a failed answer was followed by another question", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    const session = db.createChatSession()
    const prompts = (calls: Array<{ prompt: unknown }>) =>
      (calls[0].prompt as Array<{ role: string; content: unknown }>).slice(1).map((message) => [
        message.role,
        (message.content as Array<{ text: string }>).map((part) => part.text).join(""),
      ])

    failing()
    await readStream(await chat({ sessionId: session.id, messages: [{ role: "user", content: "Prima" }] }))
    errors.mockRestore()

    // The stored conversation is what the client sends back: the first question has no answer.
    let calls = answering("Răspuns la a doua.")
    await readStream(await chat({ sessionId: session.id, messages: [...history(session.id), { role: "user", content: "A doua" }] }))
    expect(prompts(calls)).toEqual([["user", "A doua"]])
    await waitFor(() => db.getChatMessages(session.id).length === 3)
    expect(stored(session.id)).toEqual([
      ["user", "Prima"],
      ["user", "A doua"],
      ["assistant", "Răspuns la a doua."],
    ])

    calls = answering("Răspuns la a treia.")
    await readStream(await chat({ sessionId: session.id, messages: [...history(session.id), { role: "user", content: "A treia" }] }))
    expect(prompts(calls)).toEqual([
      ["user", "A doua"],
      ["assistant", "Răspuns la a doua."],
      ["user", "A treia"],
    ])
    await waitFor(() => db.getChatMessages(session.id).length === 5)
    expect(stored(session.id).slice(3)).toEqual([
      ["user", "A treia"],
      ["assistant", "Răspuns la a treia."],
    ])
  })

  it("stores each turn once, in order, although the client re-sends the history", async () => {
    const session = db.createChatSession()

    answering("Primul răspuns.")
    await readStream(await chat({ sessionId: session.id, messages: [{ role: "user", content: "Prima" }] }))
    await waitFor(() => db.getChatMessages(session.id).length === 2)

    answering("Al doilea răspuns.")
    await readStream(
      await chat({
        sessionId: session.id,
        messages: [
          { role: "user", content: "Prima" },
          { role: "assistant", content: "Primul răspuns." },
          // The same words as the first question: still a new question.
          { role: "user", content: "Prima" },
        ],
      }),
    )
    await waitFor(() => db.getChatMessages(session.id).length === 4)

    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(stored(session.id)).toEqual([
      ["user", "Prima"],
      ["assistant", "Primul răspuns."],
      ["user", "Prima"],
      ["assistant", "Al doilea răspuns."],
    ])
  })
})
