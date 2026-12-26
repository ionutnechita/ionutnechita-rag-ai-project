export interface DisplayedMessage {
  role: "user" | "assistant"
  content: string
  /** Set on messages the interface made up itself, such as an error notice. */
  local?: boolean
}

/**
 * The conversation to send with a question. Notices the interface wrote
 * itself are left out: the model never said them, and sent as assistant
 * turns they would be taken for its own earlier answers.
 */
export function toRequestMessages(messages: DisplayedMessage[]): Array<{ role: "user" | "assistant"; content: string }> {
  return messages.filter((message) => !message.local).map(({ role, content }) => ({ role, content }))
}
