import { mkdtempSync, readFileSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { openInBrowser, openerCommand, saveArtifact } from "./host.js"

const url = 'https://jenkins.example.test/job/$(touch x)"; touch y/7/'

describe("openInBrowser", () => {
  it.each(["darwin", "linux", "win32"] as const)(
    "gives the whole URL as one argument on %s",
    (platform) => {
      const [command, args] = openerCommand(platform, url)
      expect(command).not.toContain(" ")
      expect(args.at(-1)).toBe(url)
    },
  )

  it("reaches the tests' fake opener, with the URL untouched", async () => {
    openInBrowser(url, () => {})
    await vi.waitFor(
      () =>
        expect(readFileSync(process.env.OPENED_URLS!, "utf8")).toBe(`${url}\n`),
      4000,
    )
  })
})

describe("saveArtifact", () => {
  const data = Buffer.from("new")

  it("saves into the folder, and keeps a file already there", () => {
    const dir = mkdtempSync(join(tmpdir(), "jenkins-ink-artifact-"))
    saveArtifact(dir, "report.txt", Buffer.from("first"))
    expect(() => saveArtifact(dir, "report.txt", data)).toThrow(
      "already exists",
    )
    expect(readFileSync(join(dir, "report.txt"), "utf8")).toBe("first")
  })

  it.each(["", ".", "..", "../x", "/tmp/x", "a/b", "..\\x", "C:x", "x\0"])(
    "refuses %j",
    (name) => {
      const dir = mkdtempSync(join(tmpdir(), "jenkins-ink-artifact-"))
      expect(() => saveArtifact(dir, name, data)).toThrow("unsafe file name")
      expect(readdirSync(dir)).toEqual([])
    },
  )
})
