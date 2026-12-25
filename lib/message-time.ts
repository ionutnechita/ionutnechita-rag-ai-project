/**
 * Time of day of a message ("14:05") from its stored ISO 8601 timestamp, in
 * the viewer's time zone unless one is given. Empty when the timestamp is
 * missing or unreadable.
 */
export function formatMessageTime(createdAt: string | undefined, timeZone?: string): string {
  if (!createdAt) {
    return ""
  }
  const date = new Date(createdAt)
  if (Number.isNaN(date.getTime())) {
    return ""
  }
  return date.toLocaleTimeString("ro-RO", { hour: "2-digit", minute: "2-digit", timeZone })
}
