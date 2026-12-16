import { execFile } from "node:child_process"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

// Job and file names come from the server: they never reach a shell, and never
// choose a folder.

export const openerCommand = (
  platform: NodeJS.Platform,
  url: string,
): [string, string[]] => {
  if (platform === "darwin") return ["open", [url]]
  // `start` is built into cmd.exe, which would parse the URL.
  if (platform === "win32")
    return ["rundll32", ["url.dll,FileProtocolHandler", url]]
  return ["xdg-open", [url]]
}

export const openInBrowser = (
  url: string,
  onError: (error: Error) => void,
): void => {
  const [command, args] = openerCommand(process.platform, url)
  execFile(command, args, (error) => {
    if (error) onError(error)
  })
}

// Saves into `dir`, and never over a file that is already there.
export const saveArtifact = (
  dir: string,
  name: string,
  data: Uint8Array,
): void => {
  if (!name || name === "." || name === ".." || /[\\/:\0]/.test(name))
    throw new Error(`unsafe file name ${JSON.stringify(name)}`)
  try {
    writeFileSync(join(dir, name), data, { flag: "wx" })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error(`${name} already exists here`)
    throw e
  }
}
