import fs from 'node:fs'
import path from 'node:path'
import { NODE_PTY_PACKAGES } from './ensure-node-pty-electron-runtime.mjs'

const ARCH_BY_BUILDER_VALUE = {
  1: 'x64',
  3: 'arm64',
}

const REQUIRED_NODE_PTY_FILES = [
  'lib/index.js',
  'lib/windowsTerminal.js',
  'lib/windowsPtyAgent.js',
  'lib/windowsConoutConnection.js',
  'lib/worker/conoutSocketWorker.js',
  'lib/shared/conout.js',
]

/** The older version is for Windows builds before 18309, with winpty and a ConPTY of its own (localPty.ts). */
const NATIVE_FILES_BY_PACKAGE = {
  'node-pty': ['conpty.node'],
  'node-pty-legacy': ['pty.node', 'winpty.dll', 'winpty-agent.exe', 'conpty.node', 'conpty/conpty.dll', 'conpty/OpenConsole.exe'],
}

const ensureFileExists = (filePath) => {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing unpacked Windows node-pty runtime file: ${filePath}`)
  }
}

export default async function validateWindowsNodePtyRuntime(context) {
  if (context?.electronPlatformName !== 'win32') {
    return
  }

  const arch = ARCH_BY_BUILDER_VALUE[context.arch]
  if (!arch) {
    throw new Error(`Unsupported Windows pack architecture: ${context.arch}`)
  }

  const nodeModulesRoot = path.join(
    context.appOutDir,
    'resources',
    'app.asar.unpacked',
    'node_modules'
  )
  for (const [packageName, nativeFiles] of Object.entries(NATIVE_FILES_BY_PACKAGE)) {
    const packageRoot = path.join(nodeModulesRoot, packageName)
    REQUIRED_NODE_PTY_FILES.forEach((relativePath) => {
      ensureFileExists(path.join(packageRoot, relativePath))
    })
    nativeFiles.forEach((relativePath) => {
      ensureFileExists(path.join(packageRoot, 'prebuilds', `win32-${arch}`, relativePath))
    })

    for (const { file, purpose, patched } of NODE_PTY_PACKAGES[packageName].patches) {
      const patchedPath = path.join(packageRoot, file)
      if (!fs.readFileSync(patchedPath, 'utf8').includes(patched)) {
        throw new Error(`${packageName} was not patched for ${purpose}: ${patchedPath}`)
      }
    }
  }
}
