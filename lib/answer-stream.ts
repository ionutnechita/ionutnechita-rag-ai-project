import { createDataStreamParser, type CutOffReason, type DataStreamEvent } from "./data-stream"

/**
 * A question that got no answer. The code is the one POST /api/chat answered
 * with, or one of the two decided here: "provider_error" for an answer that
 * failed on its way, "empty_answer" for one that ended without a word.
 */
export class ChatError extends Error {
  constructor(readonly code?: string) {
    super(code || "chat_error")
  }
}

export interface Answer {
  text: string
  /** Set when the provider ended the answer before it was complete. */
  cutOff?: CutOffReason
}

/**
 * Reads the body of a successful POST /api/chat response to its end.
 * `onText` is called with the whole text received so far whenever more of
 * it has arrived, so the answer can be shown while it grows.
 *
 * Throws a ChatError when the stream reports a failure, in which case the
 * rest of the response is given up, or when the answer has no text at all:
 * the model may end without an error and without a word, for instance when
 * the provider blocks the question.
 */
export async function readAnswer(
  body: ReadableStream<Uint8Array> | null,
  onText: (textSoFar: string) => void,
): Promise<Answer> {
  let text = ""
  let cutOff: CutOffReason | undefined

  const handleEvents = (events: DataStreamEvent[]) => {
    const before = text
    for (const event of events) {
      if (event.type === "error") {
        console.error("Chat stream error:", event.message)
        throw new ChatError("provider_error")
      }
      if (event.type === "cut-off") {
        cutOff = event.reason
      } else {
        text += event.text
      }
    }
    if (text !== before) {
      onText(text)
    }
  }

  if (body) {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    const parser = createDataStreamParser()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        handleEvents(parser.push(decoder.decode(value, { stream: true })))
      }
      handleEvents(parser.push(decoder.decode()))
      handleEvents(parser.flush())
    } catch (error) {
      // Nothing more is read: let the connection go instead of leaving the
      // rest of the response waiting for a reader.
      await reader.cancel().catch(() => {})
      throw error
    }
  }

  if (text.trim().length === 0) {
    throw new ChatError("empty_answer")
  }
  return { text, cutOff }
}
