/**
 * Why an answer ended before it was complete: at the provider's length
 * limit, because its content filter stepped in, or because its stream ended
 * without ever saying that the answer was finished.
 */
export type CutOffReason = "length" | "content-filter" | "interrupted"

const CUT_OFF_REASONS: readonly unknown[] = ["length", "content-filter", "interrupted"] satisfies CutOffReason[]

export type DataStreamEvent =
  | { type: "text"; text: string }
  | { type: "error"; message: string }
  /** The provider ended the answer early. */
  | { type: "cut-off"; reason: CutOffReason }

/**
 * Incremental parser for the AI SDK data stream protocol (UI message stream):
 * Server-Sent Events whose data is one JSON object each, e.g.
 * `data: {"type":"text-delta","id":"text-1","delta":"Hello"}` or
 * `data: {"type":"error","errorText":"..."}`, ended by `data: [DONE]`. The
 * finish part matters only when its reason says the answer was cut off; the
 * other parts (start, text-start, ...) are bookkeeping and ignored here.
 * Network chunks do not respect event boundaries, so an incomplete trailing
 * event is kept until the rest arrives.
 */
export function createDataStreamParser() {
  let pending = ""

  /** One event: the lines up to a blank line. Its data is the `data:` fields joined by newlines. */
  const parseEvent = (block: string): DataStreamEvent | null => {
    const data = block
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(line.charAt(5) === " " ? 6 : 5))
      .join("\n")
    if (data.length === 0 || data === "[DONE]") {
      return null
    }

    try {
      const part: unknown = JSON.parse(data)
      if (typeof part !== "object" || part === null) {
        return null
      }
      const { type, delta, errorText, finishReason } = part as Record<string, unknown>
      if (type === "text-delta" && typeof delta === "string") {
        return { type: "text", text: delta }
      }
      if (type === "error") {
        return { type: "error", message: typeof errorText === "string" ? errorText : "" }
      }
      if (type === "finish" && CUT_OFF_REASONS.includes(finishReason)) {
        return { type: "cut-off", reason: finishReason as CutOffReason }
      }
      return null
    } catch {
      return null
    }
  }

  const collect = (blocks: string[]) =>
    blocks.map(parseEvent).filter((event): event is DataStreamEvent => event !== null)

  return {
    /** Feeds decoded text and returns the events completed by it. */
    push(text: string): DataStreamEvent[] {
      // SSE allows CRLF, CR and LF line ends. A CR that ends a chunk may be
      // half of a CRLF, so it waits for the next chunk.
      const buffered = pending + text
      const held = buffered.endsWith("\r") ? "\r" : ""
      const normalized = buffered.slice(0, buffered.length - held.length).replace(/\r\n?/g, "\n")
      const blocks = normalized.split("\n\n")
      pending = (blocks.pop() ?? "") + held
      return collect(blocks)
    },
    /** Call once the stream has ended to handle a last event without a blank line after it. */
    flush(): DataStreamEvent[] {
      const rest = pending.replace(/\r\n?/g, "\n")
      pending = ""
      return collect([rest])
    },
  }
}
