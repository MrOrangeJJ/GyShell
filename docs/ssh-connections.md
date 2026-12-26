# SSH Connections

How GyShell's own SSH terminals connect. The code is in `packages/backend/src/services/ssh/`.

## Host keys

GyShell makes sure that a server is the one it was before (`SshHostKeys.ts`):

- **First connection:** the server's key is stored, and a card over the terminal shows its fingerprint until you hide it or reconnect. This one connection is trusted as it is; compare the fingerprint if you need to be certain.
- **Later connections:** any other key ends the connection before a password is sent. The status names both fingerprints.
- **Jump hosts** are checked in the same way.
- **When the file cannot be written,** the card says so, and the keys are only checked until GyShell quits.

The keys are in `ssh_known_hosts` in the data folder, in OpenSSH's format, one server per line. Host name patterns and markers such as `@revoked` have no effect. `~/.ssh/known_hosts` is neither read nor changed.

When a server was set up anew, its key changes for a good reason. Forget the old one on the machine GyShell runs on, then reconnect. The status shows the exact command:

```sh
ssh-keygen -R "[server.example]:2222" -f "<data folder>/ssh_known_hosts"
```

Behind a jump host or a proxy, the name also holds the route (`10.0.0.5/via/bastion.example`). The same private address at another site is another machine, so changing the route of a connection makes it a first connection again.

## Proxies

- **SOCKS5** and **HTTP** proxies are supported, both with a user name and password.
- An HTTP proxy must allow `CONNECT` to the server's SSH port; many allow only port 443. The status shows its answer when it refuses.
- GyShell 3.1.0 and older spoke SOCKS5 to a proxy of type HTTP. If such an entry points to a proxy that only speaks SOCKS5, change its type to SOCKS5.

## Files on the server

GyShell stages a small script for its shell integration, and PowerShell sessions also exchange commands and their output through files in the server's temporary folder. They are deleted when the tab closes, the shell exits, or GyShell quits: the connection stays open for that, for 3 seconds at most.

A connection that breaks cannot delete anything. The next PowerShell session on that server removes the PowerShell files that are older than a day. The script of a Unix session is normally gone as soon as the shell has started, and holds nothing private.
