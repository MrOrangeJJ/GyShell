import assert from 'node:assert/strict'
import {
  isCwdRelativeChatFilePath,
  parseChatLinkTarget,
  type ChatLinkTarget,
} from './chatLinks'

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

const file = (
  path: string,
  extra: { terminalId?: string; line?: number } = {},
): ChatLinkTarget => ({ kind: 'file', ...(extra.terminalId !== undefined ? { terminalId: extra.terminalId } : {}), path, ...(extra.line !== undefined ? { line: extra.line } : {}) })

const expectTargets = (cases: Array<[unknown, ChatLinkTarget]>): void => {
  for (const [input, expected] of cases) {
    assert.deepEqual(parseChatLinkTarget(input), expected, JSON.stringify(input))
  }
}

runCase('web and mailto links stay web links unchanged', () => {
  expectTargets([
    ['https://example.com/a?b=1#c', { kind: 'web', url: 'https://example.com/a?b=1#c' }],
    ['http://localhost:3000/', { kind: 'web', url: 'http://localhost:3000/' }],
    ['HTTPS://EXAMPLE.COM', { kind: 'web', url: 'HTTPS://EXAMPLE.COM' }],
    ['mailto:dev@example.com', { kind: 'web', url: 'mailto:dev@example.com' }],
    ['  https://example.com  ', { kind: 'web', url: 'https://example.com' }],
  ])
})

runCase('absolute paths with fragment and colon line suffixes', () => {
  expectTargets([
    ['/srv/app/a.ts', file('/srv/app/a.ts')],
    ['/srv/app/a.ts#L42', file('/srv/app/a.ts', { line: 42 })],
    ['/srv/app/a.ts#L42-L50', file('/srv/app/a.ts', { line: 42 })],
    ['/srv/app/a.ts#L42C5', file('/srv/app/a.ts', { line: 42 })],
    ['/srv/app/a.ts#L42C5-L50C2', file('/srv/app/a.ts', { line: 42 })],
    ['/srv/app/a.ts:42', file('/srv/app/a.ts', { line: 42 })],
    ['/srv/app/a.ts:42:5', file('/srv/app/a.ts', { line: 42 })],
    ['/srv/app/a.ts:42-50', file('/srv/app/a.ts', { line: 42 })],
    ['/srv/app/a.ts#section', file('/srv/app/a.ts')],
    ['/srv/app/a.ts#L0', file('/srv/app/a.ts')],
    ['/srv/app/a.ts:0', file('/srv/app/a.ts')],
  ])
})

runCase('react-markdown percent-encoded destinations are decoded', () => {
  expectTargets([
    ['/srv/my%20app/%E6%8A%A5%E5%91%8A.md#L3', file('/srv/my app/报告.md', { line: 3 })],
    ['C:%5Cx%5Ca.ts', file('C:\\x\\a.ts')],
    ['C:%5Cx%5Ca.ts:7', file('C:\\x\\a.ts', { line: 7 })],
    ['/srv/a%23b.md', file('/srv/a#b.md')],
  ])
})

runCase('# inside a path and ? stay part of the file name', () => {
  expectTargets([
    ['/Users/me/C#/Program.cs', file('/Users/me/C#/Program.cs')],
    ['/Users/me/C#/Program.cs#L3', file('/Users/me/C#/Program.cs', { line: 3 })],
    ['/Users/me/C#/Program.cs:9', file('/Users/me/C#/Program.cs', { line: 9 })],
    ['docs/guide.md#install', file('docs/guide.md')],
    ['/notes/#1.md', file('/notes/#1.md')],
    ['/notes/#1.md#L4', file('/notes/#1.md', { line: 4 })],
    ['/notes/C#', file('/notes/C#')],
    ['/x/a#b', file('/x/a#b')],
    ['/x/a#b:3', file('/x/a#b', { line: 3 })],
    ['README.md#usage', file('README.md')],
    ['/a?b=1', file('/a?b=1')],
    ['/srv/what?.txt#L2', file('/srv/what?.txt', { line: 2 })],
  ])
})

runCase('windows, relative, and home paths are files', () => {
  expectTargets([
    ['C:/x/a.ts:7', file('C:/x/a.ts', { line: 7 })],
    ['C:\\x\\a.ts', file('C:\\x\\a.ts')],
    ['./a.ts', file('./a.ts')],
    ['../a.ts#L2', file('../a.ts', { line: 2 })],
    ['~/a.ts', file('~/a.ts')],
    ['~', file('~')],
    ['src/a.ts', file('src/a.ts')],
    ['README.md', file('README.md')],
    ['app.ts:42', file('app.ts', { line: 42 })],
    ['app.test.ts:42:7', file('app.test.ts', { line: 42 })],
  ])
})

runCase('terminal-scoped paths keep the exact terminal id', () => {
  expectTargets([
    [
      '@terminal(ssh-123):/etc/nginx/nginx.conf#L12',
      file('/etc/nginx/nginx.conf', { terminalId: 'ssh-123', line: 12 }),
    ],
    [
      '@terminal(local-abc):/Users/me/my%20file.txt:3',
      file('/Users/me/my file.txt', { terminalId: 'local-abc', line: 3 }),
    ],
    ['@terminal(ssh-1):relative/a.ts', file('relative/a.ts', { terminalId: 'ssh-1' })],
    ['@terminal():/x', { kind: 'other' }],
    ['@terminal(ssh-1):', { kind: 'other' }],
  ])
})

runCase('file URLs are files only for the local host', () => {
  expectTargets([
    ['file:///Users/a/b.ts', file('/Users/a/b.ts')],
    ['file://localhost/Users/a/b.ts#L9', file('/Users/a/b.ts', { line: 9 })],
    ['file:///C:/x/a.ts', file('C:/x/a.ts')],
    ['file://evil/share/a', { kind: 'other' }],
  ])
})

runCase('network shares are never followed', () => {
  expectTargets([
    ['//evil.example/s/a.png', { kind: 'other' }],
    ['%5C%5Cevil.example%5Cs%5Ca.png', { kind: 'other' }],
    ['%5C%5C?%5CUNC%5Cevil%5Cs', { kind: 'other' }],
    ['file:////evil/share/a', { kind: 'other' }],
    ['@terminal(local-1)://evil/s', { kind: 'other' }],
  ])
})

runCase('everything else is not actionable', () => {
  expectTargets([
    ['', { kind: 'other' }],
    [undefined, { kind: 'other' }],
    [42, { kind: 'other' }],
    ['#section', { kind: 'other' }],
    ['javascript:alert(1)', { kind: 'other' }],
    ['data:image/png;base64,AAAA', { kind: 'other' }],
    ['vscode://file/a.ts', { kind: 'other' }],
    ['ftp://example.com/a', { kind: 'other' }],
    ['localhost:3000', { kind: 'other' }],
    ['%E0%A4%A', { kind: 'other' }],
    ['/a%0Ab', { kind: 'other' }],
  ])
})

runCase('a jump within the reply is no file link, whatever its id', () => {
  expectTargets([
    ['#sec', { kind: 'other' }],
    ['#user-content-fn-1', { kind: 'other' }],
    // a footnote label with a dot looks like a file name
    ['#user-content-fn-v1.2', { kind: 'other' }],
    ['#L42', { kind: 'other' }],
  ])
})

runCase('cwd-relative detection', () => {
  assert.equal(isCwdRelativeChatFilePath('src/a.ts'), true)
  assert.equal(isCwdRelativeChatFilePath('./a.ts'), true)
  assert.equal(isCwdRelativeChatFilePath('../a.ts'), true)
  assert.equal(isCwdRelativeChatFilePath('README.md'), true)
  assert.equal(isCwdRelativeChatFilePath('/srv/a.ts'), false)
  assert.equal(isCwdRelativeChatFilePath('~/a.ts'), false)
  assert.equal(isCwdRelativeChatFilePath('C:\\x\\a.ts'), false)
})
