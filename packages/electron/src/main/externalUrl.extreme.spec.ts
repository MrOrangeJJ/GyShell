import assert from 'node:assert/strict'
import { isExternallyOpenableUrl } from './externalUrl'

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

runCase('web and mail addresses open, in any letter case of the scheme', () => {
  for (const url of [
    'https://example.com/a?b=1#c',
    'http://localhost:3000/',
    'HTTPS://EXAMPLE.COM',
    'Http://example.com',
    'mailto:dev@example.com',
    'Mailto:dev@example.com?subject=hi',
  ]) {
    assert.equal(isExternallyOpenableUrl(url), true, url)
  }
})

runCase('other schemes and non-URLs do not', () => {
  for (const url of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'vscode://file/a.ts',
    'smb://host/share',
    'data:text/html,hi',
    '/Users/me/a.ts',
    'example.com',
    '',
    undefined,
    42,
  ]) {
    assert.equal(isExternallyOpenableUrl(url), false, String(url))
  }
})

console.log('All external URL extreme tests passed.')
