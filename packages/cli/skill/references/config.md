# Settings of GyShell and its agent

These change how GyShell works for the user from now on. Do it only when they ask, and say what you changed.

```bash
gyll config profile list
gyll config tool list
gyll config policy list
gyll config memory get
gyll config settings get connections.ssh
```

- **Models**: `gyll config profile use <name>` switches the profile that new work of the agent uses;
  `gyll config profile effort high` sets how hard it thinks.
- **Skills and tools**: `gyll config skill enable <name>`, `gyll config tool disable <name>`. Experimental tools need the
  user's consent first.
- **Rules for the agent's commands**: the `denylist` never runs, the `asklist` always asks, the `allowlist` runs without
  asking. The first of them that matches decides, in this order. For a command on none of them the mode decides, the first
  line of `gyll config policy list`: `standard` asks, `safe` refuses, `smart` runs it. So the list tells beforehand whether
  the agent will ask. A wide rule in the allowlist takes the user's control away. Ask first.

```bash
gyll config policy add asklist 'git push*'
gyll config policy remove asklist 'git push*'
```

- **Memory**: `gyll config memory set` replaces the whole text. Read it first and send back all that should stay.
- **Settings**: `gyll config settings set '{"memory":{"enabled":true}}'` merges a part into the settings. Passwords and keys
  are shown as `[REDACTED]`. With `--include-secrets` they are printed: never repeat them in an answer or a file.

`gyll help config` lists everything.
