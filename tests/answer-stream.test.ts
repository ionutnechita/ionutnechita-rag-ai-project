import { afterEach, describe, expect, it, vi } from "vitest"
import { ChatError, readAnswer } from "@/lib/answer-stream"

const delta = (text: string) => `data: ${JSON.stringify({ type: "text-delta", id: "text-1", delta: text })}\n\n`
const finish = (finishReason: string) => `data: ${JSON.stringify({ type: "finish", finishReason })}\n\ndata: [DONE]\n\n`
const error = `data: ${JSON.stringify({ type: "error", errorText: "The AI provider is unavailable" })}\n\n`

/** A response body that arrives in the given network chunks. Records whether the reader gave it up. */
const bodyOf = (chunks: Array<string | Uint8Array>) => {
  const state = { cancelled: false, pulled: 0 }
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const chunk = chunks[state.pulled++]
        if (chunk === undefined) {
          controller.close()
        } else {
          controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk)
        }
      },
      cancel() {
        state.cancelled = true
      },
    },
    { highWaterMark: 0 },
  )
  return { stream, state }
}

const read = async (chunks: Array<string | Uint8Array>) => {
  const seen: string[] = []
  const { stream, state } = bodyOf(chunks)
  const answer = await readAnswer(stream, (text) => seen.push(text))
  return { answer, seen, state }
}

const failure = async (body: ReadableStream<Uint8Array> | null, onText: (text: string) => void = () => {}) => {
  try {
    await readAnswer(body, onText)
  } catch (thrown) {
    return thrown
  }
  throw new Error("readAnswer did not throw")
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("readAnswer", () => {
  it("hands on the text so far every time more of it arrives, and returns the whole answer", async () => {
    const { answer, seen } = await read([
      'data: {"type":"start"}\n\n',
      delta("Conform "),
      delta("fișierului ") + delta("a.txt, "),
      'data: {"type":"text-end","id":"text-1"}\n\n',
      delta("da."),
      finish("stop"),
    ])
    expect(seen).toEqual(["Conform ", "Conform fișierului a.txt, ", "Conform fișierului a.txt, da."])
    expect(answer).toEqual({ text: "Conform fișierului a.txt, da.", cutOff: undefined })
  })

  it("puts together characters and events that the network split anywhere", async () => {
    const bytes = new TextEncoder().encode(delta("Știință și ") + delta("țânțari 🐟") + finish("stop"))
    const { answer, seen } = await read(Array.from(bytes, (byte) => Uint8Array.of(byte)))
    expect(answer.text).toBe("Știință și țânțari 🐟")
    expect(seen).toEqual(["Știință și ", "Știință și țânțari 🐟"])
  })

  it("reads a last event that no blank line follows", async () => {
    const { answer } = await read([delta("Bună!").trimEnd()])
    expect(answer.text).toBe("Bună!")
  })

  it.each(["length", "content-filter", "interrupted"] as const)("says when the answer was cut off (%s)", async (reason) => {
    const { answer } = await read([delta("Prima jumătate"), finish(reason)])
    expect(answer).toEqual({ text: "Prima jumătate", cutOff: reason })
  })

  it("fails with provider_error at an error in the stream and gives up the rest of the response", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {})
    const seen: string[] = []
    const { stream, state } = bodyOf([delta("Încep"), error, delta(" și nu mai ajung"), finish("stop")])

    const thrown = await failure(stream, (text) => seen.push(text))
    expect(thrown).toBeInstanceOf(ChatError)
    expect((thrown as ChatError).code).toBe("provider_error")
    expect(seen).toEqual(["Încep"])
    // Nothing after the error was asked for, and the connection was let go.
    expect(state.pulled).toBe(2)
    expect(state.cancelled).toBe(true)
    expect(logged).toHaveBeenCalledWith("Chat stream error:", "The AI provider is unavailable")
  })

  it("passes on a connection that breaks while the answer is read", async () => {
    const broken = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(delta("Încep")))
        controller.error(new TypeError("network error"))
      },
    })
    const thrown = await failure(broken)
    expect(thrown).toBeInstanceOf(TypeError)
    expect(thrown).not.toBeInstanceOf(ChatError)
  })

  it("fails with empty_answer when the stream ends without any text", async () => {
    for (const chunks of [[], [finish("stop")], [delta(" \n"), finish("stop")], [finish("content-filter")]]) {
      const { stream } = bodyOf(chunks)
      expect(await failure(stream)).toMatchObject({ code: "empty_answer" })
    }
    expect(await failure(null)).toMatchObject({ code: "empty_answer" })
  })
})
