import type { NextRequest } from "next/server"
import { APICallError, RetryError, createUIMessageStreamResponse, streamText, toUIMessageStream } from "ai"
import { google } from "@ai-sdk/google"
import {
  searchSimilarChunks,
  saveChatMessage,
  getChatMessages,
  getChatSession,
  type SimilarChunk,
} from "@/lib/database"
import { parseChatRequest } from "@/lib/chat-request"
import { readJsonBody } from "@/lib/http"
import { AI_MODELS } from "@/lib/constants"

// Maximum duration in seconds for this API route
export const maxDuration = 30 // Static value required by Next.js

// How many chunks are handed to the model as context.
const CONTEXT_CHUNKS = 59

function errorResponse(status: number, code: string, error: string) {
  return Response.json({ error, code }, { status })
}

function buildContext(relevantChunks: SimilarChunk[]): string {
  if (relevantChunks.length === 0) {
    return "Nu am găsit informații relevante în documentele încărcate pentru această întrebare."
  }

  const chunksByFile = new Map<string, SimilarChunk[]>()
  for (const chunk of relevantChunks) {
    const chunks = chunksByFile.get(chunk.fileName) ?? []
    chunks.push(chunk)
    chunksByFile.set(chunk.fileName, chunks)
  }

  let context = "Context din documentele încărcate:\n\n"
  for (const [fileName, chunks] of chunksByFile) {
    context += `=== Din fișierul: ${fileName} ===\n`
    for (const chunk of chunks) {
      context += `Fragment ${chunk.chunkIndex + 1}/${chunk.totalChunks} (similaritate: ${chunk.similarity.toFixed(3)}):\n${chunk.content}\n\n`
    }
    context += "\n"
  }

  console.log(`Found relevant content from ${chunksByFile.size} files`)
  return context
}

/** What the client is told when the model fails mid-stream. Details stay in the server log. */
function describeProviderError(error: unknown): string {
  // A request that was tried again and kept failing, such as one over the
  // quota (429), arrives wrapped around the error of the last attempt.
  const cause = RetryError.isInstance(error) ? error.lastError : error
  // A response that started well and then broke off also carries a status (200).
  if (APICallError.isInstance(cause) && cause.statusCode && cause.statusCode >= 400) {
    return `The AI provider rejected the request (HTTP ${cause.statusCode})`
  }
  return "The AI provider is unavailable"
}

/**
 * A provider connection that is lost mid-answer does not arrive as an error
 * part: reading the stream throws. Left alone, that breaks the response off
 * with nothing in the server log. It is logged and reported to the client
 * like every other provider failure instead.
 */
function reportingBrokenStream<CHUNK>(
  stream: ReadableStream<CHUNK>,
  signal: AbortSignal,
  toErrorChunk: (error: unknown) => CHUNK,
): ReadableStream<CHUNK> {
  const reader = stream.getReader()
  return new ReadableStream<CHUNK>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          controller.close()
        } else {
          controller.enqueue(value)
        }
      } catch (error) {
        // A client that went away is not a provider failure.
        if (!signal.aborted) {
          console.error("Chat stream error:", error)
          controller.enqueue(toErrorChunk(error))
        }
        controller.close()
      }
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
}

export async function POST(req: NextRequest) {
  try {
    const parsed = parseChatRequest(await readJsonBody(req))
    if (!parsed.ok) {
      return errorResponse(400, "invalid_request", parsed.error)
    }
    const { sessionId, messages, question } = parsed.request

    if (!getChatSession(sessionId)) {
      return errorResponse(404, "session_not_found", "Chat session not found")
    }

    // Fail fast with a clear answer instead of an error buried in the stream.
    if (!process.env.GOOGLE_GENERATIVE_AI_API_KEY) {
      return errorResponse(503, "provider_not_configured", "GOOGLE_GENERATIVE_AI_API_KEY is not configured")
    }

    console.log(`Processing chat request for session ${sessionId} (${question.length} characters)`)

    // The question is stored now, not with the answer: an answer that fails
    // or is aborted must not take the question with it. A question that is
    // still unanswered and is sent again (a retry) is not stored twice.
    const lastStored = getChatMessages(sessionId).at(-1)
    if (lastStored?.role !== "user" || lastStored.content !== question) {
      saveChatMessage({ sessionId, role: "user", content: question })
    }

    // Search for relevant document chunks using Ollama embeddings
    const relevantChunks = await searchSimilarChunks(question, CONTEXT_CHUNKS)
    const context = buildContext(relevantChunks)

    const systemPrompt = `Ești un asistent AI specializat în analiza documentelor. 

INSTRUCȚIUNI IMPORTANTE:
1. Folosește DOAR informațiile din contextul furnizat pentru a răspunde la întrebări
2. Când citezi informații, MENȚIONEAZĂ ÎNTOTDEAUNA numele fișierului sursă
3. Dacă informația provine din mai multe fișiere, specifică fiecare sursă
4. Dacă nu găsești informația în context, spune clar că nu ai informații suficiente
5. Când te referi la tabele sau date specifice, menționează fișierul din care provin
6. Răspunde în română și fii precis și concis

Format pentru citare: "Conform fișierului [nume_fișier], ..."

${context}`

    const result = streamText({
      model: google(AI_MODELS.GEMINI.CHAT),
      instructions: systemPrompt,
      messages,
      abortSignal: req.signal,
      onError: ({ error }) => {
        console.error("Chat stream error:", error)
      },
      onEnd: async (result) => {
        // An answer the provider broke off is shown to the user as an error,
        // so its beginning is not kept as if it were the answer.
        if (result.finishReason === "error" || result.text.trim().length === 0) {
          return
        }
        // The session may have been deleted while the answer was streaming:
        // there is nowhere to keep the answer, and nothing went wrong.
        if (!getChatSession(sessionId)) {
          console.log("Chat session was deleted, the answer is not saved")
          return
        }
        try {
          saveChatMessage({ sessionId, role: "assistant", content: result.text })
          console.log("Chat answer saved to database")
        } catch (error) {
          console.error("Failed to save the chat answer:", error)
        }
      },
    })

    return createUIMessageStreamResponse({
      stream: reportingBrokenStream(
        toUIMessageStream({ stream: result.stream, onError: describeProviderError }),
        req.signal,
        (error) => ({ type: "error", errorText: describeProviderError(error) }),
      ),
    })
  } catch (error) {
    console.error("Chat error:", error)
    return errorResponse(500, "internal_error", "Internal Server Error")
  }
}
