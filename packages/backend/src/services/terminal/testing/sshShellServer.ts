import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import type { AddressInfo, Server } from 'node:net'
import * as nodePty from 'node-pty'
import ssh2 from 'ssh2'
import type { SSHConnectionConfig } from '../../../types'

const HOST = '127.0.0.1'
const USER = 'tester'

/** An SSH server on loopback whose sessions are real shells in the environment of this process. */
export const startSshShellServer = async (
  shell: string,
  cwd: string
): Promise<{
  configure: (id: string) => SSHConnectionConfig
  close: () => void
}> => {
  const password = randomBytes(16).toString('hex')
  const environment = { ...process.env, TERM: 'xterm-256color' } as Record<string, string>
  const clients = new Set<ssh2.Connection>()
  const server = new ssh2.Server(
    { hostKeys: [ssh2.utils.generateKeyPairSync('ecdsa', { bits: 256 }).private] },
    (client) => {
      clients.add(client)
      client.on('error', () => {})
      client.on('close', () => clients.delete(client))
      client.on('authentication', (context) => {
        if (context.method === 'password' && context.password === password) context.accept()
        else context.reject(['password'])
      })
      client.on('session', (accept) => {
        const session = accept()
        let size = { cols: 80, rows: 24 }
        session.on('pty', (acceptPty, _reject, { cols, rows }) => {
          size = { cols, rows }
          acceptPty()
        })
        session.on('shell', (acceptShell) => {
          const channel = acceptShell()
          const terminal = nodePty.spawn(shell, ['-l', '-i'], { ...size, cwd, env: environment })
          terminal.onData((data) => channel.write(data))
          terminal.onExit(({ exitCode }) => {
            channel.exit(exitCode)
            channel.close()
          })
          session.on('window-change', (acceptChange, _reject, { cols, rows }) => {
            terminal.resize(cols, rows)
            acceptChange?.()
          })
          channel.on('data', (data: Buffer) => terminal.write(data.toString()))
          channel.on('close', () => terminal.kill('SIGKILL'))
        })
        session.on('exec', (acceptExec, _reject, { command }) => {
          const channel = acceptExec()
          const child = spawn(shell, ['-c', command], { cwd, env: environment })
          channel.pipe(child.stdin)
          child.stdin.on('error', () => {})
          child.stdout.pipe(channel, { end: false })
          child.stderr.pipe(channel.stderr, { end: false })
          child.on('close', (code) => {
            channel.exit(code ?? 1)
            channel.close()
          })
        })
      })
    }
  )
  await new Promise<void>((resolve) => (server as unknown as Server).listen(0, HOST, resolve))
  const { port } = (server as unknown as Server).address() as AddressInfo
  return {
    configure: (id) => ({
      type: 'ssh',
      id,
      title: id,
      cols: 200,
      rows: 24,
      host: HOST,
      port,
      username: USER,
      authMethod: 'password',
      password,
    }),
    close: () => {
      server.close()
      for (const client of clients) client.end()
    },
  }
}
