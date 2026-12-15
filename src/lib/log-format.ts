import chalk from "chalk"
import wrapAnsi from "wrap-ansi"
import { formatLogsChunk, stripIcons } from "./log-syntax.js"

// Framework-agnostic log processing shared by the Ink UI.
// Kept free of React/Ink so it can be unit-tested in isolation.

export interface LogLine {
  number: number // 1-based line number
  raw: string // cleaned raw text (no ANSI, no control chars)
  level: string | null // ERROR | WARN | INFO | ... when detectable
}

const LEVEL_RE = /\b(ERROR|FATAL|WARN|WARNING|INFO|DEBUG|TRACE)\b/i

// Strip control sequences and problematic Unicode so lines render cleanly in a
// terminal cell grid. Runs before syntax highlighting (which re-adds colour/emoji).
export const cleanLogContent = (content: string): string => {
  if (!content) return ""
  return content
    .replace(/\u00A0/g, " ") // non-breaking space
    .replace(/[\u200B\u200C\u200D]/g, "") // zero-width space / non-joiner / joiner
    .replace(/[\u2028\u2029]/g, "\n") // line / paragraph separators
    .replace(/\uFEFF/g, "") // byte order mark
    .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "") // ANSI/CSI sequences (colour + cursor), ESC-prefixed
    .replace(/\[[0-9;]+m/g, "") // escape-less SGR colour codes (Jenkins consoleText artefact)
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g, "") // control chars (keep \n, \t)
    .replace(/[\uFFFD\uFFFE\uFFFF]/g, "") // replacement / non-characters
    .split("\n")
    .map((line) =>
      line
        .trimEnd()
        // Keep printable ASCII, common Latin/extended ranges, and tabs.
        .replace(
          /[^\x20-\x7E\u00A1-\u00FF\u0100-\u017F\u0180-\u024F\u1E00-\u1EFF\t]/g,
          "",
        ),
    )
    .join("\n")
}

export const extractLogLevel = (line: string): string | null => {
  const m = line.match(LEVEL_RE)
  return m ? m[1].toUpperCase() : null
}

// Split cleaned console text into indexed, level-tagged lines.
export const processLog = (content: string): LogLine[] => {
  const cleaned = cleanLogContent(content)
  if (!cleaned) return []
  return cleaned.split("\n").map((raw, i) => ({
    number: i + 1,
    raw,
    level: extractLogLevel(raw),
  }))
}

// Highlight every case-insensitive occurrence of `query` in a raw line.
// Used during log search — deliberately bypasses syntax highlighting so matches
// stand out unambiguously.
export const highlightMatches = (raw: string, query: string): string => {
  if (!query) return raw
  const q = query.toLowerCase()
  const lower = raw.toLowerCase()
  let out = ""
  let i = 0
  for (;;) {
    const idx = lower.indexOf(q, i)
    if (idx === -1) {
      out += raw.slice(i)
      break
    }
    out +=
      raw.slice(i, idx) + chalk.bgYellow.black(raw.slice(idx, idx + q.length))
    i = idx + q.length
  }
  return out
}

export interface RenderLineOpts {
  showLineNumbers: boolean
  bookmarked: boolean
  searchQuery?: string | null
}

// Incremental processing for live-follow: process only the newly-arrived chunk
// instead of re-cleaning the whole accumulated buffer every tick (which is
// O(n²) over a long build). Carries a `pending` partial line across chunks
// (progressiveText can split mid-line) and a running line counter.
export interface LogAppendState {
  pending: string
  nextNumber: number
}

export const emptyLogAppendState = (): LogAppendState => ({
  pending: "",
  nextNumber: 1,
})

export const appendToLog = (
  chunk: string,
  state: LogAppendState,
): { lines: LogLine[]; state: LogAppendState } => {
  const combined = state.pending + chunk
  const lastNl = combined.lastIndexOf("\n")
  // No complete line yet — hold everything as pending (kept RAW so a trailing
  // space isn't trimmed away before the next chunk continues the line).
  if (lastNl === -1)
    return {
      lines: [],
      state: { pending: combined, nextNumber: state.nextNumber },
    }
  const completePart = combined.slice(0, lastNl) // everything before the last newline
  const pending = combined.slice(lastNl + 1) // raw remainder, still incomplete
  let n = state.nextNumber
  const lines = cleanLogContent(completePart)
    .split("\n")
    .map((raw) => ({ number: n++, raw, level: extractLogLevel(raw) }))
  return { lines, state: { pending, nextNumber: n } }
}

// Several highlighting patterns backtrack over runs of digits or slashes, so
// their cost grows with the square of the line: 20k characters takes ~0.2s and
// 200k ~17s. Past this length a line is cut into plain rows instead.
export const MAX_HIGHLIGHT_LENGTH = 4000

export interface LineRowsOpts extends RenderLineOpts {
  width: number
  wrap: boolean
}

// The terminal rows one log line takes in a pane `width` cells wide. The text is
// wrapped to what the gutter leaves, so every row fits: the pane cuts off what
// does not. wrap-ansi carries colours across the break.
export const lineRows = (line: LogLine, opts: LineRowsOpts): string[] => {
  const number = String(line.number).padStart(4, " ")
  const gutter = opts.showLineNumbers ? number.length + 3 : 0
  const width = Math.max(1, opts.width - gutter)
  const rows =
    line.raw.length > MAX_HIGHLIGHT_LENGTH
      ? cutRows(line.raw, width, opts)
      : highlightRows(line.raw, width, opts)
  if (!opts.showLineNumbers) return rows.map((row) => row || " ")
  const marker = opts.bookmarked ? chalk.yellow("◆ ") : "  " // single-width
  const first = `${chalk.gray(number)}${marker} `
  const blank = " ".repeat(gutter)
  return rows.map((row, i) => (i === 0 ? first : blank) + row)
}

const highlightRows = (
  raw: string,
  width: number,
  { wrap, searchQuery }: LineRowsOpts,
): string[] => {
  // stripIcons keeps every char single-width so the pane border stays aligned.
  const text = stripIcons(
    searchQuery ? highlightMatches(raw, searchQuery) : formatLogsChunk(raw),
  )
  return wrap
    ? wrapAnsi(text, width, { hard: true, trim: false }).split("\n")
    : [text]
}

const cutRows = (
  raw: string,
  width: number,
  { wrap, searchQuery }: LineRowsOpts,
): string[] => {
  const text = raw.replace(/\t/g, " ").slice(0, wrap ? raw.length : width)
  const rows: string[] = []
  for (let at = 0; at < text.length; at += width)
    rows.push(highlightMatches(text.slice(at, at + width), searchQuery ?? ""))
  return rows
}

// Line indices (0-based) whose raw text contains the query — for n/N navigation.
export const findMatchingLines = (
  lines: LogLine[],
  query: string,
): number[] => {
  if (!query) return []
  const q = query.toLowerCase()
  const res: number[] = []
  lines.forEach((l, i) => {
    if (l.raw.toLowerCase().includes(q)) res.push(i)
  })
  return res
}

// First line index at or after `from` matching a log level (e/W/i jumps), wrapping.
export const firstLineOfLevel = (
  lines: LogLine[],
  level: string,
  from = 0,
): number => {
  const wanted =
    level === "ERROR"
      ? ["ERROR", "FATAL"]
      : level === "WARN"
        ? ["WARN", "WARNING"]
        : [level]
  for (let i = from; i < lines.length; i++) {
    if (lines[i].level && wanted.includes(lines[i].level!)) return i
  }
  for (let i = 0; i < from; i++) {
    if (lines[i].level && wanted.includes(lines[i].level!)) return i
  }
  return -1
}
