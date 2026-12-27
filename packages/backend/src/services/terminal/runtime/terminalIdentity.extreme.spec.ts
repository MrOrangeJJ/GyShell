import assert from 'node:assert/strict'
import type { TerminalConfig, TerminalTab } from '../../../types'
import {
  resolveFileSystemIdentity,
  resolveMonitorIdentity,
  resolveTransferMachineIdentity,
} from './terminalIdentity'

const terminal = {
  id: 't',
  type: 'ssh',
  capabilities: { supportsFilesystem: true, supportsMonitor: true },
} as unknown as TerminalTab
const ssh = (host: string, username: string, jumpHost?: TerminalConfig): TerminalConfig =>
  ({ type: 'ssh', host, port: 22, username, jumpHost }) as TerminalConfig

const socks = (host: string) => ({ proxy: { id: 'p', name: 'p', type: 'socks5', host, port: 1080 } })
const east = ssh('East.example', 'ops')
const west = ssh('west.example', 'ops')
for (const [name, resolve] of [
  ['files', resolveFileSystemIdentity],
  ['monitor', resolveMonitorIdentity],
  ['machine', resolveTransferMachineIdentity],
] as const) {
  const of = (config: TerminalConfig) => resolve(terminal, config)
  // Taken for one server, a copy between the two would stay on the first and never reach the second.
  assert.notEqual(of(ssh('10.0.0.5', 'app', east)), of(ssh('10.0.0.5', 'app', west)), `${name}: one address in two networks`)
  assert.notEqual(of(ssh('10.0.0.5', 'app', east)), of(ssh('10.0.0.5', 'app')), `${name}: directly and through a jump host`)
  assert.equal(of(ssh('10.0.0.5', 'app', east)), of(ssh('10.0.0.5', 'app', ssh('east.example', 'ops'))), `${name}: two tabs of one server`)
  assert.notEqual(of(ssh('10.0.0.5', 'app', ssh('a', 'ops', east))), of(ssh('10.0.0.5', 'app', ssh('a', 'ops', west))), `${name}: further up the way`)
}
assert.equal(resolveMonitorIdentity(terminal, ssh('10.0.0.5', 'app', east)), 'ssh://app@10.0.0.5:22 via ssh://ops@east.example:22')
assert.equal(
  resolveMonitorIdentity(terminal, { ...ssh('10.0.0.5', 'app'), ...socks('Proxy') } as TerminalConfig),
  'ssh://app@10.0.0.5:22 via socks5://proxy:1080',
)
// two edits of one machine wait for each other, whichever account is used on the way
assert.equal(
  resolveTransferMachineIdentity(terminal, ssh('10.0.0.5', 'app', east)),
  resolveTransferMachineIdentity(terminal, ssh('10.0.0.5', 'root', ssh('east.example', 'alice'))),
)
const isThisMachine = (config: TerminalConfig) => resolveTransferMachineIdentity(terminal, config) === 'local://default'
assert.equal(isThisMachine(ssh('127.0.0.1', 'me')), true)
assert.equal(isThisMachine(ssh('127.0.0.1', 'me', east)), false, 'the loopback address of the jump host')
assert.equal(isThisMachine({ ...ssh('127.0.0.1', 'me'), ...socks('proxy') } as TerminalConfig), false, 'and of the proxy')
console.log('All terminal identity tests passed.')
