import { readFile } from "fs/promises"
import { Worker } from "worker_threads"
import * as xml2js from "xml2js"
import { splitIntoChunks } from "./chunking"

/** A document that is refused because it exceeds a processing limit. The message is shown to the user. */
export class DocumentLimitError extends Error {}

export interface ProcessedChunk {
  content: string
  metadata: {
    fileName: string
    fileType: string
    chunkIndex: number
    totalChunks: number
    source: string
  }
}

export async function processDocument(filePath: string, mimeType: string, fileName: string): Promise<ProcessedChunk[]> {
  let content = ""

  try {
    if (mimeType === "application/pdf") {
      content = await extractPDFText(filePath)
    } else if (mimeType.includes("xml")) {
      content = await extractXMLText(filePath)
    } else if (mimeType === "text/plain") {
      content = await readFile(filePath, "utf-8")
    } else {
      throw new Error(`Unsupported file type: ${mimeType}`)
    }

    // Split content into chunks with metadata
    const textChunks = splitIntoChunks(content)

    return textChunks.map((chunk, index) => ({
      content: `[Sursă: ${fileName}]\n\n${chunk}`,
      metadata: {
        fileName,
        fileType: mimeType,
        chunkIndex: index,
        totalChunks: textChunks.length,
        source: fileName,
      },
    }))
  } catch (error) {
    if (error instanceof DocumentLimitError) {
      // An expected refusal, not a fault: one line, no stack trace.
      console.warn(`Document refused: ${fileName}: ${error.message}`)
    } else {
      console.error("Document processing error:", error)
    }
    throw error
  }
}

const DEFAULT_PDF_MAX_PAGES = 1000
const DEFAULT_PDF_TIMEOUT_SECONDS = 60
const DEFAULT_PDF_MAX_CONCURRENT = 2
const DEFAULT_PDF_WORKER_MEMORY_MB = 512
const MAX_TIMER_SECONDS = (2 ** 31 - 1) / 1000

function positiveNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

/** Most pages a PDF may have: PDF_MAX_PAGES from the environment, 1000 by default. */
export function getPdfMaxPages(): number {
  return Math.max(1, Math.floor(positiveNumber(process.env.PDF_MAX_PAGES, DEFAULT_PDF_MAX_PAGES)))
}

/** Longest a PDF may take to parse: PDF_TIMEOUT_SECONDS from the environment, 60 by default. */
export function getPdfTimeoutSeconds(): number {
  // A timer cannot wait longer than this; asked to, it fires at once.
  return Math.min(positiveNumber(process.env.PDF_TIMEOUT_SECONDS, DEFAULT_PDF_TIMEOUT_SECONDS), MAX_TIMER_SECONDS)
}

/** How many PDFs are parsed at the same time: PDF_MAX_CONCURRENT from the environment, 2 by default. */
export function getPdfMaxConcurrent(): number {
  return Math.max(1, Math.floor(positiveNumber(process.env.PDF_MAX_CONCURRENT, DEFAULT_PDF_MAX_CONCURRENT)))
}

/** Most heap memory one PDF parser may use, in megabytes: PDF_WORKER_MEMORY_MB from the environment, 512 by default. */
export function getPdfWorkerMemoryMb(): number {
  return Math.max(1, Math.floor(positiveNumber(process.env.PDF_WORKER_MEMORY_MB, DEFAULT_PDF_WORKER_MEMORY_MB)))
}

// Every PDF is parsed on a thread of its own, and uploads arrive
// independently of each other, so without a limit the number of parsers, and
// the memory they use together, grows with the number of uploads in flight.
// At most getPdfMaxConcurrent() run at once; the others wait their turn.
let activePdfExtractions = 0
const waitingPdfExtractions: Array<() => void> = []

async function withPdfExtractionSlot<T>(task: () => Promise<T>): Promise<T> {
  if (activePdfExtractions >= getPdfMaxConcurrent()) {
    // The slot is handed over by the extraction that ends, already counted.
    await new Promise<void>((resolve) => waitingPdfExtractions.push(resolve))
  } else {
    activePdfExtractions++
  }

  try {
    return await task()
  } finally {
    const next = waitingPdfExtractions.shift()
    if (next) {
      next()
    } else {
      activePdfExtractions--
    }
  }
}

// Runs in a worker thread. pdf.js parses on the thread that calls it and
// offers no way to interrupt that, so the only time limit that really stops
// the work is to end the thread it runs on. The package is resolved from the
// working directory, like every other external package of the server.
// One page more than the limit is requested, to tell "at the limit" from
// "over it" without parsing the rest of the document.
const PDF_WORKER_SOURCE = `
  const { parentPort, workerData } = require("worker_threads")
  const { PDFExtract } = require("pdf.js-extract")
  new PDFExtract().extract(workerData.filePath, { lastPage: workerData.maxPages + 1 }).then(
    (data) => {
      const pages = (data && data.pages) || []
      const text = pages.map((page) => (page.content || []).map((item) => item.str).join(" ")).join("\\n")
      parentPort.postMessage({ pages: pages.length, text })
    },
    (error) => parentPort.postMessage({ error: String((error && error.message) || error) }),
  )
`

type PdfWorkerResult = { pages: number; text: string } | { error: string }

function extractPDFText(filePath: string): Promise<string> {
  // The time limit starts with the parsing, not with the wait for a free slot.
  return withPdfExtractionSlot(() => parsePdfInWorker(filePath))
}

async function parsePdfInWorker(filePath: string): Promise<string> {
  const maxPages = getPdfMaxPages()
  const timeoutSeconds = getPdfTimeoutSeconds()
  const memoryMb = getPdfWorkerMemoryMb()
  // Beyond its memory limit the thread is ended; the server keeps running.
  const worker = new Worker(PDF_WORKER_SOURCE, {
    eval: true,
    workerData: { filePath, maxPages },
    resourceLimits: { maxOldGenerationSizeMb: memoryMb },
  })

  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await new Promise<PdfWorkerResult | "timeout">((resolve, reject) => {
      timer = setTimeout(() => resolve("timeout"), timeoutSeconds * 1000)
      worker.once("message", resolve)
      worker.once("error", reject)
      worker.once("exit", (code) => reject(new Error(`PDF worker stopped unexpectedly (exit code ${code})`)))
    })

    if (result === "timeout") {
      throw new DocumentLimitError(`PDF text extraction took too long (limit ${timeoutSeconds} s)`)
    }
    if ("error" in result) {
      throw new Error(result.error)
    }
    if (result.pages > maxPages) {
      throw new DocumentLimitError(`PDF has too many pages (limit ${maxPages})`)
    }
    return result.text
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ERR_WORKER_OUT_OF_MEMORY") {
      throw new DocumentLimitError(`PDF needs too much memory to parse (limit ${memoryMb} MB)`)
    }
    throw error
  } finally {
    clearTimeout(timer)
    // Ends the thread even in the middle of parsing; nothing is left running.
    await worker.terminate()
  }
}

async function extractXMLText(filePath: string): Promise<string> {
  return xmlToText(await readFile(filePath, "utf-8"))
}

/** Returns the text nodes of an XML document, in document order, without tags or attributes. */
export async function xmlToText(xmlContent: string): Promise<string> {
  const parser = new xml2js.Parser()
  const result = await parser.parseStringPromise(xmlContent)
  return extractTextFromXMLObject(result)
}

function extractTextFromXMLObject(obj: unknown): string {
  if (typeof obj === "string") {
    return obj.trim()
  }

  if (Array.isArray(obj)) {
    return obj
      .map((item) => extractTextFromXMLObject(item))
      .filter((text) => text.length > 0)
      .join(" ")
  }

  if (typeof obj === "object" && obj !== null) {
    return Object.entries(obj)
      .filter(([key]) => key !== "$") // Skip XML attributes
      .map(([, value]) => extractTextFromXMLObject(value))
      .filter((text) => text.length > 0)
      .join(" ")
  }

  return ""
}
