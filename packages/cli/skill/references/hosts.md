# Hosts and connections

## Open a host

`gyll status` lists the saved connections. Only the user can add one, in GyShell. A second tab on the same host is one more
`open`:

```bash
gyll open db --title db-work
gyll exec -t db-work -- 'uname -s'
gyll close -t db-work
```

## Several hosts at once

Each tab runs its own command. Start them together in one bash call and collect the results. What gyll adds on stderr names
the tab:

```bash
for host in web db; do
  gyll exec -t "$host" -- 'df -h /' > "/tmp/df-$host.txt" 2>&1 &
done
wait
head /tmp/df-*.txt
```

## Copy between hosts

GyShell does the copy itself, files and folders, and goes on when your call ends. A folder at the end takes the copies
under their own names. For a single source the last word can also be a new name:

```bash
gyll file mkdir -t db /tmp/app-copy
gyll file copy -t web /tmp/app/app.conf /tmp/app/src --to db /tmp/app-copy/
gyll file copy -t web /tmp/app/app.conf --to db /tmp/app-copy/app.conf.web
gyll exec -t db -- 'ls /tmp/app-copy && rm -r /tmp/app-copy'
```

End a folder with a slash, so that a missing one is an error and not a new name. A file that is there already is not
replaced: the copy is refused unless you add `--overwrite`.

With a local tab as one side it copies between the computer that GyShell runs on and a host.

## A lost connection

A tab that shows as disconnected keeps its text, but its shell is gone:

```bash
gyll reconnect -t web
```

The new shell starts in the home directory, without your variables and without what ran there. Programs that must survive a
lost connection belong into `tmux` or a service on the host.

If the message says that only the user may decide, for example because the host's key has changed, stop and tell the user.
Do not try to get around it.

## Another GyShell

`GYSHELL_URL=ws://host:port` names another GyShell, `GYSHELL_TOKEN` its access token. Put them in front of every call: an
`export` is gone in your next bash call, and gyll then talks to the default GyShell without a warning. The first line of
`gyll status` shows which one you have. For another than the default one, errors and the messages of calls that list, open
or change something begin with its address: `gyll: [ws://host:port] ...`.
