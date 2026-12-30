# Messages and what to do

Every message on stderr that starts with `gyll:` is from gyll. Most name the next command: run that one.

| message | what to do |
| --- | --- |
| `No GyShell answers at ...` | The app is not running, its gateway is off, or the address is wrong. Ask the user. Do not try other addresses by yourself. |
| `... needs an access token` | Ask the user for one and set it as `GYSHELL_TOKEN`. |
| `GYSHELL_URL is set but empty` | A script lost the address. Find out which GyShell was meant; do not just unset it. |
| `The connection ... was lost, after ... had been sent` (125) | It may have been done. Run the command that the message names to see it, before you repeat anything. |
| `The connection ... was lost` | Nothing was changed. Go on with the command that is named. |
| `This GyShell is older than this gyll` | The user has to update GyShell. |
| `Which tab?`, `No open tab has the id or title ...` | Take an id or a title from the list in the message. |
| `The tab ... is busy` | Wait with the command in the message, or `gyll open` another tab. |
| `Text that nobody has sent yet stands at the prompt` | The user is typing there. Use a tab of your own. If you typed it: `gyll send -t <tab> C-c` discards it. |
| `The tab ... is disconnected` | `gyll reconnect -t <tab>`, then go to your directory again. |
| `still running in ..., started 50s ago` (124) | Go on waiting with the printed command. Do not start it again. |
| `the command in ... seems to wait for input` (124) | `gyll send -t <tab> <answer> Enter`. If it only prints slowly, go on waiting. |
| `a full-screen program is open` (124) | `gyll send -t <tab> q`. Next time use `--no-pager` or pipe it into `cat`. |
| `the command ended before any line matched` | The program is gone. Its output, above the message, says why. |
| `the outcome in ... is unknown` (125) | The tab closed or the connection broke while it ran. Check what the command did before you repeat it. |
| `it ran in a subshell` | Only a hint: `cd` and variables of that script did not stay. |
| `The old text fits the file from line 3 on, but not line 4` | The message shows both lines. Copy the file's line into the block, complete and with its spaces. |
| `The old text is not in the file` | Read the file again and copy the lines exactly. |
| `The old text is in the file 3 times` | Add the lines around it to the block, or use `--all`. |
| `Target path already exists` | `file copy` does not replace files. If it should: `--overwrite`. |
| `The block ... is ambiguous` | The text holds a line that looks like a marker. Use longer markers, as the message shows. |
| `... is not UTF-8 text` | gyll does not change it, because writing it back would damage it. Use a program on the host. |
| `the run was stopped` (125) | The user or a client stopped the agent. Ask before you go on. |
| `No command has the id ...` | `gyll history -t <tab>` lists the ones that are left. |
| `Nothing waits for the approval ...` | It was answered in the app, or two minutes have passed: then the command was refused. `gyll agent run -s <session-id> -- 'Run it again.'` asks anew. |

## Traps

- **The output is empty or odd, but the exit code is 0**: your own shell may have taken `$...`, `*` or `>` out of the
  command. Quote it, or use a heredoc with `<<'EOF'`.
- **`gyll: command not found`**: you have this skill, but the user has not installed the command. On macOS and with the
  Linux AppImage they do that in GyShell: Settings → General → Install Command. On Windows it comes with the installer, not
  with the portable version; an agent that ran already has to be started again.
- **`command not found` for a tool that is there**: the tab has another PATH than a login shell. Look with
  `gyll exec -t <tab> -- 'echo $PATH'`.
- **A path like `/srv/app` turns into `C:/Program Files/Git/srv/app`** (Git Bash on Windows): put `MSYS_NO_PATHCONV=1` in
  front of the command.
- **A tab says `no exec here`**: its shell is not bash, zsh or PowerShell. Use `gyll send` and `gyll screen` there, or open a
  tab with another shell.
