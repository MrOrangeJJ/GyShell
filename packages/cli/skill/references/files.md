# Files on a tab's machine

All `gyll file` commands work the same on local and SSH tabs, also while a command runs in the tab. Paths are those of the
tab's machine. A relative path starts in the tab's current directory, so prefer absolute ones.

## Read

```bash
gyll file read -t web /tmp/app/app.conf
gyll file read -t web /tmp/app/big.log --from-line 500 --lines 5
gyll file ls -t web /tmp/app
gyll file stat -t web /tmp/app/app.conf
```

`stat` ends with 125 when the path does not exist. To search, use the host's own tools:

```bash
gyll exec -t web -- 'grep -rn "port" /tmp/app --include="*.conf"'
```

## Change a part of a file

Give the old and the new lines in a block. Blocks match whole lines: every line must be complete and exactly as in the
file, spaces included, and the lines must occur once. Several blocks are applied together or not at all. gyll prints the
diff.

```bash
gyll file edit -t web /tmp/app/app.conf <<'EOF'
<<<<<<< SEARCH
port = 80
=======
port = 8080
>>>>>>> REPLACE
<<<<<<< SEARCH
debug = true
=======
>>>>>>> REPLACE
EOF
```

The second block deletes its line. To insert a line, repeat the one next to it:

```bash
gyll file edit -t web /tmp/app/app.conf <<'EOF'
<<<<<<< SEARCH
port = 8080
=======
port = 8080
workers = 4
>>>>>>> REPLACE
EOF
```

The three markers of a block have the same length. Only when **the lines in your block** hold a line of exactly 7 `=`, `<`
or `>` themselves (a Markdown heading, a merge conflict), use longer markers, ten characters each. What stands elsewhere in
the file does not matter. gyll refuses a block that can be read in two ways.

For a short text inside a line there are flags. `--all` replaces every occurrence:

```bash
gyll file edit -t web /tmp/app/app.conf --old 'localhost' --new '127.0.0.1' --all
```

## Write a whole file

`write` takes the content from stdin, byte for byte. It replaces an existing file, so prefer `edit` there. The folder must exist:

```bash
gyll file mkdir -t web /tmp/app/notes
gyll file write -t web /tmp/app/notes/todo.md <<'EOF'
- check the "quotes" and $variables: they arrive as they are
EOF
```

A new file from `write` is a plain one, usually with mode 644; an existing one keeps its mode. To run it as a program:

```bash
gyll file write -t web /tmp/app/hello.sh <<'EOF'
#!/bin/sh
echo "hello from $(basename "$0")"
EOF
gyll exec -t web -- 'chmod +x /tmp/app/hello.sh && /tmp/app/hello.sh'
```

## Move, delete

```bash
gyll file mv -t web /tmp/app/notes/todo.md /tmp/app/notes/done.md
gyll file rm -t web /tmp/app/notes -r
```

## Between your machine and the tab's

`put` and `get` copy one file of any kind; "local" is the machine your bash tool runs on. At the target, a folder or a
trailing slash keeps the file's name; anything else is the new name.

```bash
echo hello > /tmp/hello.txt
gyll file put -t web /tmp/hello.txt /tmp/app/
gyll file get -t web /tmp/app/hello.txt /tmp/hello-back.txt
cat /tmp/hello-back.txt
```

Pack a folder first:

```bash
mkdir -p /tmp/site && echo '<h1>hi</h1>' > /tmp/site/index.html
tar czf /tmp/site.tgz -C /tmp site
gyll file put -t web /tmp/site.tgz /tmp/app/site.tgz
gyll exec -t web -- 'cd /tmp/app && tar xzf site.tgz && ls site'
```

From one host to another: `gyll guide hosts`.

**What happens to a file that is there already:** `write`, `put` and `get` replace it (and say so). `copy` and `mv` refuse;
`copy` replaces it with `--overwrite`.

**Rights:** a file that is replaced keeps its mode; a new one from `copy`, `put` or `get` has the mode of its source, as with
`cp`.

A transfer that is not done after 50 seconds ends with 124 and prints the command that goes on where it stopped.
