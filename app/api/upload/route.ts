import { type NextRequest, NextResponse } from "next/server"
import { writeFile, mkdir, unlink } from "fs/promises"
import { v4 as uuidv4 } from "uuid"
import { DocumentLimitError, processDocument, type ProcessedChunk } from "@/lib/document-processor"
import { saveDocument, saveEmbeddings, toPublicDocument, type PublicDocument } from "@/lib/database"
import {
  MAX_FILES_PER_UPLOAD,
  contentMatchesType,
  detectFileType,
  getMaxUploadSize,
  getUploadDir,
  readFormData,
  resolveInside,
  sanitizeFileName,
  UploadTooLargeError,
} from "@/lib/upload"

interface ValidatedFile {
  name: string
  type: string
  file: File
}

interface UploadFailure {
  name: string
  error: string
}

function reject(status: number, error: string) {
  return NextResponse.json({ error }, { status })
}

export async function POST(request: NextRequest) {
  const maxFileSize = getMaxUploadSize()

  // Refuse oversized requests before buffering them. Multipart framing adds a
  // little to every file, hence the extra megabyte.
  const maxBodySize = MAX_FILES_PER_UPLOAD * maxFileSize + 1024 * 1024
  const declaredLength = Number(request.headers.get("content-length"))
  if (Number.isFinite(declaredLength) && declaredLength > maxBodySize) {
    return reject(413, "Upload too large")
  }

  // The header may be missing (chunked encoding), so the limit is enforced
  // again while the body is read.
  let formData: FormData
  try {
    formData = await readFormData(request, maxBodySize)
  } catch (error) {
    if (error instanceof UploadTooLargeError) {
      return reject(413, "Upload too large")
    }
    return reject(400, "Expected a multipart/form-data body")
  }

  const files = formData.getAll("files").filter((entry): entry is File => typeof entry !== "string")
  if (!files.length) {
    return reject(400, "No files uploaded")
  }
  if (files.length > MAX_FILES_PER_UPLOAD) {
    return reject(400, `Too many files (at most ${MAX_FILES_PER_UPLOAD} per upload)`)
  }

  // Validate everything before anything is written to disk.
  const validated: ValidatedFile[] = []
  for (const file of files) {
    const name = sanitizeFileName(file.name)
    const type = detectFileType(name)

    if (!type) {
      return reject(415, `Unsupported file type: ${name} (only PDF, XML and TXT are accepted)`)
    }
    if (file.size === 0) {
      return reject(400, `File is empty: ${name}`)
    }
    if (file.size > maxFileSize) {
      return reject(413, `File too large: ${name} (limit ${Math.floor(maxFileSize / (1024 * 1024))} MB)`)
    }

    const head = new Uint8Array(await file.slice(0, 1024).arrayBuffer())
    if (!contentMatchesType(type, head)) {
      return reject(415, `File content does not match its extension: ${name}`)
    }

    validated.push({ name, type, file })
  }

  try {
    const uploadDir = getUploadDir()
    await mkdir(uploadDir, { recursive: true })

    const documents: PublicDocument[] = []
    const failures: UploadFailure[] = []

    for (const { name, type, file } of validated) {
      const fileId = uuidv4()
      // The id prefix makes the stored name unique, so equal names never collide.
      const filePath = resolveInside(uploadDir, `${fileId}-${name}`)

      try {
        // "wx": never overwrite an existing file.
        await writeFile(filePath, Buffer.from(await file.arrayBuffer()), { flag: "wx" })

        const chunks = await processDocument(filePath, type, name)
        if (chunks.length === 0) {
          throw new EmptyDocumentError()
        }

        const document = await saveDocument({
          id: fileId,
          name,
          type,
          size: file.size,
          path: filePath,
          chunks: chunks.length,
          status: "processing",
          progress: 0,
        })
        documents.push(toPublicDocument(document))

        // Embeddings are created in the background; progress is polled by the client.
        void processEmbeddingsInBackground(fileId, chunks)
      } catch (error) {
        // Do not leave a file behind that no document row points to.
        await unlink(filePath).catch(() => {})
        if (!(error instanceof EmptyDocumentError || error instanceof DocumentLimitError)) {
          console.error(`Failed to process ${name}:`, error)
        }
        failures.push({ name, error: describeFailure(error) })
      }
    }

    if (documents.length === 0) {
      return NextResponse.json(
        { error: failures.map((failure) => `${failure.name}: ${failure.error}`).join("; "), failures },
        { status: 422 },
      )
    }

    return NextResponse.json({ success: true, documents, failures })
  } catch (error) {
    console.error("Upload error:", error)
    return reject(500, "Failed to process upload")
  }
}

class EmptyDocumentError extends Error {}

function describeFailure(error: unknown): string {
  if (error instanceof EmptyDocumentError) {
    return "No text could be extracted"
  }
  // A limit the user can do something about: say which one.
  if (error instanceof DocumentLimitError) {
    return error.message
  }
  return "Failed to process file"
}

async function processEmbeddingsInBackground(documentId: string, chunks: ProcessedChunk[]) {
  try {
    await saveEmbeddings(documentId, chunks)
  } catch (error) {
    console.error(`Failed to process embeddings for document ${documentId}:`, error)
  }
}
