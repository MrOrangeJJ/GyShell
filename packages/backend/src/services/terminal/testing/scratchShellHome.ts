import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * A home folder for the real shells of a test. An interactive shell reads the startup files of its user and, when it
 * ends, writes to that user's command history: a test must never start one in the home of whoever runs it.
 */
export const useScratchShellHome = (
  name: string
): { folder: string; restore: () => void } => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), `gyshell-${name}-`))
  const scratch = {
    HOME: folder,
    ZDOTDIR: folder,
    HISTFILE: path.join(folder, '.test_history'),
  }
  const previous = Object.keys(scratch).map((key) => [key, process.env[key]] as const)
  Object.assign(process.env, scratch)
  return {
    folder,
    restore: () => {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      fs.rmSync(folder, { recursive: true, force: true })
    },
  }
}
