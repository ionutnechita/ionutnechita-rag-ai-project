import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

// A local stand-in for the Ollama HTTP API (no real Ollama server is involved).
let server: Server
let client: typeof import("@/lib/ollama-client")
const requests: Array<{ url: string; body: unknown }> = []
let failuresLeft = 0

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = ""
    req.on("data", (chunk) => (raw += chunk))
    req.on("end", () => {
      requests.push({ url: req.url ?? "", body: raw ? JSON.parse(raw) : undefined })
      res.setHeader("Content-Type", "application/json")
      if (req.url === "/api/tags") {
        res.end(JSON.stringify({ models: [{ name: "nomic-embed-text:latest" }, { name: "llama3:8b" }] }))
      } else if (req.url === "/api/embeddings") {
        if (failuresLeft > 0) {
          failuresLeft--
          res.statusCode = 500
          res.end("{}")
          return
        }
        res.end(JSON.stringify({ embedding: [0.25, -0.5, 1] }))
      } else {
        res.statusCode = 404
        res.end("{}")
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  process.env.OLLAMA_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  delete process.env.OLLAMA_EMBEDDING_MODEL
  client = await import("@/lib/ollama-client")
})

afterAll(async () => {
  delete process.env.OLLAMA_BASE_URL
  await new Promise((resolve) => server.close(resolve))
})

describe("ollama client", () => {
  it("requests an embedding for the text with the configured model", async () => {
    requests.length = 0
    expect(await client.createEmbedding("țară și oraș")).toEqual([0.25, -0.5, 1])
    expect(requests).toEqual([{ url: "/api/embeddings", body: { model: "nomic-embed-text", prompt: "țară și oraș" } }])
  })

  it("retries a failed request", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {})
    requests.length = 0
    failuresLeft = 1
    expect(await client.createEmbedding("x")).toEqual([0.25, -0.5, 1])
    expect(requests).toHaveLength(2)
  })

  it("reports the server as reachable and lists its models", async () => {
    expect(await client.testOllamaConnection()).toBe(true)
    expect(await client.getAvailableModels()).toEqual(["nomic-embed-text:latest", "llama3:8b"])
  })
})
