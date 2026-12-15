import { describe, it, expect, vi } from "vitest"
import {
  clampPosition,
  lastPosition,
  movePosition,
  rowsFrom,
} from "./log-window.js"
import { lineRows } from "./log-format.js"

const model = (...rows: string[][]) => ({
  count: rows.length,
  rowsAt: vi.fn((line: number) => rows[line]),
})

describe("log window", () => {
  const log = () => model(["a1", "a2"], ["b1"], ["c1", "c2", "c3"], ["d1"])

  it("moves by row through wrapped lines, both ways", () => {
    const down = movePosition(log(), 2, { line: 0, row: 1 }, 2)
    expect(down).toEqual({ line: 2, row: 0 })
    expect(movePosition(log(), 2, down, -3)).toEqual({ line: 0, row: 0 })
    expect(movePosition(log(), 2, down, -9)).toEqual({ line: 0, row: 0 })
  })

  it("stops with the last rows filling the window", () => {
    expect(lastPosition(log(), 2)).toEqual({ line: 2, row: 2 })
    expect(movePosition(log(), 2, { line: 0, row: 0 }, 99)).toEqual({
      line: 2,
      row: 2,
    })
    expect(rowsFrom(log(), 2, { line: 2, row: 2 })).toEqual(["c3", "d1"])
  })

  it("stays at the top when the log is shorter than the window", () => {
    expect(clampPosition(log(), 50, { line: 3, row: 0 })).toEqual({
      line: 0,
      row: 0,
    })
    expect(lastPosition(model(), 5)).toEqual({ line: 0, row: 0 })
    expect(rowsFrom(model(), 5, { line: 0, row: 0 })).toEqual([])
  })

  it("reads only the lines near the window", () => {
    const big = { count: 1_000_000, rowsAt: vi.fn((n: number) => [`${n}`]) }
    const at = movePosition(big, 30, { line: 500_000, row: 0 }, 30)
    expect(rowsFrom(big, 30, at)).toHaveLength(30)
    expect(big.rowsAt.mock.calls.length).toBeLessThan(400)
  })
})

describe("lineRows", () => {
  const opts = {
    width: 80,
    wrap: true,
    showLineNumbers: true,
    bookmarked: false,
  }

  const plain = (row: string) => row.replace(/\x1b\[[0-9;]*m/g, "")

  it.each([
    ["words", "the quick brown fox jumps over the lazy dog ".repeat(12).trim()],
    ["no spaces", "0123456789abcdefghij".repeat(20)],
  ])("keeps every character of a wrapped line: %s", (_name, raw) => {
    const rows = lineRows({ number: 1, raw, level: null }, opts).map(plain)
    expect(rows.length).toBeGreaterThan(2)
    for (const row of rows) expect(row.length).toBeLessThanOrEqual(opts.width)
    expect(rows[0].slice(0, 7)).toBe("   1   ")
    for (const row of rows.slice(1)) expect(row.slice(0, 7).trim()).toBe("")
    expect(rows.map((row) => row.slice(7)).join("")).toBe(raw)
  })

  it("makes room for line numbers past 9999", () => {
    const raw = "x".repeat(200)
    const rows = lineRows({ number: 12345, raw, level: null }, opts).map(plain)
    expect(rows[0]).toBe(`12345   ${"x".repeat(72)}`)
    expect(rows[1]).toBe(`        ${"x".repeat(72)}`)
  })

  it("uses the full width without line numbers", () => {
    const raw = "x".repeat(160)
    const bare = { ...opts, showLineNumbers: false }
    const rows = lineRows({ number: 1, raw, level: null }, bare).map(plain)
    expect(rows).toEqual(["x".repeat(80), "x".repeat(80)])
  })

  // Highlighting this line takes ~16s; the test would time out.
  it("cuts a very long line into rows without highlighting it", () => {
    const raw = "/a".repeat(100_000)
    const rows = lineRows({ number: 1, raw, level: null }, opts)
    const text = rows.map((row) => row.replace(/\x1b\[[0-9;]*m/g, "").slice(7))
    expect(text.join("")).toBe(raw)
    expect(text[0]).toHaveLength(73)
  })

  it("keeps a very long line to one row when wrap is off", () => {
    const line = { number: 1, raw: "x".repeat(100_000), level: null }
    expect(lineRows(line, { ...opts, wrap: false })).toHaveLength(1)
  })
})
