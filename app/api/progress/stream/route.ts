import type { NextRequest } from "next/server"
import { getAllDocuments, toPublicDocument } from "@/lib/database"

export const dynamic = "force-dynamic"

const POLL_INTERVAL_MS = 1000

export async function GET(request: NextRequest) {
  const encoder = new TextEncoder()
  let interval: ReturnType<typeof setInterval> | undefined
  let onAbort: (() => void) | undefined

  // Stops polling. Safe to call more than once and from every exit path:
  // all documents done, client disconnect (abort or cancel) and errors.
  const stopPolling = () => {
    if (interval !== undefined) {
      clearInterval(interval)
      interval = undefined
    }
    if (onAbort) {
      request.signal.removeEventListener("abort", onAbort)
      onAbort = undefined
    }
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false

      const close = () => {
        if (closed) return
        closed = true
        stopPolling()
        try {
          controller.close()
        } catch {
          // Already closed or cancelled by the consumer.
        }
      }

      const send = (type: "initial" | "update") => {
        const documents = getAllDocuments().map(toPublicDocument)
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type, documents })}\n\n`))
        return documents
      }

      if (request.signal.aborted) {
        close()
        return
      }

      send("initial")

      interval = setInterval(() => {
        if (closed) return
        try {
          const documents = send("update")
          const allDone = documents.every((doc) => doc.status === "completed" || doc.status === "failed")
          if (allDone && documents.length > 0) {
            close()
          }
        } catch (error) {
          console.error("Stream error:", error)
          closed = true
          stopPolling()
          try {
            controller.error(error)
          } catch {
            // The consumer is already gone.
          }
        }
      }, POLL_INTERVAL_MS)

      onAbort = close
      request.signal.addEventListener("abort", onAbort, { once: true })
    },
    cancel() {
      stopPolling()
    },
  })

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  })
}
