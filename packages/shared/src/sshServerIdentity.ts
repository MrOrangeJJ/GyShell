/** What of an SSH connection says which server it reaches. */
export interface SshServerRoute {
  host?: unknown
  port?: unknown
  username?: unknown
  jumpHost?: SshServerRoute
  proxy?: { type?: unknown; host?: unknown; port?: unknown }
}

const DEFAULT_SSH_PORT = 22
const ROUTE_SEPARATOR = ' via '

const normalize = (value: unknown): string => String(value || '').trim().toLowerCase()

/**
 * The server a connection reaches, as `ssh://user@host:port`, and ` via ` the jump host or proxy on the way: private
 * addresses repeat behind them. Null without a host. `withAccounts: false` leaves the users out, for the machine alone.
 *
 * One machine that is reached directly and through a jump host counts as two: nothing in the configuration tells.
 */
export const resolveSshServerIdentity = (
  { host, port, username, jumpHost, proxy }: SshServerRoute,
  { withAccounts = true }: { withAccounts?: boolean } = {},
): string | null => {
  const address = normalize(host)
  if (!address) return null
  const number = Number(port)
  const account = withAccounts ? `${normalize(username)}@` : ''
  const server = `ssh://${account}${address}:${Number.isFinite(number) && number > 0 ? Math.floor(number) : DEFAULT_SSH_PORT}`
  // as the connection is made: with a jump host, the proxy is the jump host's own
  const via = jumpHost
    ? resolveSshServerIdentity(jumpHost, { withAccounts })
    : proxy && `${normalize(proxy.type)}://${normalize(proxy.host)}:${Number(proxy.port) || 0}`
  return via ? `${server}${ROUTE_SEPARATOR}${via}` : server
}

/** The server itself, without the way to it. */
export const withoutRoute = (identity: string): string => identity.split(ROUTE_SEPARATOR)[0]
