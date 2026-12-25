export const CHUNK_SIZE = 1000
export const CHUNK_OVERLAP = 200

/**
 * Normalises extracted text before chunking: composes diacritics (PDF text is
 * often decomposed, e.g. "a" + combining breve instead of "ă"), drops NUL
 * bytes that SQLite text columns cannot round-trip and collapses the runs of
 * blanks produced by PDF/XML extraction.
 */
export function normalizeText(text: string): string {
  return text
    .normalize("NFC")
    .replace(/\u0000/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t\f\v\u00a0]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

/**
 * Splits text into chunks of at most `chunkSize` characters, breaking on
 * sentence boundaries where possible. Consecutive chunks share up to `overlap`
 * characters of trailing context so that a sentence cut between two chunks can
 * still be retrieved.
 */
export function splitIntoChunks(text: string, chunkSize = CHUNK_SIZE, overlap = CHUNK_OVERLAP): string[] {
  if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
    throw new RangeError("chunkSize must be a positive integer")
  }
  if (!Number.isInteger(overlap) || overlap < 0 || overlap >= chunkSize) {
    throw new RangeError("overlap must be a non-negative integer smaller than chunkSize")
  }

  const normalized = normalizeText(text)
  if (normalized.length === 0) {
    return []
  }

  // Sentence end = punctuation followed by whitespace, so "3.14" and
  // "raport.pdf" stay intact and the punctuation itself is preserved.
  const pieces = normalized
    .split(/(?<=[.!?…])\s+/u)
    .flatMap((sentence) => splitLongPiece(sentence.trim(), chunkSize))
    .filter((piece) => piece.length > 0)

  const chunks: string[] = []
  let current = ""

  for (const piece of pieces) {
    if (current.length === 0) {
      current = piece
    } else if (current.length + 1 + piece.length <= chunkSize) {
      current += " " + piece
    } else {
      chunks.push(current)
      // Shrink the overlap when the next piece would not fit next to it.
      const room = Math.min(overlap, chunkSize - piece.length - 1)
      const tail = room > 0 ? trailingWords(current, room) : ""
      current = tail.length > 0 ? tail + " " + piece : piece
    }
  }

  if (current.length > 0) {
    chunks.push(current)
  }

  return chunks
}

/** Breaks a piece longer than `maxLength` on whitespace, or mid-word as a last resort. */
function splitLongPiece(piece: string, maxLength: number): string[] {
  if (piece.length <= maxLength) {
    return [piece]
  }

  const parts: string[] = []
  let current = ""

  for (const word of piece.split(/\s+/)) {
    let rest = word
    while (rest.length > maxLength) {
      if (current.length > 0) {
        parts.push(current)
        current = ""
      }
      let cut = maxLength
      // Do not cut a surrogate pair in half, unless the limit leaves no
      // choice: an empty part would never shorten the rest.
      const code = rest.charCodeAt(cut - 1)
      if (cut > 1 && code >= 0xd800 && code <= 0xdbff) {
        cut -= 1
      }
      parts.push(rest.slice(0, cut))
      rest = rest.slice(cut)
    }

    if (current.length === 0) {
      current = rest
    } else if (current.length + 1 + rest.length <= maxLength) {
      current += " " + rest
    } else {
      parts.push(current)
      current = rest
    }
  }

  if (current.length > 0) {
    parts.push(current)
  }

  return parts
}

/** Returns the last whole words of `text` that fit in `maxLength` characters. */
function trailingWords(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text
  }

  const tail = text.slice(-maxLength)
  if (/\s/.test(text[text.length - maxLength - 1])) {
    return tail.trimStart()
  }

  const firstBlank = tail.search(/\s/)
  return firstBlank === -1 ? "" : tail.slice(firstBlank).trimStart()
}
