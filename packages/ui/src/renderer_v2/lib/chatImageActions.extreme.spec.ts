import assert from 'node:assert/strict'
import { withImageExtension } from './chatImageActions'

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

runCase('a saved image gets an extension from its type when its name has none', () => {
  assert.equal(withImageExtension('avatar', 'image/png'), 'avatar.png')
  assert.equal(withImageExtension('photo', 'image/jpeg'), 'photo.jpg')
  assert.equal(withImageExtension('logo', 'image/svg+xml'), 'logo.svg')
  assert.equal(withImageExtension('favicon', 'IMAGE/X-ICON'), 'favicon.ico')
})

runCase('names with an extension, and unknown types, are kept', () => {
  assert.equal(withImageExtension('chart.png', 'image/png'), 'chart.png')
  assert.equal(withImageExtension('scan.jpeg', 'image/png'), 'scan.jpeg')
  assert.equal(withImageExtension('raw', 'image/x-unknown'), 'raw')
  assert.equal(withImageExtension('raw', ''), 'raw')
})

console.log('All chat image action extreme tests passed.')
