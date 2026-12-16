// `w` opens the system browser. PATH holds nothing but fake openers here, so no
// test can reach the real one; they write the URL to $OPENED_URLS instead.
import { execSync } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const dir = mkdtempSync(join(tmpdir(), "jenkins-ink-openers-"))
process.env.PATH = dir
process.env.OPENED_URLS = join(dir, "opened")
writeFileSync(process.env.OPENED_URLS, "")

for (const opener of ["open", "xdg-open"]) {
  writeFileSync(
    join(dir, opener),
    '#!/bin/sh\nprintf "%s\\n" "$@" >> "$OPENED_URLS"\n',
    { mode: 0o755 },
  )
  if (execSync(`command -v ${opener}`).toString().trim() !== join(dir, opener))
    throw new Error(`Tests can reach the real \`${opener}\``)
}
