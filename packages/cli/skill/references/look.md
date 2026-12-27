# Look at a tab without touching it

For questions about the user's tabs: what runs there, what is on the screen, what did I type. These commands only read:

```bash
gyll status
gyll screen -t web
gyll history -t web --limit 5
```

- **`status`**: the state of every tab, what runs in it, since when, and who started it (the user, GyShell's agent, or
  a gyll client). Behind the address stands the saved connection the tab belongs to, where GyShell knows it: several
  connections can have the same address.
- **`screen`**: the text the user sees. `--lines 200` adds what has scrolled away.
- **`history`**: the commands that were run, the newest last, with time and exit code. Those of the user are there too, as
  `(typed by hand)`: their text is only on the screen. "No command has been run yet" covers all of them.

"Started by a gyll client" is not necessarily you: other agents and scripts of the user can use gyll as well. Yours are the
commands whose ids your own calls have printed.

## Typed, or run?

A line on the screen is not proof that it was run: the user may have typed it and not pressed Enter. Then `status` says
`idle, but unsent text stands at its prompt`, and `screen` ends with
`is at its prompt with text that was typed and not sent: "..."`. `history` has no entry for it. Leave such a tab alone:
gyll refuses to run a command there, because it would run the user's line as well.

## Watch something run

For a command that was started through gyll or by GyShell's agent, also while it runs:

```bash
gyll exec -t web --wait 0 -- 'for i in 1 2 3; do echo "step $i"; sleep 1; done'   # exit code 124
```

```bash
gyll output -t web --tail 20
```

What the user typed has no id. Watch the screen instead. It can wait until nothing changes any more (`--idle`), or until a
line matches (`--until <regex>`), 50 seconds unless you give `--wait <seconds>`:

```bash
gyll screen -t web --idle --lines 30
```
