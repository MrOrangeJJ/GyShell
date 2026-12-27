# Prompts, editors, pagers, REPLs

First try to avoid them: `-y`, `--no-input`, `git --no-pager`, `ssh -o BatchMode=yes`, `DEBIAN_FRONTEND=noninteractive`.
In a tab you opened yourself you can turn pagers off once:

```bash
gyll exec -t web -- 'export PAGER=cat GIT_PAGER=cat'
```

## Answer a question

When a silent command looks as if it asks something, `exec` returns early with 124 and says what it sees:

```bash
gyll exec -t web -- 'printf "Continue? [y/N] "; read a; echo "answer: $a"'   # exit code 124
```

```bash
gyll send -t web y Enter
```

`send` types text and presses keys, then prints what the program answered and, on stderr, the next question it waits at or
the exit code it ended with. If it only works on, go on with `gyll wait`. `send` itself ends with 0 in all these cases,
because the keys were sent; for a script, `--json` has `state` and `exitCode`. `Enter` submits the text, and every line
break inside a text does the same, so give one line at a time. Several texts and keys may follow each other:
`gyll send -t web 'my text' Tab other Enter`.

Keys as in tmux: `Enter Tab BTab Escape Space Backspace Delete Up Down Left Right Home End PageUp PageDown F1`..`F12`, `C-c`
for Ctrl+C, `M-x` for Alt+x. A word that names a key is pressed; `--literal` types it.

Never type a password that the user did not give you for this. Ask them to type it into the tab themselves: they see it.

## Full-screen programs

```bash
gyll exec -t web -- 'less /tmp/app/big.log'   # exit code 124
```

```bash
gyll send -t web PageDown
gyll send -t web q
```

For these, `send` prints the whole screen. `gyll screen -t web` prints it again.

Do not edit files in vim or nano this way. `gyll file edit` does it in one step.

## A REPL or a debugger

```bash
gyll exec -t web --until '^>>> ' -- 'python3 -q'
```

```bash
gyll send -t web 'print(6 * 7)' Enter
gyll send -t web C-d
```

For more than a few lines, a script is simpler: write it with `gyll file write` and run it.
