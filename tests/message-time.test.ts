import { describe, expect, it } from "vitest"
import { formatMessageTime } from "@/lib/message-time"

describe("formatMessageTime", () => {
  it("shows the time the message was stored, not the current time", () => {
    expect(formatMessageTime("2026-01-02T03:04:05Z", "UTC")).toBe("03:04")
    expect(formatMessageTime("2026-01-02T03:04:05Z", "Europe/Bucharest")).toBe("05:04")
    expect(formatMessageTime("2026-07-02T21:30:00Z", "Europe/Bucharest")).toBe("00:30")
  })

  it("uses the local time zone by default", () => {
    const stored = "2026-01-02T03:04:05Z"
    const local = new Date(stored).toLocaleTimeString("ro-RO", { hour: "2-digit", minute: "2-digit" })
    expect(formatMessageTime(stored)).toBe(local)
  })

  it("shows nothing for a missing or unreadable timestamp", () => {
    expect(formatMessageTime(undefined)).toBe("")
    expect(formatMessageTime("")).toBe("")
    expect(formatMessageTime("not a date")).toBe("")
  })
})
