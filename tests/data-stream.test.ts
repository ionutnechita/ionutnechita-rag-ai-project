import { describe, expect, it } from "vitest"
import { createDataStreamParser, type DataStreamEvent } from "@/lib/data-stream"

const parseAll = (chunks: string[]) => {
  const parser = createDataStreamParser()
  const events: DataStreamEvent[] = []
  for (const chunk of chunks) {
    events.push(...parser.push(chunk))
  }
  events.push(...parser.flush())
  return events
}

const stream =
  'f:{"messageId":"msg-1"}\n' +
  '0:"Conform fișierului "\n' +
  '0:"raport.pdf, \\"țara\\"\\n"\n' +
  '0:"are 0:2 puncte."\n' +
  'e:{"finishReason":"stop","usage":{"promptTokens":1,"completionTokens":2},"isContinued":false}\n' +
  'd:{"finishReason":"stop","usage":{"promptTokens":1,"completionTokens":2}}\n'

const expected: DataStreamEvent[] = [
  { type: "text", text: "Conform fișierului " },
  { type: "text", text: 'raport.pdf, "țara"\n' },
  { type: "text", text: "are 0:2 puncte." },
]

describe("createDataStreamParser", () => {
  it("extracts the text deltas and ignores bookkeeping parts", () => {
    expect(parseAll([stream])).toEqual(expected)
  })

  it("gives the same result however the network splits the stream", () => {
    for (let size = 1; size <= 40; size++) {
      const chunks = stream.match(new RegExp(`[\\s\\S]{1,${size}}`, "g")) ?? []
      expect(parseAll(chunks)).toEqual(expected)
    }
  })

  it("reports error parts", () => {
    expect(parseAll(['0:"a"\n3:"The AI provider is unavailable"\n'])).toEqual([
      { type: "text", text: "a" },
      { type: "error", message: "The AI provider is unavailable" },
    ])
  })

  it("handles a last line without a newline and skips malformed lines", () => {
    expect(parseAll(['0:"a"\n0:{"content":"old format"}\n0:"broken\n\nnot a part\n0:"z"'])).toEqual([
      { type: "text", text: "a" },
      { type: "text", text: "z" },
    ])
  })
})
