"use client"

import type React from "react"

import { useState, useRef, useEffect } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Send, Plus, FileText, Upload, Bot } from "lucide-react"
import { ChatMessage } from "@/components/chat-message"
import { OllamaStatus } from "@/components/ollama-status"
import { GeminiStatus } from "@/components/gemini-status"
import { DocumentUploadDialog } from "@/components/document-upload-dialog"
import { DocumentSidebarList } from "@/components/document-sidebar-list"
import { ChatSessionItem } from "@/components/chat-session-item"
import { createDataStreamParser, type CutOffReason, type DataStreamEvent } from "@/lib/data-stream"
import { toRequestMessages } from "@/lib/chat-history"

interface ChatSession {
  id: string
  title: string
  createdAt: string
  updatedAt: string
}

interface Message {
  id: string
  role: "user" | "assistant"
  content: string
  createdAt?: string
  /** An error notice written by this page; never sent to the server. */
  local?: boolean
}

interface StoredMessage {
  id?: number
  role: "user" | "assistant"
  content: string
  createdAt?: string
}

interface Document {
  id: string
  name: string
  type: string
  size: number
  chunks: number
  status: "processing" | "completed" | "failed"
  progress: number
  createdAt: string
}

async function fetchMessages(sessionId: string): Promise<Message[] | null> {
  try {
    const response = await fetch(`/api/chat-sessions/${sessionId}/messages`)
    if (!response.ok) return null

    const data = await response.json()
    return data.messages.map((msg: StoredMessage) => ({
      id: msg.id?.toString() || `msg_${Date.now()}_${Math.random()}`,
      role: msg.role,
      content: msg.content,
      createdAt: msg.createdAt,
    }))
  } catch (error) {
    console.error("Failed to load messages:", error)
    return null
  }
}

async function fetchDocuments(): Promise<Document[] | null> {
  try {
    const response = await fetch("/api/documents")
    if (!response.ok) return null

    const data = await response.json()
    return data.documents
  } catch (error) {
    console.error("Failed to load documents:", error)
    return null
  }
}

class ChatError extends Error {
  constructor(readonly code?: string) {
    super(code || "chat_error")
  }
}

/** The notice shown under an answer that the provider ended early. */
function cutOffMessage(reason: CutOffReason): string {
  switch (reason) {
    case "length":
      return "Răspunsul de mai sus a fost întrerupt: a atins lungimea maximă permisă. Cere continuarea într-un mesaj nou."
    case "content-filter":
      return "Răspunsul de mai sus a fost întrerupt de filtrul de conținut al modelului AI și este incomplet."
    case "interrupted":
      return "Răspunsul de mai sus s-a oprit înainte ca modelul AI să îl termine și poate fi incomplet. Pune întrebarea din nou pentru un răspuns întreg."
  }
}

function chatErrorMessage(error: unknown): string {
  switch (error instanceof ChatError ? error.code : undefined) {
    case "provider_not_configured":
      return "Cheia API pentru Gemini nu este configurată pe server (GOOGLE_GENERATIVE_AI_API_KEY)."
    case "provider_error":
      return "Modelul AI nu a putut răspunde. Verifică cheia API și conexiunea, apoi încearcă din nou."
    case "empty_answer":
      return "Modelul AI nu a dat niciun răspuns la această întrebare. Reformulează întrebarea și încearcă din nou."
    case "session_not_found":
      return "Această conversație nu mai există. Creează un chat nou."
    default:
      return "Ne pare rău, a apărut o eroare. Te rugăm să încerci din nou."
  }
}

export default function RAGChatbot() {
  const [chatSessions, setChatSessions] = useState<ChatSession[]>([])
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const [input, setInput] = useState("")
  // The answers that are on their way, by session, with the text received so
  // far. Kept per session and apart from the stored messages: an answer on
  // its way in one chat must not block the others or look pending there, and
  // it must still be on screen, and growing, when the user comes back to it.
  const [streamingAnswers, setStreamingAnswers] = useState<Readonly<Record<string, Message>>>({})
  const streamingAnswer = currentSessionId !== null ? streamingAnswers[currentSessionId] : undefined
  const isLoading = streamingAnswer !== undefined
  const [documents, setDocuments] = useState<Document[]>([])
  const [showUploadDialog, setShowUploadDialog] = useState(false)
  const scrollAreaRef = useRef<HTMLDivElement>(null)

  // The session on screen right now, for callbacks that outlive a render.
  const activeSessionIdRef = useRef<string | null>(null)
  useEffect(() => {
    activeSessionIdRef.current = currentSessionId
  }, [currentSessionId])

  // The notice this page wrote about the last answer of a session: that it
  // failed or was cut off. It is not stored, so it is put back under the
  // stored messages whenever they are loaded, until the next question there.
  // Otherwise a chat whose answer failed while another chat was on screen
  // would show the question alone, with no word about what happened.
  const noticesRef = useRef(new Map<string, Message>())
  const withNotice = (sessionId: string, loaded: Message[]) => {
    const notice = noticesRef.current.get(sessionId)
    return notice ? [...loaded, notice] : loaded
  }

  /** Reloads the messages of a session, unless another one was selected in the meantime. */
  const reloadMessages = async (sessionId: string) => {
    if (activeSessionIdRef.current !== sessionId) return
    const loaded = await fetchMessages(sessionId)
    if (loaded && activeSessionIdRef.current === sessionId) setMessages(withNotice(sessionId, loaded))
  }

  const loadDocuments = async () => {
    const loaded = await fetchDocuments()
    if (loaded) setDocuments(loaded)
  }

  // Load chat sessions and documents on mount
  useEffect(() => {
    let cancelled = false

    const loadChatSessions = async () => {
      try {
        const response = await fetch("/api/chat-sessions")
        if (!response.ok || cancelled) return

        const data = await response.json()
        const sessions: ChatSession[] = data.sessions
        setChatSessions(sessions)

        // Select the default session, creating it if it doesn't exist
        const defaultSession = sessions.find((s) => s.title.startsWith("Chat Principal"))
        if (defaultSession) {
          setCurrentSessionId(defaultSession.id)
          return
        }

        const title = `Chat Principal_${Math.floor(Math.random() * 100)}`
        const created = await fetch("/api/chat-sessions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title }),
        })
        if (!created.ok || cancelled) return

        const { session } = await created.json()
        setChatSessions((prev) => [session, ...prev])
        setCurrentSessionId(session.id)
      } catch (error) {
        console.error("Failed to load chat sessions:", error)
      }
    }

    void loadChatSessions()
    void fetchDocuments().then((loaded) => {
      if (loaded && !cancelled) setDocuments(loaded)
    })

    return () => {
      cancelled = true
    }
  }, [])

  // Load messages when session changes
  useEffect(() => {
    if (!currentSessionId) return

    // Ignore the answer if another session was selected in the meantime.
    let cancelled = false
    void fetchMessages(currentSessionId).then((loaded) => {
      if (loaded && !cancelled) setMessages(withNotice(currentSessionId, loaded))
    })

    return () => {
      cancelled = true
    }
  }, [currentSessionId])

  // Auto-scroll to bottom when new messages arrive
  useEffect(() => {
    if (scrollAreaRef.current) {
      const scrollContainer = scrollAreaRef.current.querySelector("[data-radix-scroll-area-viewport]")
      if (scrollContainer) {
        scrollContainer.scrollTop = scrollContainer.scrollHeight
      }
    }
  }, [messages, streamingAnswer])

  const createNewChat = async () => {
    try {
      const response = await fetch("/api/chat-sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "New Chat" }),
      })

      if (response.ok) {
        const data = await response.json()
        setChatSessions((prev) => [data.session, ...prev])
        setCurrentSessionId(data.session.id)
        setMessages([])
      }
    } catch (error) {
      console.error("Failed to create new chat:", error)
    }
  }

  const deleteChat = async (sessionId: string, e: React.MouseEvent) => {
    e.stopPropagation()

    // Don't allow deleting the default session
    const session = chatSessions.find((s) => s.id === sessionId)
    if (session?.title.startsWith("Chat Principal")) {
      return
    }

    try {
      const response = await fetch(`/api/chat-sessions/${sessionId}`, {
        method: "DELETE",
      })

      if (response.ok) {
        setChatSessions((prev) => prev.filter((s) => s.id !== sessionId))
        if (currentSessionId === sessionId) {
          const remaining = chatSessions.filter((s) => s.id !== sessionId)
          const defaultSession = remaining.find((s) => s.title.startsWith("Chat Principal"))
          setCurrentSessionId(defaultSession ? defaultSession.id : remaining.length > 0 ? remaining[0].id : null)
          setMessages([])
        }
      }
    } catch (error) {
      console.error("Failed to delete chat:", error)
    }
  }

  const renameChat = async (sessionId: string, newTitle: string) => {
    try {
      const response = await fetch(`/api/chat-sessions/${sessionId}/rename`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: newTitle }),
      })

      if (response.ok) {
        setChatSessions((prev) =>
          prev.map((session) => (session.id === sessionId ? { ...session, title: newTitle } : session)),
        )
      }
    } catch (error) {
      console.error("Failed to rename chat:", error)
    }
  }

  const deleteDocument = async (documentId: string) => {
    try {
      const response = await fetch(`/api/documents/${documentId}`, {
        method: "DELETE",
      })

      if (response.ok) {
        setDocuments((prev) => prev.filter((doc) => doc.id !== documentId))
      }
    } catch (error) {
      console.error("Failed to delete document:", error)
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!input.trim() || isLoading || !currentSessionId) return

    // The session this question belongs to; another one may be on screen by
    // the time the answer ends or fails.
    const sessionId = currentSessionId

    const userMessage: Message = {
      id: `msg_${Date.now()}_${Math.random()}`,
      role: "user",
      content: input.trim(),
      createdAt: new Date().toISOString(),
    }

    // Add user message immediately
    setMessages((prev) => [...prev, userMessage])
    setInput("")
    noticesRef.current.delete(sessionId)

    // The answer starts empty and is filled in as it arrives
    const assistantMessage: Message = {
      id: `msg_${Date.now() + 1}_${Math.random()}`,
      role: "assistant",
      content: "",
      createdAt: new Date().toISOString(),
    }

    setStreamingAnswers((prev) => ({ ...prev, [sessionId]: assistantMessage }))

    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionId,
          messages: toRequestMessages([...messages, userMessage]),
        }),
      })

      if (!response.ok) {
        const failure = await response.json().catch(() => null)
        throw new ChatError(failure?.code)
      }

      const reader = response.body?.getReader()
      const decoder = new TextDecoder()
      const parser = createDataStreamParser()
      let assistantContent = ""
      let cutOff: CutOffReason | undefined

      const handleEvents = (events: DataStreamEvent[]) => {
        for (const event of events) {
          if (event.type === "error") {
            console.error("Chat stream error:", event.message)
            throw new ChatError("provider_error")
          }

          if (event.type === "cut-off") {
            cutOff = event.reason
            continue
          }

          assistantContent += event.text
        }

        if (events.length > 0) {
          // Update the assistant message in real-time
          setStreamingAnswers((prev) => ({ ...prev, [sessionId]: { ...assistantMessage, content: assistantContent } }))
        }
      }

      if (reader) {
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          handleEvents(parser.push(decoder.decode(value, { stream: true })))
        }
        handleEvents(parser.push(decoder.decode()))
        handleEvents(parser.flush())
      }

      // The model may end without an error and without a word, for instance
      // when the provider blocks the question. Say so instead of showing nothing.
      if (assistantContent.trim().length === 0) {
        throw new ChatError("empty_answer")
      }

      // The finished answer joins the messages of its chat, if that chat is
      // on screen; otherwise it is loaded with the chat when the user returns.
      if (activeSessionIdRef.current === sessionId) {
        setMessages((prev) => [...prev, { ...assistantMessage, content: assistantContent }])
      }

      // An answer the provider cut off is stored like any other, and nothing
      // in the stored answer says so: only this page knows, until it is reloaded.
      if (cutOff) {
        const notice: Message = {
          id: `notice_${Date.now()}`,
          role: "assistant",
          content: cutOffMessage(cutOff),
          createdAt: new Date().toISOString(),
          local: true,
        }
        noticesRef.current.set(sessionId, notice)
        if (activeSessionIdRef.current === sessionId) {
          setMessages((prev) => [...prev, notice])
        }
      }

      // Reload messages to get the saved versions with proper IDs
      // The user may switch sessions before this runs: it must not put this
      // session's messages into the other one.
      setTimeout(() => {
        void reloadMessages(sessionId)
      }, 500)
    } catch (error) {
      console.error("Chat error:", error)

      // The error belongs to the session that asked. If another session is
      // on screen now, it must not appear there as if that chat had failed;
      // it is shown when the user returns to the chat that asked.
      const errorMessage: Message = {
        id: `error_${Date.now()}`,
        role: "assistant",
        content: chatErrorMessage(error),
        createdAt: new Date().toISOString(),
        local: true,
      }
      noticesRef.current.set(sessionId, errorMessage)
      if (activeSessionIdRef.current === sessionId) {
        setMessages((prev) => [...prev, errorMessage])
      }
    } finally {
      // Whatever was received of a failed answer goes away with it.
      setStreamingAnswers((prev) => {
        const next = { ...prev }
        delete next[sessionId]
        return next
      })
    }
  }

  const completedDocuments = documents.filter((d) => d.status === "completed")

  return (
    <div className="flex h-screen bg-gray-50">
      {/* Sidebar */}
      <div className="w-80 bg-gray-900 text-white flex flex-col">
        {/* New Chat Button */}
        <div className="p-3 flex-shrink-0">
          <Button onClick={createNewChat} className="w-full bg-blue-600 hover:bg-blue-700 text-white">
            <Plus className="h-4 w-4 mr-2" />
            New Chat
          </Button>
        </div>

        {/* Chat History */}
        <div className="px-3 flex-shrink-0">
          <div>
            <h3 className="text-xs font-semibold text-gray-300 mb-2">Chat History</h3>
            <ScrollArea className="max-h-32">
              <div className="space-y-1">
                {chatSessions.map((session) => (
                  <ChatSessionItem
                    key={session.id}
                    session={session}
                    isActive={currentSessionId === session.id}
                    onSelect={() => setCurrentSessionId(session.id)}
                    onDelete={(e) => deleteChat(session.id, e)}
                    onRename={(newTitle) => renameChat(session.id, newTitle)}
                  />
                ))}
              </div>
            </ScrollArea>
          </div>
        </div>

        {/* Documents List - Expandable */}
        <div className="flex-1 flex flex-col min-h-0 px-3 pt-4 border-t border-gray-700">
          <DocumentSidebarList documents={documents} onRefresh={loadDocuments} onDelete={deleteDocument} />
        </div>

        {/* Bottom Section - Fixed */}
        <div className="p-3 border-t border-gray-700 space-y-3 flex-shrink-0">
          {/* AI Services Status */}
          <div className="space-y-2">
            <OllamaStatus />
            <GeminiStatus />
          </div>

          {/* Upload Document Button */}
          <Button
            onClick={() => setShowUploadDialog(true)}
            className="w-full bg-gradient-to-r from-green-600 to-green-700 hover:from-green-700 hover:to-green-800 text-white font-medium shadow-lg border-0 transition-all duration-200 hover:shadow-xl"
          >
            <Upload className="h-4 w-4 mr-2" />
            Upload Document
          </Button>
        </div>
      </div>

      {/* Main Chat Area */}
      <div className="flex-1 flex flex-col">
        {/* Header */}
        <div className="bg-white border-b px-6 py-4 flex items-center justify-between">
          <h1 className="text-xl font-semibold text-gray-900">Chat Inteligent</h1>
          <div className="flex items-center gap-2 text-sm text-gray-600">
            <FileText className="h-4 w-4" />
            <span>{completedDocuments.length} documente active</span>
          </div>
        </div>

        {/* Messages Area */}
        <ScrollArea ref={scrollAreaRef} className="flex-1 bg-white">
          <div className="max-w-4xl mx-auto px-6 py-8">
            {messages.length === 0 && !streamingAnswer ? (
              <div className="flex flex-col items-center justify-center py-12 text-center">
                <div className="p-4 bg-gray-100 rounded-full mb-6">
                  <Bot className="h-12 w-12 text-gray-600" />
                </div>
                <h2 className="text-2xl font-semibold text-gray-900 mb-4">Bună! Sunt asistentul tău AI</h2>
                <p className="text-gray-600 mb-6 max-w-md">
                  Pot să răspund la întrebări bazate pe documentele tale încărcate.
                </p>

                {completedDocuments.length > 0 && (
                  <div className="bg-blue-50 rounded-lg p-4 max-w-2xl">
                    <p className="text-sm text-blue-800 mb-3">
                      Am identificat {completedDocuments.length} documente disponibile pentru analiză:
                    </p>
                    <div className="text-xs text-blue-700 space-y-1">
                      <p className="font-medium">Documente disponibile:</p>
                      {completedDocuments.slice(0, 3).map((doc) => (
                        <div key={doc.id} className="bg-white/50 px-2 py-1 rounded">
                          {doc.name}
                        </div>
                      ))}
                      {completedDocuments.length > 3 && (
                        <div className="text-blue-600">+{completedDocuments.length - 3} documente</div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-6">
                {messages.map((message) => (
                  <ChatMessage key={message.id} message={message} />
                ))}
                {streamingAnswer && <ChatMessage key={streamingAnswer.id} message={streamingAnswer} />}
                {isLoading && (
                  <div className="flex items-center gap-3 text-gray-600">
                    <div className="animate-spin rounded-full h-5 w-5 border-b-2 border-blue-600"></div>
                    <span className="text-sm">Se gândește...</span>
                  </div>
                )}
              </div>
            )}
          </div>
        </ScrollArea>

        {/* Input Area */}
        <div className="bg-white border-t px-6 py-4">
          <form onSubmit={handleSubmit} className="max-w-4xl mx-auto">
            <div className="flex gap-3">
              <div className="flex-1 relative">
                <Input
                  value={input}
                  onChange={(e) => setInput(e.target.value)}
                  placeholder="Pune o întrebare despre documentele tale..."
                  disabled={isLoading || !currentSessionId}
                  className="pr-12 h-12 text-base border-gray-300 focus:border-blue-500 focus:ring-blue-500"
                />
              </div>
              <Button
                type="submit"
                disabled={isLoading || !input.trim() || !currentSessionId}
                className="h-12 px-6 bg-blue-600 hover:bg-blue-700"
              >
                <Send className="h-4 w-4" />
              </Button>
            </div>
            <p className="text-xs text-gray-500 mt-2 text-center">Scrie un mesaj pentru a începe conversația</p>
          </form>
        </div>
      </div>

      {/* Upload Dialog */}
      <DocumentUploadDialog
        open={showUploadDialog}
        onOpenChange={setShowUploadDialog}
        onUploadComplete={() => {
          loadDocuments()
          setShowUploadDialog(false)
        }}
      />
    </div>
  )
}
