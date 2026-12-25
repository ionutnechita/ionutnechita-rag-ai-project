import { isRecord } from "./http"

export const MAX_CHAT_MESSAGES = 200
export const MAX_MESSAGE_LENGTH = 20_000

export interface ChatRequestMessage {
  role: "user" | "assistant"
  content: string
}

export interface ChatRequest {
  sessionId: string
  messages: ChatRequestMessage[]
  /** The question to answer: the last message, always from the user. */
  question: string
}

export type ChatRequestResult = { ok: true; request: ChatRequest } | { ok: false; error: string }

const invalid = (error: string): ChatRequestResult => ({ ok: false, error })

/** Validates the body of POST /api/chat. Never throws. */
export function parseChatRequest(body: unknown): ChatRequestResult {
  if (!isRecord(body)) {
    return invalid("Expected a JSON object")
  }

  const { sessionId, messages } = body
  if (typeof sessionId !== "string" || sessionId.length === 0 || sessionId.length > 200) {
    return invalid("sessionId is required")
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    return invalid("messages must be a non-empty array")
  }
  if (messages.length > MAX_CHAT_MESSAGES) {
    return invalid(`Too many messages (at most ${MAX_CHAT_MESSAGES})`)
  }

  const parsed: ChatRequestMessage[] = []
  for (const message of messages) {
    if (!isRecord(message)) {
      return invalid("Every message must be an object")
    }
    const { role, content } = message
    // "system" is deliberately not accepted: the system prompt is ours.
    if (role !== "user" && role !== "assistant") {
      return invalid("Message role must be 'user' or 'assistant'")
    }
    if (typeof content !== "string" || content.length > MAX_MESSAGE_LENGTH) {
      return invalid(`Message content must be a string of at most ${MAX_MESSAGE_LENGTH} characters`)
    }
    // Empty turns (e.g. an answer that failed mid-stream) are dropped: providers reject them.
    if (content.trim().length > 0) {
      parsed.push({ role, content })
    }
  }

  const question = messages[messages.length - 1] as ChatRequestMessage
  if (question.role !== "user" || question.content.trim().length === 0) {
    return invalid("The last message must be a non-empty user message")
  }

  return { ok: true, request: { sessionId, messages: parsed, question: question.content } }
}
