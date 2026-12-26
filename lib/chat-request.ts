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
    if (typeof content !== "string") {
      return invalid("Message content must be a string")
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
  if (question.content.length > MAX_MESSAGE_LENGTH) {
    return invalid(`The question must be at most ${MAX_MESSAGE_LENGTH} characters`)
  }

  // The client sends the whole stored conversation with every question, so
  // the limits must not reject the history: a session that grew past them (or
  // holds one long answer) could never be continued. Older turns are dropped
  // and long ones shortened instead.
  let history = withoutUnansweredTurns(parsed).slice(-MAX_CHAT_MESSAGES).map((message, index, kept) =>
    index < kept.length - 1 && message.content.length > MAX_MESSAGE_LENGTH
      ? { ...message, content: message.content.slice(0, MAX_MESSAGE_LENGTH) }
      : message,
  )
  // A conversation starts with the user.
  history = history.slice(history.findIndex((message) => message.role === "user"))

  return { ok: true, request: { sessionId, messages: history, question: question.content } }
}

/**
 * Keeps only the last turn of every run of turns with the same role, so that
 * user and assistant turns alternate. A question whose answer failed stays in
 * the stored conversation with no answer after it; sent along with the next
 * question it would give the model two user turns in a row, which providers
 * handle differently, and a question nobody is waiting on any more.
 */
function withoutUnansweredTurns(messages: ChatRequestMessage[]): ChatRequestMessage[] {
  return messages.filter((message, index) => messages[index + 1]?.role !== message.role)
}
