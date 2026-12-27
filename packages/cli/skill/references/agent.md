# GyShell's own agent

GyShell has an agent with its own model, tools and rules. It works in the same tabs and in its own chat sessions, which the
user can open and continue in the app. Give it a task when the user asks for that, or when a longer piece of work should
live in GyShell. A single command is faster with `gyll exec`.

## Give it a task

It knows nothing of your conversation. Say which tab, what the goal is, what it must not do, and what the reply should
contain:

```bash
gyll agent run <<'EOF'
On the tab "web": find out how many lines the file app.conf has. Run `wc -l /tmp/app/app.conf`.
Change nothing. Reply with the number only.
EOF
```

stdout is its reply. stderr says what it did ("the agent ran 1 command") and names the session.

- **0: it has replied.** That does not mean that the work is done. An agent that "ran no command, changed no file" has only
  written text. Look at the result yourself before you report it.
- **124: not finished.** stderr says whether it still works (`gyll agent wait <session-id>`) or waits for an approval.
- **125: the run failed**, for example because its model did not answer, or it was stopped, by the user in the app for
  example. Then ask the user before you go on; what it said last is not a result.

The call waits 50 seconds; `--wait <seconds>` changes that. Go on in the same session with `-s`, and it remembers what was
said. If it is still working, the text goes into that work:

```bash
gyll agent run -s <session-id> -- 'Thanks. Which file was that?'
```

**Tabs.** It can use every open tab, but normally it cannot open one: the tools for that are off unless the user has turned
them on. Open the tab yourself and name it in the task. Do not close it while the agent works. Its command ends with an
unknown result then, and the run goes on without the tab.

## Approvals

`gyll config policy list` tells beforehand whether the agent will ask before a command: the `denylist` refuses, the
`asklist` asks, the `allowlist` runs. For a command on none of them, the first line, the mode, decides: `standard` asks,
`safe` refuses, `smart` runs it. When the agent asks, your call returns with 124 and shows the command:

```bash
gyll agent run -- 'On the tab "web": run `make -C /tmp/app deploy` and reply with the last line of its output.'   # exit code 124
```

```bash
gyll agent approve <approval-id>
```

**Approving means that the command runs on the user's machine.** You may approve when the user has asked for exactly this
command: "let the agent run `make deploy` on web" is an agreement to `make deploy` on web. It is none to anything beyond:
other arguments, another host, or a further command the agent finds useful. Then show the command to the user and ask.

**If the user wants to be asked first, ask before you start the run.** "Deploy it, but check with me first" is a condition,
and their wish to deploy does not lift it. Do not start the agent and ask while it waits: an approval stays open for two
minutes only, then the command is refused and the agent goes on without it. When the time has passed, tell the agent to try
again
(`gyll agent run -s <session-id> -- 'Run it again, I am here to approve it.'`): that asks anew.

`gyll agent deny <approval-id>` refuses. Both commands then wait for the agent, like `gyll agent wait`. The user can answer
in the app as well; `gyll agent approvals` lists what is open.

## Look, stop

```bash
gyll agent sessions --limit 3
gyll agent transcript <session-id>
gyll agent stop <session-id>
```

The list has id, state, time and title. The sessions are the user's chats: read the transcript only of one that they named
or that you started. A command that the agent started in a tab goes on after `stop`.
