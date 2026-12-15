// Scrolling over a log whose lines wrap to a variable number of rows, without
// ever measuring the whole log. A position names a line and a row inside it;
// every operation only asks for the rows of the lines it walks over, so moving
// or drawing costs the same on a hundred lines as on a hundred thousand.

export interface LogPosition {
  line: number // index in display order
  row: number // wrapped row within that line
}

export interface LogRows {
  count: number
  rowsAt: (line: number) => string[]
}

// The furthest the window can scroll: the last `height` rows fill it.
export const lastPosition = (log: LogRows, height: number): LogPosition => {
  let missing = height
  for (let line = log.count - 1; line >= 0; line--) {
    const rows = log.rowsAt(line).length
    if (rows >= missing) return { line, row: rows - missing }
    missing -= rows
  }
  return { line: 0, row: 0 }
}

export const clampPosition = (
  log: LogRows,
  height: number,
  { line, row }: LogPosition,
): LogPosition => {
  if (line < 0) return { line: 0, row: 0 }
  const last = lastPosition(log, height)
  if (line > last.line || (line === last.line && row >= last.row)) return last
  return { line, row: Math.min(Math.max(0, row), log.rowsAt(line).length - 1) }
}

export const movePosition = (
  log: LogRows,
  height: number,
  from: LogPosition,
  delta: number,
): LogPosition => {
  let { line, row } = clampPosition(log, height, from)
  row += delta
  while (row < 0 && line > 0) {
    line--
    row += log.rowsAt(line).length
  }
  while (line < log.count - 1 && row >= log.rowsAt(line).length) {
    row -= log.rowsAt(line).length
    line++
  }
  return clampPosition(log, height, { line, row })
}

export const rowsFrom = (
  log: LogRows,
  height: number,
  from: LogPosition,
): string[] => {
  const out: string[] = []
  for (let line = from.line; line < log.count && out.length < height; line++) {
    const start = line === from.line ? from.row : 0
    out.push(...log.rowsAt(line).slice(start, start + height - out.length))
  }
  return out
}
