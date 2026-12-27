import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const LOG_PREFIX = '[ensure-node-pty-electron-runtime]'
const scriptPath = fileURLToPath(import.meta.url)
const defaultNodeModulesRoot = path.resolve(path.dirname(scriptPath), '..', '..', '..', 'node_modules')

/** The worker that drains a Windows console is a file of its own, which cannot be started from inside app.asar. */
const WORKER_PATH_PATCH = {
  file: 'lib/windowsConoutConnection.js',
  purpose: 'app.asar packaging',
  original: "var scriptPath = __dirname.replace('node_modules.asar', 'node_modules.asar.unpacked');",
  patched: [
    'var scriptPath = __dirname',
    "            .replace('node_modules.asar', 'node_modules.asar.unpacked')",
    "            .replace('app.asar', 'app.asar.unpacked');",
  ].join('\n'),
}

/**
 * Closing a terminal asks a script which processes are left in its console, and starts it with the program itself as
 * Node. The packaged app cannot be used as Node (after-pack.mjs): it would start as a second GyShell. Closing the console
 * ends its other processes as well. A shell that has ended is left out: its pid may be another process by now.
 */
const CONSOLE_PROCESS_LIST_PATCH = {
  file: 'lib/windowsPtyAgent.js',
  purpose: 'closing a terminal without a helper process',
  original: `        return new Promise(function (resolve) {
            var agent = (0, child_process_1.fork)(`,
  patched: `        return Promise.resolve(this._exitCode === undefined ? [this._innerPid] : []);
        return new Promise(function (resolve) {
            var agent = (0, child_process_1.fork)(`,
}

/** ConPTY where it is asked for, also on builds on which node-pty itself would not use it. */
const EXPLICIT_CONPTY_PATCH = {
  file: 'lib/windowsPtyAgent.js',
  purpose: 'explicit ConPTY selection',
  original: 'if (this._useConpty === undefined || this._useConpty === true) {',
  patched: 'if (this._useConpty === undefined) {',
}

/** The versions the patches were made for. `node-pty-legacy` is for Windows builds before 18309 (localPty.ts). */
export const NODE_PTY_PACKAGES = {
  'node-pty': {
    version: '1.2.0-beta.19',
    patches: [WORKER_PATH_PATCH, CONSOLE_PROCESS_LIST_PATCH],
  },
  'node-pty-legacy': {
    version: '1.2.0-beta.3',
    patches: [WORKER_PATH_PATCH, EXPLICIT_CONPTY_PATCH],
  },
}

const ensureFile = (filePath) => {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Required file was not found: ${filePath}`)
  }
}

const ensureSupportedVersion = (packageName, packageRoot) => {
  const packageJsonPath = path.join(packageRoot, 'package.json')
  ensureFile(packageJsonPath)
  const version = String(JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'))?.version || '').trim()
  const expected = NODE_PTY_PACKAGES[packageName].version
  if (version !== expected) {
    throw new Error(
      `Unsupported ${packageName} version "${version}": ${expected} is expected. ` +
        `Run npm install, or update ${path.basename(scriptPath)} for a new version.`
    )
  }
}

const ensureSpawnHelperExecutable = (packageRoot) => {
  // node-pty launches spawn-helper through posix_spawn on Unix. A package
  // install or a copied workspace can lose the executable bit, which makes
  // every local terminal fail with EACCES before a shell is created.
  if (process.platform === 'win32') return
  const candidates = [
    path.join(packageRoot, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper'),
    path.join(packageRoot, 'build', 'Release', 'spawn-helper'),
  ]
  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue
    const mode = fs.statSync(filePath).mode
    if ((mode & 0o111) !== 0o111) {
      fs.chmodSync(filePath, mode | 0o111)
      console.log(`${LOG_PREFIX} restored executable bit: ${filePath}`)
    }
  }
}

const applyPatch = (packageName, packageRoot, { file, purpose, original, patched }) => {
  const filePath = path.join(packageRoot, file)
  ensureFile(filePath)
  const source = fs.readFileSync(filePath, 'utf8')
  if (source.includes(patched)) {
    console.log(`${LOG_PREFIX} ${packageName} already patched for ${purpose}`)
    return
  }
  if (!source.includes(original)) {
    throw new Error(`Could not find what to patch for ${purpose} in ${filePath}`)
  }
  fs.writeFileSync(filePath, source.replace(original, () => patched), 'utf8')
  console.log(`${LOG_PREFIX} patched ${packageName} for ${purpose}`)
}

export const ensureNodePtyElectronRuntime = (nodeModulesRoot = defaultNodeModulesRoot) => {
  for (const [packageName, { patches }] of Object.entries(NODE_PTY_PACKAGES)) {
    const packageRoot = path.join(nodeModulesRoot, packageName)
    ensureSupportedVersion(packageName, packageRoot)
    ensureSpawnHelperExecutable(packageRoot)
    for (const patch of patches) applyPatch(packageName, packageRoot, patch)
  }
}

// argv has the path as it was given, the module the real one: they differ in a checkout behind a link
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(scriptPath)) ensureNodePtyElectronRuntime()
