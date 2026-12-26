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

const splitEvery = (text: string, size: number) => text.match(new RegExp(`[\\s\\S]{1,${size}}`, "g")) ?? []

// The exact bytes POST /api/chat answered with for a mock model (ai 7.1.20),
// captured from the route handler: a complete answer, a provider that
// refuses the request, and a provider that fails after some text.
const stream =
  'data: {"type":"start"}\n\n' +
  'data: {"type":"start-step"}\n\n' +
  'data: {"type":"text-start","id":"text-1"}\n\n' +
  'data: {"type":"text-delta","id":"text-1","delta":"Conform fișierului "}\n\n' +
  'data: {"type":"text-delta","id":"text-1","delta":"raport.pdf, \\"țara\\"\\n"}\n\n' +
  'data: {"type":"text-delta","id":"text-1","delta":"are 0:2 puncte."}\n\n' +
  'data: {"type":"text-end","id":"text-1"}\n\n' +
  'data: {"type":"finish-step"}\n\n' +
  'data: {"type":"finish","finishReason":"stop"}\n\n' +
  "data: [DONE]\n\n"

const refused =
  'data: {"type":"start"}\n\n' +
  'data: {"type":"error","errorText":"The AI provider rejected the request (HTTP 400)"}\n\n' +
  "data: [DONE]\n\n"

const brokenOff =
  'data: {"type":"start"}\n\n' +
  'data: {"type":"start-step"}\n\n' +
  'data: {"type":"text-start","id":"text-1"}\n\n' +
  'data: {"type":"text-delta","id":"text-1","delta":"Încep"}\n\n' +
  'data: {"type":"error","errorText":"The AI provider is unavailable"}\n\n' +
  'data: {"type":"finish-step"}\n\n' +
  'data: {"type":"finish","finishReason":"error"}\n\n' +
  "data: [DONE]\n\n"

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
      expect(parseAll(splitEvery(stream, size))).toEqual(expected)
    }
  })

  it("reports error parts", () => {
    expect(parseAll([refused])).toEqual([
      { type: "error", message: "The AI provider rejected the request (HTTP 400)" },
    ])
    expect(parseAll([brokenOff])).toEqual([
      { type: "text", text: "Încep" },
      { type: "error", message: "The AI provider is unavailable" },
    ])
  })

  it("reports an answer that the provider cut off, and no other way of ending", () => {
    const ended = (finishReason: string) =>
      'data: {"type":"text-delta","id":"text-1","delta":"Jumătate"}\n\n' +
      'data: {"type":"text-end","id":"text-1"}\n\n' +
      'data: {"type":"finish-step"}\n\n' +
      `data: {"type":"finish","finishReason":"${finishReason}"}\n\n` +
      "data: [DONE]\n\n"
    const text: DataStreamEvent = { type: "text", text: "Jumătate" }

    expect(parseAll([ended("length")])).toEqual([text, { type: "cut-off", reason: "length" }])
    expect(parseAll([ended("content-filter")])).toEqual([text, { type: "cut-off", reason: "content-filter" }])
    // The provider's stream ended in an orderly way but never said the answer was complete.
    expect(parseAll([ended("interrupted")])).toEqual([text, { type: "cut-off", reason: "interrupted" }])
    for (const reason of ["stop", "error", "other", "tool-calls"]) {
      expect(parseAll([ended(reason)])).toEqual([text])
    }
    expect(parseAll(['data: {"type":"finish"}\n\n', 'data: {"type":"finish","finishReason":7}\n\n'])).toEqual([])
  })

  it("accepts CRLF line ends, comments and data without a space, as Server-Sent Events allow", () => {
    const sse =
      ": keep-alive\r\n\r\n" +
      'event: message\r\ndata:{"type":"text-delta","id":"t","delta":"a"}\r\n\r\n' +
      'data: {"type":"text-delta",\r\ndata: "id":"t","delta":"b"}\r\n\r\n'
    const events: DataStreamEvent[] = [
      { type: "text", text: "a" },
      { type: "text", text: "b" },
    ]
    for (let size = 1; size <= 30; size++) {
      expect(parseAll(splitEvery(sse, size))).toEqual(events)
    }
  })

  it("handles a last event without a blank line and skips malformed events", () => {
    expect(
      parseAll([
        'data: {"type":"text-delta","id":"t","delta":"a"}\n\n' +
          'data: {"type":"text-delta","id":"t","delta":{"old":"shape"}}\n\n' +
          'data: {"type":"text-delta","delta":"broken\n\n' +
          '0:"the line protocol of ai 4"\n\n' +
          "data: 42\n\nnot a part\n\n" +
          'data: {"type":"text-delta","id":"t","delta":"z"}',
      ]),
    ).toEqual([
      { type: "text", text: "a" },
      { type: "text", text: "z" },
    ])
  })
})
