import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureNodePtyElectronRuntime, NODE_PTY_PACKAGES } from './ensure-node-pty-electron-runtime.mjs'
import prunePackagedRuntime from './prune-packaged-runtime.mjs'
import validateWindowsNodePtyRuntime from './validate-windows-node-pty-runtime.mjs'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gyshell-prune-runtime-'))
const resourcesRoot = path.join(root, 'GyShell.app', 'Contents', 'Resources')
const nodePtyRoot = path.join(
  resourcesRoot,
  'app.asar.unpacked',
  'node_modules',
  'node-pty',
)
const helperPath = path.join(
  nodePtyRoot,
  'prebuilds',
  'darwin-arm64',
  'spawn-helper',
)

await fs.mkdir(path.dirname(helperPath), { recursive: true })
await fs.writeFile(helperPath, 'helper')
await fs.chmod(helperPath, 0o644)

await prunePackagedRuntime({
  electronPlatformName: 'darwin',
  arch: 3,
  appOutDir: root,
  packager: { appInfo: { productFilename: 'GyShell' } },
})

const mode = (await fs.stat(helperPath)).mode & 0o777
assert.equal(mode & 0o111, 0o111)

await fs.rm(root, { recursive: true, force: true })

// -- both node-pty packages, as they are installed ------------------------------------------------------------------

const installedModules = fileURLToPath(new URL('../../../node_modules', import.meta.url))
const listFiles = async (directory) =>
  (await fs.readdir(directory, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
    .sort()

/** What electron-builder unpacks of them, patched as before a build. */
const packNodePty = async (platform, arch) => {
  const appOutDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gyshell-pack-node-pty-'))
  const resources =
    platform === 'darwin' ? path.join(appOutDir, 'GyShell.app', 'Contents', 'Resources') : path.join(appOutDir, 'resources')
  const nodeModules = path.join(resources, 'app.asar.unpacked', 'node_modules')
  for (const name of ['node-pty', 'node-pty-legacy']) {
    for (const part of ['lib', 'prebuilds', 'package.json']) {
      await fs.cp(path.join(installedModules, name, part), path.join(nodeModules, name, part), {
        recursive: true,
        filter: (source) => !source.endsWith('.pdb'), // as in electron-builder.yml
      })
    }
  }
  ensureNodePtyElectronRuntime(nodeModules)
  const context = {
    electronPlatformName: platform,
    arch,
    appOutDir,
    packager: { appInfo: { productFilename: 'GyShell' } },
  }
  await prunePackagedRuntime(context)
  return { context, nodeModules, remove: () => fs.rm(appOutDir, { recursive: true, force: true }) }
}

for (const [arch, name] of [[1, 'x64'], [3, 'arm64']]) {
  const windows = await packNodePty('win32', arch)
  await validateWindowsNodePtyRuntime(windows.context)
  assert.deepEqual(
    await listFiles(path.join(windows.nodeModules, 'node-pty-legacy', 'prebuilds')),
    [
      'conpty.node',
      'conpty/OpenConsole.exe',
      'conpty/conpty.dll',
      'conpty_console_list.node',
      'pty.node',
      'winpty-agent.exe',
      'winpty.dll',
    ].map((file) => `win32-${name}/${file}`),
    'the older version has winpty and its own ConPTY, for this system only',
  )
  for (const [missing, expected] of [
    [`node-pty-legacy/prebuilds/win32-${name}/winpty.dll`, /Missing unpacked.*winpty\.dll/],
    [`node-pty-legacy/prebuilds/win32-${name}/conpty/conpty.dll`, /Missing unpacked.*conpty\.dll/],
    [`node-pty/prebuilds/win32-${name}/conpty.node`, /Missing unpacked.*conpty\.node/],
  ]) {
    await fs.rename(path.join(windows.nodeModules, missing), path.join(windows.nodeModules, 'away'))
    await assert.rejects(validateWindowsNodePtyRuntime(windows.context), expected)
    await fs.rename(path.join(windows.nodeModules, 'away'), path.join(windows.nodeModules, missing))
  }
  for (const [packageName, { patches }] of Object.entries(NODE_PTY_PACKAGES)) {
    for (const { file, purpose, original, patched } of patches) {
      const filePath = path.join(windows.nodeModules, packageName, file)
      const source = await fs.readFile(filePath, 'utf8')
      await fs.writeFile(filePath, source.replace(patched, () => original))
      await assert.rejects(validateWindowsNodePtyRuntime(windows.context), new RegExp(`${packageName} was not patched for ${purpose}`))
      await fs.writeFile(filePath, source)
    }
  }
  await validateWindowsNodePtyRuntime(windows.context)
  await windows.remove()
}

const mac = await packNodePty('darwin', 3)
assert.deepEqual(await fs.readdir(mac.nodeModules), ['node-pty'], 'the older version is for Windows only')
assert.deepEqual(await fs.readdir(path.join(mac.nodeModules, 'node-pty', 'prebuilds')), ['darwin-arm64'])
await mac.remove()

// run through a link, as in a checkout behind a junction: it must not do nothing
const linked = await fs.mkdtemp(path.join(os.tmpdir(), 'gyshell-linked-scripts-'))
await fs.symlink(fileURLToPath(new URL('.', import.meta.url)), path.join(linked, 'scripts'), 'junction')
const run = spawnSync(process.execPath, [path.join(linked, 'scripts', 'ensure-node-pty-electron-runtime.mjs')], { encoding: 'utf8' })
assert.match(run.stdout, /node-pty-legacy (already )?patched|patched node-pty-legacy/)
await fs.rm(linked, { recursive: true, force: true })

console.log('prune-packaged-runtime extreme tests passed')
