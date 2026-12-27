# Commands: waiting, long output, history

## A long build

Start it, do something else, come back. `--wait 0` returns at once:

```bash
gyll exec -t web --intent 'Build the app' --wait 0 -- 'cd /tmp/app && make slow'   # exit code 124
```

stderr names the command's id. This waits for it and ends with the build's exit code:

```bash
gyll wait <command-id>
```

`gyll wait` waits 50 seconds and can be repeated. Your bash tool may stop a call that takes longer. If it allows more, say
so: `--wait 600`. A call that is cut off does no harm: the command goes on in the tab.

`gyll wait -t web` waits for the command that runs in that tab, if you lost the id.

## Long output

gyll prints 16 KB: the beginning, a marker line, and the end. stderr names the command that reads what is missing.

```bash
gyll exec -t web -- 'seq 1 30000'
```

```bash
gyll output <command-id> --from-line 2000 --lines 5
gyll output <command-id> --tail 3
```

To search in all of it, let gyll print everything into a pipe on your side:

```bash
gyll output <command-id> --full | grep -c 7
```

Use `--full` with `exec` as well when another program reads the output. Without it, a long output is shortened:

```bash
gyll exec -t web --full -- 'cat /tmp/app/data.json' | python3 -c 'import json,sys; print(json.load(sys.stdin)["version"])'
```

GyShell keeps the output for you: never run a command again only to see its output once more.

## What ran before

```bash
gyll history -t web --limit 5
```

Each line: id, exit code, start, duration, who started it, command. With an id, `gyll output` and `gyll wait` work long
after the end, also when the tab is closed.

## Stop a command

```bash
gyll exec -t web --wait 1 -- 'sleep 300'   # exit code 124
```

```bash
gyll interrupt -t web
```

`interrupt` presses Ctrl+C, prints what the command wrote after that, and returns when the tab is free. Do it only for
commands you started.

## How arguments arrive

- One quoted word after `--` is shell code for the tab: `-- 'cd /tmp && ls *.log'`.
- Several words reach the program exactly as your shell split them: `-- grep -n 'a b' notes.txt`.
- No `--`: the script comes from stdin. This is the safest way for everything that is not short.
