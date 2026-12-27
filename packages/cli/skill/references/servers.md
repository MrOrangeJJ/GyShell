# Servers and other programs that keep running

Give a server its own tab. It stays there when your call ends, and the user sees its log.

## Start it and wait until it is ready

`--until` ends the wait, with exit code 0, as soon as a line of the program's own output matches. The program goes on:

```bash
gyll open web --title server
gyll exec -t server --until 'Serving HTTP' -- 'cd /tmp/app && python3 -m http.server 8123 --bind 127.0.0.1'
```

If the program ends before that, the exit code is never 0: you get the program's own, or 125 when it ended without an
error but also without the line. The pattern is a JavaScript regular expression, matched line by line. Exit code 124: not
ready yet, still running; go on with the `gyll wait ... --until ...` that was printed.

Then ask the server something, from another tab. Many programs print their line before they really listen, some print
nothing at all, and only an answer proves that it works:

```bash
gyll exec -t web -- 'curl -sS --retry 10 --retry-connrefused --retry-delay 1 -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8123/'
```

## Look at its log

The server's tab is busy, so ask for its output instead of running a command there:

```bash
gyll output -t server --tail 5
```

stderr says how long it has been running.

## Restart it

`interrupt` returns 0 as soon as the tab is free. The same tab then starts the server again, in the directory it had:

```bash
gyll interrupt -t server &&
  gyll exec -t server --until 'Serving HTTP' -- 'cd /tmp/app && python3 -m http.server 8123 --bind 127.0.0.1'
```

124 from `interrupt` means that the program ignores Ctrl+C and still runs. stderr says what else you can do. Restart only a
server that you started, or that the user told you to restart.

## Stop it

```bash
gyll interrupt -t server
gyll close -t server
```

Leave it running if the user wants it, and tell them the title of the tab.

## Without a tab

A process started with `nohup ... &` also survives, but nobody sees it. Do that only if the user asks for it:

```bash
gyll exec -t web -- 'cd /tmp/app && (nohup sleep 2 > sleep.log 2>&1 &) ; echo started'
```
