import assert from 'node:assert/strict'
import { DEFAULT_UI_SETTINGS, migrateUiSettings } from './migrations'

const runCase = (name: string, fn: () => void): void => {
  fn()
  console.log(`PASS ${name}`)
}

runCase('settings saved before the file and image options get their defaults', () => {
  const migrated = migrateUiSettings({ uiSchemaVersion: 1, chat: { displayMode: 'seamless' } })
  assert.deepEqual(migrated.chat, { displayMode: 'seamless', remoteImages: 'ask' })
  assert.deepEqual(migrated.files, { openAction: 'preferInternal' })
})

runCase('valid choices are kept', () => {
  const migrated = migrateUiSettings({
    uiSchemaVersion: 1,
    chat: { displayMode: 'classic', remoteImages: 'never' },
    files: { openAction: 'system' },
  })
  assert.equal(migrated.chat.remoteImages, 'never')
  assert.equal(migrated.files.openAction, 'system')
})

runCase('invalid values fall back field by field', () => {
  const migrated = migrateUiSettings({
    uiSchemaVersion: 1,
    chat: { displayMode: 'bogus', remoteImages: 'sometimes' },
    files: { openAction: 42 },
  })
  assert.deepEqual(migrated.chat, { displayMode: 'classic', remoteImages: 'ask' })
  assert.deepEqual(migrated.files, { openAction: 'preferInternal' })

  const keepsDisplayMode = migrateUiSettings({
    uiSchemaVersion: 1,
    chat: { displayMode: 'seamless', remoteImages: 'sometimes' },
  })
  assert.equal(keepsDisplayMode.chat.displayMode, 'seamless', 'a bad image choice keeps the display mode')
})

runCase('the answer about the gyll skill is kept whole or not at all', () => {
  const answer = { appVersion: '3.2.0', skillVersion: '3.2.0' }
  assert.deepEqual(migrateUiSettings({ uiSchemaVersion: 1, gyllSkillOffer: answer }).gyllSkillOffer, answer)
  for (const gyllSkillOffer of [undefined, null, 'x', {}, { appVersion: '3.2.0' }, { appVersion: 1, skillVersion: '3.2.0' }]) {
    assert.equal(migrateUiSettings({ uiSchemaVersion: 1, gyllSkillOffer }).gyllSkillOffer, undefined)
  }
})

runCase('non-object sections are replaced by the defaults', () => {
  const migrated = migrateUiSettings({ uiSchemaVersion: 1, chat: 'x', files: null })
  assert.deepEqual(migrated.chat, DEFAULT_UI_SETTINGS.chat)
  assert.deepEqual(migrated.files, DEFAULT_UI_SETTINGS.files)
  assert.notEqual(migrated.files, DEFAULT_UI_SETTINGS.files, 'defaults are copied, not shared')
})
