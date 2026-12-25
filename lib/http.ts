/** Parses a JSON request body, returning undefined when it is missing or malformed. */
export async function readJsonBody(request: Request): Promise<unknown> {
  try {
    return await request.json()
  } catch {
    return undefined
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export const MAX_TITLE_LENGTH = 200

/** A trimmed, non-empty session title of reasonable length, or null. */
export function parseTitle(value: unknown): string | null {
  if (typeof value !== "string") {
    return null
  }
  const title = value.trim()
  return title.length > 0 && title.length <= MAX_TITLE_LENGTH ? title : null
}
