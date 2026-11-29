import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  DesktopFileOpenService,
  REMOTE_OPEN_MAX_BYTES,
  safeLocalFileName,
} from './DesktopFileOpenService'
import { fetchRemoteImage, REMOTE_IMAGE_MAX_BYTES } from './remoteImageFetch'

const runCase = async (name: string, fn: () => Promise<void> | void): Promise<void> => {
  await fn()
  console.log(`PASS ${name}`)
}

interface FakeFile {
  isDirectory?: boolean
  content?: string | Buffer
  size?: number
}

const createService = (options: {
  identity: string
  files: Record<string, FakeFile>
  remoteCopyRoot: string
  openPathError?: string
  downloadDelayMs?: number
}) => {
  const opened: string[] = []
  const revealed: string[] = []
  const downloads: Array<[string, string]> = []
  const service = new DesktopFileOpenService({
    terminalService: { getFileSystemIdentity: () => options.identity } as any,
    fileSystemService: {
      statPath: async (_terminalId: string, filePath: string) => {
        const file = options.files[filePath]
        return { path: filePath, exists: !!file, isDirectory: !!file?.isDirectory, size: file?.size }
      },
      downloadToLocalFile: async (_terminalId: string, source: string, target: string) => {
        downloads.push([source, target])
        if (options.downloadDelayMs) await new Promise((resolve) => setTimeout(resolve, options.downloadDelayMs))
        await fs.writeFile(target, options.files[source]?.content ?? '')
        return { size: 0 }
      },
    } as any,
    shell: {
      openPath: async (fullPath: string) => {
        opened.push(fullPath)
        return options.openPathError ?? ''
      },
      showItemInFolder: (fullPath: string) => {
        revealed.push(fullPath)
      },
    },
    remoteCopyRoot: options.remoteCopyRoot,
  })
  return { service, opened, revealed, downloads }
}

const main = async (): Promise<void> => {
  // the real path: on macOS the temp folder is behind the /var -> /private/var link
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'gyshell-open-')))
  try {
    await runCase('a local file opens directly; a local folder opens in the file manager', async () => {
      const { service, opened } = createService({
        identity: 'local://default',
        files: { '/Users/me/a.txt': {}, '/Users/me/dir': { isDirectory: true } },
        remoteCopyRoot: root,
      })
      assert.deepEqual(await service.openWithSystem('local-1', '/Users/me/a.txt'), { ok: true })
      assert.deepEqual(await service.openWithSystem('local-1', '/Users/me/dir'), { ok: true })
      assert.deepEqual(opened, ['/Users/me/a.txt', '/Users/me/dir'])
    })

    await runCase('an OS error and a missing file are reported', async () => {
      const failing = createService({
        identity: 'local://default',
        files: { '/a.xyz': {} },
        remoteCopyRoot: root,
        openPathError: 'No application knows how to open this file.',
      })
      assert.deepEqual(await failing.service.openWithSystem('local-1', '/a.xyz'), {
        ok: false,
        error: 'No application knows how to open this file.',
      })
      const missing = createService({ identity: 'local://default', files: {}, remoteCopyRoot: root })
      const result = await missing.service.openWithSystem('local-1', '/nope.txt')
      assert.equal(result.ok, false)
      assert.equal(!result.ok && result.code, 'notFound')
      assert.match(!result.ok ? result.error : '', /File not found/)
      assert.deepEqual(missing.opened, [])
    })

    await runCase('a remote file is downloaded to a stable local copy and opened', async () => {
      const { service, opened, downloads } = createService({
        identity: 'ssh://deploy@10.0.0.9:22',
        files: { '/srv/report.csv': { content: 'a,b' } },
        remoteCopyRoot: root,
      })
      assert.deepEqual(await service.openWithSystem('ssh-1', '/srv/report.csv'), { ok: true })
      assert.equal(downloads.length, 1)
      const localCopy = downloads[0][1]
      assert.equal(path.basename(localCopy), 'report.csv')
      assert.ok(localCopy.startsWith(root + path.sep), 'the copy lives under the remote-copy root')
      assert.equal(await fs.readFile(localCopy, 'utf8'), 'a,b')
      assert.deepEqual(opened, [localCopy])

      if (process.platform !== 'win32') {
        assert.equal((await fs.stat(localCopy)).mode & 0o222, 0, 'the copy is read-only')
      }

      await service.openWithSystem('ssh-1', '/srv/report.csv')
      assert.equal(downloads[1][1], localCopy, 'reopening replaces the same (read-only) copy')
    })

    await runCase('two opens of one remote file share one download', async () => {
      const { service, opened, downloads } = createService({
        identity: 'ssh://shared:22',
        files: { '/srv/big.log': { content: 'x' } },
        remoteCopyRoot: root,
        downloadDelayMs: 40,
      })
      const results = await Promise.all([
        service.openWithSystem('ssh-1', '/srv/big.log'),
        service.openWithSystem('ssh-1', '/srv/big.log'),
      ])
      assert.deepEqual(results, [{ ok: true }, { ok: true }])
      assert.equal(downloads.length, 1)
      assert.equal(opened.length, 2)
    })

    await runCase('remote files over the size limit are not downloaded', async () => {
      const { service, downloads } = createService({
        identity: 'ssh://h:22',
        files: { '/srv/huge.tar': { size: REMOTE_OPEN_MAX_BYTES + 1 } },
        remoteCopyRoot: root,
      })
      const result = await service.openWithSystem('ssh-1', '/srv/huge.tar')
      assert.equal(result.ok, false)
      assert.equal(downloads.length, 0)
    })

    await runCase('a remote folder cannot be opened locally', async () => {
      const { service, downloads } = createService({
        identity: 'ssh://deploy@10.0.0.9:22',
        files: { '/srv': { isDirectory: true } },
        remoteCopyRoot: root,
      })
      const result = await service.openWithSystem('ssh-1', '/srv')
      assert.equal(result.ok, false)
      assert.equal(downloads.length, 0)
    })

    await runCase('remote names that are unsafe locally are sanitized', async () => {
      const { service, downloads } = createService({
        identity: 'ssh://h:22',
        files: { 'C:\\data\\a:b?.txt': {} },
        remoteCopyRoot: root,
      })
      await service.openWithSystem('ssh-1', 'C:\\data\\a:b?.txt')
      assert.equal(path.basename(downloads[0][1]), 'a_b_.txt')
      const twins = createService({
        identity: 'ssh://h:22',
        files: { '/srv/a:b.txt': { content: 'colon' }, '/srv/a?b.txt': { content: 'question' } },
        remoteCopyRoot: root,
      })
      await twins.service.openWithSystem('ssh-1', '/srv/a:b.txt')
      await twins.service.openWithSystem('ssh-1', '/srv/a?b.txt')
      assert.notEqual(twins.opened[0], twins.opened[1], 'names that sanitize alike get their own copies')
      assert.equal(await fs.readFile(twins.opened[1], 'utf8'), 'question')
      assert.equal(safeLocalFileName('/srv/CON'), '_CON')
      assert.equal(safeLocalFileName('/srv/aux.h'), '_aux.h')
      assert.equal(safeLocalFileName('/srv/name. '), 'name')
      assert.equal(safeLocalFileName('/srv/..'), 'file')
      assert.equal(safeLocalFileName('/srv/'), 'file')
    })

    await runCase('reveal works for local files only', async () => {
      const local = createService({ identity: 'local://default', files: { '/a.txt': {} }, remoteCopyRoot: root })
      assert.deepEqual(await local.service.revealInOS('local-1', '/a.txt'), { ok: true })
      assert.deepEqual(local.revealed, ['/a.txt'])
      const remote = createService({ identity: 'ssh://h:22', files: { '/a.txt': {} }, remoteCopyRoot: root })
      assert.equal((await remote.service.revealInOS('ssh-1', '/a.txt')).ok, false)
      assert.deepEqual(remote.revealed, [])
    })

    await runCase('copies older than a week are pruned', async () => {
      const { service, downloads } = createService({
        identity: 'ssh://prune:22',
        files: { '/old.txt': {}, '/new.txt': {} },
        remoteCopyRoot: root,
      })
      await service.openWithSystem('ssh-1', '/old.txt')
      await service.openWithSystem('ssh-1', '/new.txt')
      const [oldCopy, newCopy] = downloads.map(([, target]) => target)
      const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
      await fs.utimes(oldCopy, eightDaysAgo, eightDaysAgo)
      await service.pruneRemoteCopies()
      await assert.rejects(fs.stat(oldCopy))
      await fs.stat(newCopy)
    })

    await runCase('remote images: only http(s) image responses within the size limit', async () => {
      const respond = (body: Uint8Array, headers: Record<string, string>, status = 200) => async () =>
        new Response(body, { status, headers })
      assert.equal((await fetchRemoteImage('file:///etc/passwd')).ok, false)
      assert.equal((await fetchRemoteImage('not a url')).ok, false)
      const png = await fetchRemoteImage('https://x.test/a.png', respond(new Uint8Array([1, 2, 3]), { 'content-type': 'image/png' }))
      assert.deepEqual(png, { ok: true, contentBase64: 'AQID', mimeType: 'image/png' })
      const html = await fetchRemoteImage('https://x.test/a', respond(new Uint8Array([1]), { 'content-type': 'text/html' }))
      assert.equal(!html.ok && html.code, 'notImage')
      const missing = await fetchRemoteImage('https://x.test/a.png', respond(new Uint8Array(), { 'content-type': 'image/png' }, 404))
      assert.equal(!missing.ok && missing.code, 'httpStatus')
      const huge = await fetchRemoteImage(
        'https://x.test/a.png',
        respond(new Uint8Array(REMOTE_IMAGE_MAX_BYTES + 1), { 'content-type': 'image/png' }),
      )
      assert.equal(!huge.ok && huge.code, 'tooLarge')
    })

  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
}

void main().catch((error) => {
  console.error(error)
  process.exit(1)
})
