import { readFile } from "fs/promises"
import { PDFExtract } from "pdf.js-extract"
import * as xml2js from "xml2js"
import { splitIntoChunks } from "./chunking"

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
    console.error("Document processing error:", error)
    throw error
  }
}

async function extractPDFText(filePath: string): Promise<string> {
  const pdfExtract = new PDFExtract()
  return new Promise((resolve, reject) => {
    pdfExtract.extract(filePath, {}, (err, data) => {
      if (err) {
        reject(err)
        return
      }

      const text = data?.pages?.map((page) => page.content?.map((item) => item.str).join(" ")).join("\n") || ""

      resolve(text)
    })
  })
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
