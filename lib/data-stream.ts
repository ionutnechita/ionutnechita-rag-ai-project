export type DataStreamEvent = { type: "text"; text: string } | { type: "error"; message: string }

/**
 * Incremental parser for the AI SDK data stream protocol, where every line is
 * `<type>:<json>`: `0:"text delta"`, `3:"error message"`, plus bookkeeping
 * parts that are ignored here. Network chunks do not respect line boundaries,
 * so an incomplete trailing line is kept until the rest arrives.
 */
export function createDataStreamParser() {
  let pending = ""

  const parseLine = (line: string): DataStreamEvent | null => {
    const separator = line.indexOf(":")
    if (separator <= 0) {
      return null
    }

    const type = line.slice(0, separator)
    if (type !== "0" && type !== "3") {
      return null
    }

    try {
      const value: unknown = JSON.parse(line.slice(separator + 1))
      if (typeof value !== "string") {
        return null
      }
      return type === "0" ? { type: "text", text: value } : { type: "error", message: value }
    } catch {
      return null
    }
  }

  const collect = (lines: string[]) =>
    lines.map(parseLine).filter((event): event is DataStreamEvent => event !== null)

  return {
    /** Feeds decoded text and returns the events completed by it. */
    push(text: string): DataStreamEvent[] {
      const lines = (pending + text).split("\n")
      pending = lines.pop() ?? ""
      return collect(lines)
    },
    /** Call once the stream has ended to handle a last line without a newline. */
    flush(): DataStreamEvent[] {
      const rest = pending
      pending = ""
      return collect([rest])
    },
  }
}
