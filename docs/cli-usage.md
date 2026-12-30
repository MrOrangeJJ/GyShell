# Command CLI (`gyll`)

## English

`gyll` lets other agents (Claude Code, Codex, Cursor and so on) use a running GyShell through their bash tool. They run
commands in its terminal tabs, local and SSH, edit files on the hosts behind them, answer interactive programs, and give
tasks to GyShell's own agent. The user sees the commands and their output in the tabs; changes made with `gyll file` are
not shown there.

```bash
gyll status                                     # where am I: tabs, connections, open approvals
gyll open web --title work                      # a tab of the saved connection "web"
gyll exec -t work -- 'cd /srv/app && make test' # output on stdout, exit code of the command
gyll file edit -t work /srv/app/app.conf --old 'port = 80' --new 'port = 8080'
gyll agent run -- 'On the tab "work": find out why nginx does not start. Change nothing.'
```

### Teach your agent

`gyll` carries the skill that explains it to an agent, in the version that fits:

```bash
gyll skill install                          # writes ~/.agents/skills/gyll
gyll skill install --dir ~/.claude/skills   # another skills folder; writes gyll/ in it
gyll guide                                  # the same text on stdout, topic by topic
```

Codex and many other agents share `~/.agents/skills`. Claude Code reads only its own folder, `~/.claude/skills`. The command
also removes the older `gyll-gyshell-control` skill from the same folder, because its commands no longer exist.

In the desktop app, **Settings → General → gyll Skill for Agents** installs the skill in `~/.agents/skills` with one click,
updates it, and shows its version. After an update, GyShell asks by itself when it brings a newer skill, and while there is
none yet. The skill has a version of its own (`metadata.version` in its `SKILL.md`): once it is installed, an update of
GyShell that does not change it asks nothing. A copy in another folder is yours to update.

GyShell's own agent reads `~/.agents/skills` too, but this skill is off for it (**Settings → Skills**): it has the tabs
itself, and commands it ran with `gyll` would not go through its command policy.

### Commands

`gyll help` is one screen, `gyll help <command>` is complete.

| Command | Does |
| --- | --- |
| `status` | version, address, host and data folder of the GyShell; tabs with state, directory and what runs in them; saved connections; sessions at work; open approvals |
| `open [<connection>]`, `close`, `reconnect` | tabs. `open` returns when the tab takes commands and prints its id |
| `exec -t <tab> -- <command>` | runs a command, or a script of several lines from stdin |
| `wait`, `output`, `interrupt`, `history` | go on waiting, read (the rest of) an output, press Ctrl+C, list the commands of a tab |
| `send`, `screen` | type text and press keys, read the rendered screen, optionally after waiting for a text or for silence |
| `file read, write, edit, ls, stat, mkdir, mv, rm` | files on the tab's machine |
| `file put, get, copy, wait` | copies between this machine and a tab's, and between two tabs' machines |
| `agent run, wait, stop` | gives GyShell's agent a task and prints its final reply |
| `agent approvals, approve, deny` | the commands the agent asks for |
| `agent sessions, transcript, rename, delete` | the agent's chat sessions |
| `config profile, skill, tool, memory, policy, settings, agent-setting` | how GyShell and its agent are set up |
| `rpc <method> ['<json>']` | any gateway method, for what has no command |
| `guide`, `skill install`, `help`, `--version` | work without a running GyShell |

Models get images (`agent run --image <file>`) only when every model of the active profile has **Accepts Images** on.

### Contract

- **stdout holds the result and nothing else**, so `gyll exec -t web --full -- cat x.json | jq .` works. State, what was
  left out and the next step go to stderr, in lines that start with `gyll:`.
- **Exit codes.** `exec` and `wait` end with the exit code of the command. `124`: not finished, it goes on running. `125`:
  gyll could not do it, or the outcome is unknown. Every other command ends with `0`, `124` or `125`. `send` ends with `0`
  once the keys are sent, also while the command they went to still runs; `state` in its JSON tells.
- **`--json`** prints one JSON document on stdout, for errors as well: `{"ok":false,"error":{"code","message","hint"}}`.
- **Waiting.** A call waits 50 seconds unless `--wait <seconds>` says otherwise. gyll never ends a command by leaving: a
  call that ran out of time, was cut off or was killed leaves it running, and stderr names the command that goes on
  waiting. `--until <regex>` ends the wait with 0 when a line of the output matches; when the command ends well without
  such a line, the exit code is 125.
- **Long output** is shortened to 16 KB, beginning and end, with a marker line in between and the command that reads the
  rest on stderr. `--full` prints all of it. GyShell keeps the output of the newest commands of a tab, also after a
  restart; that of a closed tab until GyShell ends.
- **Files that exist already** are replaced by `file write`, `put` and `get`. `file copy` refuses unless `--overwrite` is
  given, `file mv` always. A replaced file keeps its mode. A new one has the mode of its source, as with `cp`; from
  `file write` it is a plain file.
- **`agent run`** ends with `0` when the agent has replied. stderr and `activity` in the JSON say how many commands it ran
  and how many files it changed, because a reply can claim what was not done.
- **Tabs** are named by id or title, first exactly, then in any letter case. A tab is never guessed. Ids are not used
  again. `status` names the saved connection a tab belongs to (`connection` in the JSON), because several can have one
  address. It says nothing where that is not certain, for example after the connection was changed.
- **`by: "external"`**, "a gyll client": GyShell cannot tell which program used gyll. It need not be the one that asks.
- **State.** Directory and variables stay in the tab, as when typing. A script that contains `exit`, `exec` or `set -e`
  runs in a subshell so that it cannot end the tab's shell; stderr says so.
- `exec` works with bash, zsh and PowerShell. Tabs with another shell can be used with `send` and `screen`.

### Connection

The desktop app or [`gybackend`](./gybackend-usage.md) must be running with its WebSocket gateway on, in the same version
as `gyll` or a newer one.

- `--url`, or `GYSHELL_URL` (also `GYSHELL_WS_URL`), or the port alone in `GYSHELL_WS_PORT` / `GYBACKEND_WS_PORT`. The
  default is `ws://127.0.0.1:17888`. A variable that is set but empty is an error and not the default: it usually comes
  from a script that lost the address.
- `GYSHELL_TOKEN` holds the access token. `--token` works too, but other processes can see it.
- `--timeout <seconds>` is for one answer, waiting not counted (default 15).

When the address is not the default one, errors and the commands that list, open or change something name it in front of
their first line on stderr: `gyll: [ws://host:port] ...`. `exec`, `wait`, `output`, `send`, `screen` and `history` do not;
`--json` always has it as `gyshell`.

### Trust and privacy

- **What gyll runs is trusted like typing in the terminal.** GyShell's command policy (`config policy`) and its approvals
  are for its own agent; they do not check `exec` or `send`. `config policy list` shows the mode as well, which decides
  about commands on none of the lists. An agent with `gyll` can do what the user can do in these
  tabs. Restrict it in the agent that uses gyll, for example with a rule for `gyll exec`.
- `status` and `screen` say when text stands at a prompt that was typed and not sent. `exec` refuses such a tab: the shell
  would run that text together with the command.
- `status` and `agent sessions` show titles, cut to 60 characters, and never message previews. `agent transcript` reads
  one named session.
- Passwords, keys and tokens are shown as `[REDACTED]` in `config` and `rpc`. `--include-secrets` prints them. JSON that
  still contains `[REDACTED]` is refused by `config settings set` and `config settings models`.
- When the key of an SSH host has changed, gyll says so and says that only the user may decide. How to forget the old key is
  shown in the app only.

### Changing models

`config settings set` merges a partial object into the settings, without `models` and the gateway. Models change one step at
a time:

```bash
gyll config settings models '{"type":"setActiveProfile","id":"<profile-id>"}'
gyll config settings models < change.json
```

A change is `upsertModel` (with `"model"`), `removeModel`, `upsertProfile` (with `"profile"`), `removeProfile`,
`setActiveProfile` (each with `"id"`) or `setProfileEffort` (with `"profileId"`, `"role"`, `"effort"`). `upsertModel` and
`upsertProfile` replace the whole entry with that `id`: start from `config settings get models --include-secrets` and send
the change on stdin. A saved profile keeps its efforts; `config profile effort <level>` changes them.

### Installation

- macOS: the app contains `Contents/Resources/cli/bin/gyll`. Move GyShell to an Applications folder and accept the
  first-run prompt, or click **Settings → General → Install Command** (also **GyShell → Install 'gyll' Command…** in the
  menu bar). This links `/usr/local/bin/gyll` to the binary in the
  app and edits no shell profile. The same menu repairs or removes the link.
- Windows Setup: installs `resources\cli\bin\gyll.exe` and adds that folder to the user's PATH; uninstalling removes that
  entry only. Start a new terminal or agent process afterwards. In Git Bash, put `MSYS_NO_PATHCONV=1` in front of commands
  with paths of a Unix host, or Git Bash rewrites them; gyll refuses a rewritten path.
- Windows Portable: does not change PATH. Use the Setup installer for a global `gyll`.
- Linux deb/rpm/pacman: the package owns `/usr/bin/gyll`.
- Linux AppImage/unpacked: the app offers to copy its CLI to `~/.local/bin/gyll`, at the first start and in **Settings →
  General**, and says what to add to PATH if needed. A copy is only ever replaced by a newer one.

Local terminals of an installed GyShell have `gyll` first in their PATH. The command needs no Node.js.

From the repository:

```bash
npm run build:cli
npm --silent run cli -- status
```

## 中文

`gyll` 让其他 agent（Claude Code、Codex、Cursor 等）通过自己的 bash 工具使用正在运行的 GyShell：在它的终端标签页（本地和
SSH）里执行命令、修改远程主机上的文件、应答交互式程序，以及把任务交给 GyShell 自己的 agent。用户在标签页里能看到命令和输出；用 `gyll file`
做的修改不会显示。

```bash
gyll status                                     # 先看这里：标签页、连接、待审批
gyll open web --title work                      # 用已保存的连接 "web" 打开标签页
gyll exec -t work -- 'cd /srv/app && make test' # stdout 是输出，退出码就是命令的退出码
gyll file edit -t work /srv/app/app.conf --old 'port = 80' --new 'port = 8080'
gyll agent run -- '在标签页 "work" 里查明 nginx 为什么起不来，不要改动任何东西。'
```

### 让你的 agent 学会使用

`gyll` 内置了与自身版本一致的 skill：

```bash
gyll skill install                          # 写入 ~/.agents/skills/gyll
gyll skill install --dir ~/.claude/skills   # 写入其他 skills 目录下的 gyll/
gyll guide                                  # 直接输出同样的内容，可按主题查看
```

`~/.agents/skills` 是 Codex 等许多 agent 共用的目录；Claude Code 只读取它自己的 `~/.claude/skills`。该命令会同时删除同一目录
下旧的 `gyll-gyshell-control`（其中的命令已不存在）。

在桌面端，**设置 → 通用 → 供其他 Agent 使用的 gyll 技能** 可以一键把技能安装到 `~/.agents/skills`、更新它，并显示它的
版本。升级后，如果带来了新的技能，或者还没有安装过，GyShell 会主动询问。技能有自己的版本号（`SKILL.md` 中的
`metadata.version`）：装好之后，没有改动技能的升级不会询问。放在其他目录中的副本需要你自己更新。

GyShell 自己的 agent 也会读取 `~/.agents/skills`，但这个技能对它默认关闭（**设置 → 技能**）：它本来就能直接使用标签页，
而用 `gyll` 执行的命令不会经过它的命令策略。

### 命令

`gyll help` 只有一屏，`gyll help <命令>` 是完整说明。

| 命令 | 作用 |
| --- | --- |
| `status` | GyShell 的版本、地址、主机和数据目录；标签页的状态、目录和正在运行的命令；已保存的连接；正在工作的会话；待审批 |
| `open [<连接>]`、`close`、`reconnect` | 标签页。`open` 在标签页可以接受命令时返回，并输出它的 id |
| `exec -t <标签页> -- <命令>` | 执行命令，或从 stdin 读取多行脚本 |
| `wait`、`output`、`interrupt`、`history` | 继续等待、读取（剩余）输出、按 Ctrl+C、列出标签页的历史命令 |
| `send`、`screen` | 输入文字和按键；读取渲染后的屏幕，可等待某段文字出现或输出静止 |
| `file read、write、edit、ls、stat、mkdir、mv、rm` | 标签页所在机器上的文件 |
| `file put、get、copy、wait` | 本机与标签页机器之间、两个标签页机器之间的复制 |
| `agent run、wait、stop` | 把任务交给 GyShell 的 agent，输出最终回复 |
| `agent approvals、approve、deny` | agent 请求批准的命令 |
| `agent sessions、transcript、rename、delete` | agent 的对话会话 |
| `config profile、skill、tool、memory、policy、settings、agent-setting` | GyShell 及其 agent 的配置 |
| `rpc <方法> ['<json>']` | 直接调用网关方法，用于没有对应命令的情况 |
| `guide`、`skill install`、`help`、`--version` | 不需要 GyShell 正在运行 |

只有当前配置（Profile）中所有模型都开启 **接受图片** 时，`agent run --image <文件>` 的图片才会发送给模型。

### 约定

- **stdout 只有结果**，因此 `gyll exec -t web --full -- cat x.json | jq .` 可以直接使用。状态、省略说明和下一步写到 stderr，
  每行以 `gyll:` 开头。
- **退出码**：`exec` 和 `wait` 返回命令自身的退出码；`124` 表示尚未结束、仍在运行；`125` 表示 gyll 未能完成或结果未知。
  其他命令只返回 `0`、`124` 或 `125`。`send` 在按键发出后即返回 `0`，即使接收按键的命令仍在运行；JSON 中的 `state` 会说明。
- **`--json`** 在 stdout 输出一个 JSON 文档，出错时也是：`{"ok":false,"error":{"code","message","hint"}}`。
- **等待**：默认等待 50 秒，可用 `--wait <秒>` 调整。gyll 离开从不会结束命令：超时、被截断或被杀死后命令仍在运行，stderr
  会给出继续等待的命令。`--until <正则>` 在某行输出匹配时以 0 结束等待；如果命令正常结束却没有出现匹配的行，退出码为 125。
- **长输出** 缩短为 16 KB（开头和结尾），中间有一行标记，stderr 给出读取其余部分的命令；`--full` 输出全部。GyShell 会保留
  标签页最近命令的输出，重启后仍在；已关闭标签页的输出保留到 GyShell 退出。
- **已存在的文件** 会被 `file write`、`put` 和 `get` 替换；`file copy` 会拒绝，除非加上 `--overwrite`；`file mv` 总是拒绝。
  被替换的文件保留原权限；新文件沿用源文件的权限（与 `cp` 相同），`file write` 新建的是普通文件。
- **`agent run`** 在 agent 给出回复时以 `0` 退出。stderr 和 JSON 中的 `activity` 会说明它执行了多少条命令、修改了多少个文件，因为
  回复可能声称做了并未做的事。
- **标签页** 用 id 或标题指定，先精确匹配，再忽略大小写匹配，从不猜测。id 不会被重复使用。`status` 会写明标签页所属的已保存连接
  （JSON 中为 `connection`），因为多个连接可能使用同一地址；无法确定时（例如该连接已被修改）则不写。
- **`by: "external"`**（"a gyll client"）：GyShell 无法知道是哪个程序使用了 gyll，不一定是当前提问的这个。
- **状态**：目录和变量保留在标签页中，与手动输入一样。包含 `exit`、`exec` 或 `set -e` 的脚本在子 shell 中运行，以免结束标签页
  的 shell，stderr 会说明。
- `exec` 支持 bash、zsh 和 PowerShell。其他 shell 的标签页可以使用 `send` 和 `screen`。

### 连接

桌面端或 [`gybackend`](./gybackend-usage.md) 必须正在运行并开启 WebSocket 网关，版本与 `gyll` 相同或更新。

- 地址：`--url`，或 `GYSHELL_URL`（也可用 `GYSHELL_WS_URL`），或只用 `GYSHELL_WS_PORT` / `GYBACKEND_WS_PORT` 指定端口。默认为
  `ws://127.0.0.1:17888`。变量已设置但为空会报错，而不是使用默认地址：这通常说明脚本丢失了地址。
- `GYSHELL_TOKEN` 是访问令牌。也可以用 `--token`，但其他进程能看到它。
- `--timeout <秒>` 是单次应答的时限，不含等待时间（默认 15）。

地址不是默认地址时，错误信息以及列出、打开或修改内容的命令会在 stderr 第一行开头写明地址：`gyll: [ws://host:port] ...`。
`exec`、`wait`、`output`、`send`、`screen` 和 `history` 不写；`--json` 中始终有 `gyshell` 字段。

### 信任与隐私

- **gyll 执行的内容等同于用户在终端里输入。** GyShell 的命令策略（`config policy`）和审批只针对它自己的 agent，不检查 `exec`
  或 `send`。`config policy list` 也会显示策略模式，它决定不在任何列表中的命令如何处理。拥有 `gyll` 的 agent 能做用户在这些标签页里能做的一切；如需限制，请在使用 gyll 的 agent 一侧设置，例如为
  `gyll exec` 添加规则。
- 提示符后有已输入但未发送的文字时，`status` 和 `screen` 会说明；`exec` 会拒绝这样的标签页，否则 shell 会把这段文字和命令
  一起执行。
- `status` 和 `agent sessions` 只显示标题（截断到 60 个字符），从不显示消息预览。`agent transcript` 只读取指定的一个会话。
- `config` 和 `rpc` 中的密码、密钥和令牌显示为 `[REDACTED]`，`--include-secrets` 才会输出原值。仍包含 `[REDACTED]` 的 JSON 会被
  `config settings set` 和 `config settings models` 拒绝。
- SSH 主机密钥发生变化时，gyll 会说明情况并指出只有用户可以决定；如何清除旧密钥只在应用内显示。

### 修改模型

`config settings set` 把部分对象合并到设置中，不包括 `models` 和网关。模型每次修改一项：

```bash
gyll config settings models '{"type":"setActiveProfile","id":"<profile-id>"}'
gyll config settings models < change.json
```

可用的变更：`upsertModel`（带 `"model"`）、`removeModel`、`upsertProfile`（带 `"profile"`）、`removeProfile`、`setActiveProfile`
（均带 `"id"`）和 `setProfileEffort`（带 `"profileId"`、`"role"`、`"effort"`）。`upsertModel` 与 `upsertProfile` 会整体替换同 `id`
的条目，请基于 `config settings get models --include-secrets` 的输出修改，并通过 stdin 提交。已保存的配置会保留其强度，用
`config profile effort <强度>` 修改。

### 安装

- macOS：应用内置 `Contents/Resources/cli/bin/gyll`。把 GyShell 移入 Applications 目录，接受首次启动提示，或点击
  **设置 → 通用 → 安装命令**（菜单栏中的 **GyShell → Install 'gyll' Command…** 也可以）。它只创建 `/usr/local/bin/gyll` 链接，不修改 shell profile；同一菜单可修复或移除。
- Windows Setup：安装 `resources\cli\bin\gyll.exe` 并把该目录加入用户 PATH，卸载时只删除这一项。安装后请重新启动终端或
  agent 进程。在 Git Bash 中，带 Unix 主机路径的命令前请加 `MSYS_NO_PATHCONV=1`，否则路径会被改写；gyll 会拒绝被改写的路径。
- Windows Portable：不修改 PATH。需要全局 `gyll` 时请使用 Setup 安装包。
- Linux deb/rpm/pacman：由安装包提供 `/usr/bin/gyll`。
- Linux AppImage/unpacked：应用会在首次启动时询问是否把 CLI 复制到 `~/.local/bin/gyll`，也可以之后在 **设置 → 通用** 中安装，需要时提示应加入 PATH 的目录。已有副本只会被更新的
  版本替换。

已安装的 GyShell 的本地终端会把 `gyll` 放在 PATH 首位。该命令不需要 Node.js。

在仓库中：

```bash
npm run build:cli
npm --silent run cli -- status
```
