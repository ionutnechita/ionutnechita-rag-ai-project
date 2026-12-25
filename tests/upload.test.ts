import { sep } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  contentMatchesType,
  detectFileType,
  getMaxUploadSize,
  resolveInside,
  sanitizeFileName,
  storedUploadPath,
} from "@/lib/upload"

describe("sanitizeFileName", () => {
  it("keeps ordinary names, including Romanian diacritics", () => {
    expect(sanitizeFileName("Raport anual (2024) - șțăîâ.pdf")).toBe("Raport anual (2024) - șțăîâ.pdf")
  })

  it("drops directory components", () => {
    expect(sanitizeFileName("../../etc/passwd")).toBe("passwd")
    expect(sanitizeFileName("..\\..\\windows\\system32\\config.txt")).toBe("config.txt")
    expect(sanitizeFileName("/abs/olute/file.xml")).toBe("file.xml")
    expect(sanitizeFileName("a/..")).toBe("document")
  })

  it("removes control characters, leading dots and hostile characters", () => {
    expect(sanitizeFileName(".env")).toBe("env")
    expect(sanitizeFileName("..")).toBe("document")
    expect(sanitizeFileName("a\u0000b\nc.txt")).toBe("abc.txt")
    expect(sanitizeFileName('x<y>:"|?*.pdf')).toBe("x_y______.pdf")
    expect(sanitizeFileName("factura\u202Efdp.txt")).toBe("facturafdp.txt")
    expect(sanitizeFileName("   ")).toBe("document")
  })

  it("never returns a path separator", () => {
    for (const name of ["a/b", "a\\b", "..././x", "....//....//x.pdf", "%2e%2e%2fpasswd"]) {
      expect(sanitizeFileName(name)).not.toMatch(/[\\/]/)
    }
  })

  it("limits the length but keeps the extension", () => {
    const name = sanitizeFileName("ă".repeat(500) + ".pdf")
    expect(name.length).toBeLessThanOrEqual(120)
    expect(name.endsWith(".pdf")).toBe(true)
  })

  it("keeps the stored name within the 255-byte limit of file systems", () => {
    // 37 bytes are taken by the "<uuid>-" prefix of the stored file.
    for (const stem of ["ș".repeat(115), "я".repeat(120), "文".repeat(100), "😀".repeat(60)]) {
      const name = sanitizeFileName(stem + ".txt")
      expect(Buffer.byteLength(name) + 37).toBeLessThanOrEqual(255)
      expect(name.endsWith(".txt")).toBe(true)
      expect(name.isWellFormed()).toBe(true)
      expect(Array.from(name).length).toBeGreaterThan(40)
    }
  })
})

describe("detectFileType", () => {
  it("maps supported extensions case-insensitively", () => {
    expect(detectFileType("a.PDF")).toBe("application/pdf")
    expect(detectFileType("a.xml")).toBe("application/xml")
    expect(detectFileType("note.Txt")).toBe("text/plain")
  })

  it("rejects everything else", () => {
    for (const name of ["a.exe", "a.pdf.html", "a", "a.svg", "pdf", "a.docx"]) {
      expect(detectFileType(name)).toBeNull()
    }
  })
})

describe("contentMatchesType", () => {
  it("requires the PDF signature near the start", () => {
    expect(contentMatchesType("application/pdf", Buffer.from("%PDF-1.7\n..."))).toBe(true)
    expect(contentMatchesType("application/pdf", Buffer.from("MZ\u0090\u0000"))).toBe(false)
    expect(contentMatchesType("application/pdf", Buffer.from("<html>"))).toBe(false)
  })

  it("rejects binary data posing as text or XML", () => {
    expect(contentMatchesType("text/plain", Buffer.from("șir de caractere"))).toBe(true)
    expect(contentMatchesType("application/xml", Buffer.from("<a/>"))).toBe(true)
    expect(contentMatchesType("text/plain", Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]))).toBe(false)
  })
})

describe("resolveInside", () => {
  it("returns paths inside the directory", () => {
    expect(resolveInside("/srv/uploads", "a.pdf")).toBe(["", "srv", "uploads", "a.pdf"].join(sep))
  })

  it("refuses to leave the directory", () => {
    for (const name of ["../a.pdf", "x/../../a.pdf", "/etc/passwd", "", "."]) {
      expect(() => resolveInside("/srv/uploads", name)).toThrow(/outside/)
    }
    // The classic prefix trick: "<uuid>-.." followed by "..".
    expect(() => resolveInside("/srv/uploads", "123-../../a.pdf")).not.toThrow()
    expect(() => resolveInside("/srv/uploads", "123-../../../a.pdf")).toThrow(/outside/)
  })
})

describe("storedUploadPath and limits", () => {
  afterEach(() => {
    delete process.env.RAG_UPLOAD_DIR
    delete process.env.MAX_UPLOAD_MB
  })

  it("only trusts the base name of a recorded path", () => {
    process.env.RAG_UPLOAD_DIR = "/srv/uploads"
    expect(storedUploadPath("/home/other/machine/uploads/id-a.pdf")).toBe(["", "srv", "uploads", "id-a.pdf"].join(sep))
    expect(storedUploadPath("C:\\data\\uploads\\id-a.pdf")).toBe(["", "srv", "uploads", "id-a.pdf"].join(sep))
    expect(() => storedUploadPath("/etc/..")).toThrow(/outside/)
  })

  it("defaults to 10 MB and honours MAX_UPLOAD_MB", () => {
    expect(getMaxUploadSize()).toBe(10 * 1024 * 1024)
    process.env.MAX_UPLOAD_MB = "2.5"
    expect(getMaxUploadSize()).toBe(2.5 * 1024 * 1024)
    process.env.MAX_UPLOAD_MB = "nonsense"
    expect(getMaxUploadSize()).toBe(10 * 1024 * 1024)
  })
})
