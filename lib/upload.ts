import { basename, extname, join, resolve, sep } from "path"
import { UI_CONFIG } from "./constants"

export const MAX_FILES_PER_UPLOAD = 20
const MAX_FILE_NAME_LENGTH = 120
// File systems limit a name to 255 bytes, not characters, and the stored name
// also carries a 37-byte id prefix.
const MAX_FILE_NAME_BYTES = 200

const TYPES_BY_EXTENSION: Record<string, string> = {
  ".pdf": "application/pdf",
  ".xml": "application/xml",
  ".txt": "text/plain",
}

/** Largest accepted file in bytes: MAX_UPLOAD_MB from the environment, 10 MB by default. */
export function getMaxUploadSize(): number {
  const megabytes = Number(process.env.MAX_UPLOAD_MB)
  return Number.isFinite(megabytes) && megabytes > 0 ? Math.floor(megabytes * 1024 * 1024) : UI_CONFIG.MAX_FILE_SIZE
}

export function getUploadDir(): string {
  return resolve(/*turbopackIgnore: true*/ process.env.RAG_UPLOAD_DIR || join(process.cwd(), "uploads"))
}

/**
 * Reduces a client-supplied file name to a harmless base name: no directory
 * parts ("../../etc/passwd", "C:\\x"), no control or shell-hostile characters,
 * no leading dots, bounded length. Letters with diacritics are kept.
 */
export function sanitizeFileName(name: string): string {
  const base = name.normalize("NFC").split(/[\\/]/).pop() ?? ""
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[<>:"|?*`$;&'%]/g, "_")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[. ]+/, "")
    .replace(/[. ]+$/, "")

  if (cleaned.length === 0) {
    return "document"
  }
  const fits = (value: string) =>
    value.length <= MAX_FILE_NAME_LENGTH && Buffer.byteLength(value) <= MAX_FILE_NAME_BYTES
  if (fits(cleaned)) {
    return cleaned
  }

  const extension = extname(cleaned).slice(0, 10)
  const stem = Array.from(cleaned.slice(0, cleaned.length - extension.length)).slice(0, MAX_FILE_NAME_LENGTH)
  while (stem.length > 1 && !fits(stem.join("") + extension)) {
    stem.pop()
  }
  return stem.join("").trimEnd() + extension
}

/**
 * Canonical MIME type for a supported upload, decided by the file extension
 * (browsers report XML and text inconsistently, or not at all), or null when
 * the file is not a supported document.
 */
export function detectFileType(fileName: string): string | null {
  return TYPES_BY_EXTENSION[extname(fileName).toLowerCase()] ?? null
}

/** Cheap content check so a renamed binary is rejected before it is parsed. */
export function contentMatchesType(type: string, head: Uint8Array): boolean {
  const bytes = Buffer.from(head.buffer, head.byteOffset, Math.min(head.byteLength, 1024))
  if (type === "application/pdf") {
    return bytes.includes("%PDF-")
  }
  // XML and plain text are read as UTF-8: binary data shows up as NUL bytes.
  return !bytes.includes(0)
}

export class UploadTooLargeError extends Error {}

/**
 * Parses a multipart body, giving up with UploadTooLargeError once more than
 * `maxBytes` have arrived. The Content-Length header cannot be relied on for
 * this: it is absent when the client streams the body (chunked encoding).
 */
export async function readFormData(request: Request, maxBytes: number): Promise<FormData> {
  if (!request.body) {
    return request.formData()
  }

  let received = 0
  let tooLarge = false
  const limited = request.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        received += chunk.byteLength
        if (received > maxBytes) {
          tooLarge = true
          controller.error(new UploadTooLargeError())
        } else {
          controller.enqueue(chunk)
        }
      },
    }),
  )

  try {
    const contentType = request.headers.get("content-type") ?? ""
    return await new Response(limited, { headers: { "content-type": contentType } }).formData()
  } catch (error) {
    throw tooLarge ? new UploadTooLargeError() : error
  }
}

/** Joins `fileName` to `directory`, refusing anything that would land outside it. */
export function resolveInside(directory: string, fileName: string): string {
  const root = resolve(directory)
  const target = resolve(root, fileName)
  if (!target.startsWith(root + sep)) {
    throw new Error(`Refusing path outside ${root}`)
  }
  return target
}

/**
 * Location of a stored upload inside the current upload directory. Only the
 * base name of the recorded path is trusted, so a database row can never make
 * the application touch a file elsewhere on disk.
 */
export function storedUploadPath(recordedPath: string): string {
  return resolveInside(getUploadDir(), basename(recordedPath.replace(/\\/g, "/")))
}
