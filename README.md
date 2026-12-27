# <img src="./demo_imgs/icon.png" width="40" height="40" align="center" style="margin-right: 10px;"> GyShell

> [!WARNING]
> **Recommendation for newer, more capable models:** For current smarter models (for example, `gpt-6.2-xxx`, `claude opus 5-5`, and `gemini-4-xxx`), we recommend going to **Settings → Workflow** and disabling every switch except **First-Turn Thinking Model** and **Repetition Loop Guard**. Testing shows that newer models no longer need the other mechanisms as auxiliary constraints; leaving them enabled may slow task completion and can even reduce result quality.

> **The AI-Native Terminal that thinks, executes, and collaborates with you.**

[![License](https://img.shields.io/badge/License-CC%20BY--NC%204.0-lightgrey.svg)](https://creativecommons.org/licenses/by-nc/4.0/)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-blue)](#platforms)
[![Shell](https://img.shields.io/badge/Shell-Zsh%20%7C%20Bash%20%7C%20PowerShell-orange)](#key-capabilities)

English README | [中文 README](./README.zh-CN.md)  
Latest release notes: [`changelogs/v3.1.0.md`](./changelogs/v3.1.0.md)

> [!IMPORTANT]
> 🚀 **v3.1.0 headline feature: Cite.** Select text in the chat or in a terminal and choose **Cite**, or cite whole commands with their output. Each cite becomes a quotation badge in the message you are writing, and the Agent receives the exact text, along with which terminal tab it came from and how the command ended.

> [!TIP]
> **Try it:** select part of a reply, right-click, and choose **Cite**. In a terminal, select some output and click the **Cite** bar that appears below it; in the Block view, drag across several commands and choose **Cite All Commands**. Updating from v2.x or earlier? Read the v3.0.0 upgrade note below. **[Read the v3.1.0 release notes ->](./changelogs/v3.1.0.md)**

If you have any suggestions or questions, please feel free to submit them in [GitHub Discussions](https://github.com/MrOrangeJJ/GyShell/discussions).

Usage guides:
[`gyll` CLI tutorial](./docs/cli-usage.md) ·
[Mobile-web guide](./docs/mobile-web-usage.md) ·
[GyBackend guide](./docs/gybackend-usage.md)

> [!WARNING]
> **Active Development**: GyShell evolves quickly. If a version introduces history compatibility breaks, it will be called out explicitly in release notes.

> [!CAUTION]
> **v3.0.0 upgrade note** (updating from v2.x or earlier; v3.1.0 adds no upgrade of its own): the first launch upgrades your conversation history and model settings once and shows the progress in the window (a 2.2 GB history takes about 46 seconds). GyShell keeps `gyshell-history.sqlite.backup-v1-….sqlite3` and `gyshell-backend-settings.backup-….json` next to the originals. The upgrade is one-way: keep these backups if you might go back to an older version. Profile efforts start at each model's default, and GyShell no longer sends a temperature of its own. See the [upgrade notes](./changelogs/v3.0.0.md#upgrade-notes).

> [!NOTE]
> **v1.4.0 upgrade note**: the first launch after upgrading from a pre-1.4.0 version may briefly block while GyShell migrates legacy JSON history into SQLite and writes timestamped backup files.

<p align="center">
  <img src="./demo_imgs/v3.0.0_workspace_dark.png" width="100%" alt="GyShell dark theme: the Agent fixes a failing test; the chat shows Copy and Branch on the finished answer and the effort switch under the input, while the read-only Block view lists every command">
</p>
<p align="center">
  <img src="./demo_imgs/v3.0.0_workspace_light.png" width="100%" alt="GyShell light theme: the same Agent run in the read-only Block view">
</p>
<p align="center">
  <video controls width="100%" src="https://github.com/user-attachments/assets/f9daf884-bda0-4a58-8a6d-934db0eddeb5"></video>
</p>

---

## Why GyShell Is Different

Most AI terminal tools either generate one-shot scripts, or run in isolated sandboxes detached from real shell workflows.

GyShell is built for **persistent execution in your real terminal runtime**:

- **Persistent execution loop**: observe output -> reason -> continue.
- **Human-in-the-loop by design**: intervene anytime without breaking flow.
- **Native model APIs with your choice of effort**: each model speaks OpenAI Chat Completions, OpenAI Responses, or Anthropic Messages, offers its own reasoning levels, and runs at the effort you pick from the chat.
- **Readable command history**: the read-only Block view shows every command as a labeled block, and Agent commands are titled by their intent.
- **Multi-tab orchestration**: compile, inspect logs, and run fixes in parallel tabs.
- **Global tab inventory**: scan, reopen, drag, close, and create terminal/chat tabs from a dedicated list panel.
- **Workspace persistence**: terminal tabs, panel layout, and saved layout slots can survive restarts and restore quickly.
- **Detachable multi-window workspace**: peel panels into sub-windows and move tabs or whole panels across windows.
- **Adaptive panel tab display**: keep full tab strips or switch to a compact selector for narrow panel headers.
- **Reusable Agent setting profiles**: save and reapply complete operating profiles for models, tools, policies, memory, and workflow flags.
- **Cite exactly what you mean**: quote part of a reply, terminal output, or whole commands into your message, and the Agent receives the exact text and where it came from.
- **Cross-chat context handoff**: reference previous conversations from the composer with `Pass Chat` mentions instead of manually copying history.
- **Integrated file management**: browse, edit, copy, and transfer files across local and SSH sessions without leaving the workspace.
- **Live resource visibility**: inspect CPU, memory, disks, network, processes, sockets, and GPU from local or SSH sessions.
- **OpenClawd-style remote conversation control**: keep the runtime core on your own computer and steer it from anywhere through chat.
- **Built-in mobile-web delivery**: desktop can publish the mobile-web companion directly over your LAN with copyable access links.
- **Cross-surface runtime model**: desktop, command CLI, and mobile-web share one gateway semantics.
- **Profile lock safety**: busy sessions pin active model profile for consistency.
- **Long-horizon context quality**: memory.md + compaction summaries + visible boundaries + deterministic fallback recovery keep long sessions understandable.
- **Tooling-native workflow**: skills, MCP servers, and built-in tools are runtime primitives.

### At a Glance

- **For shipping work**: not just planning, but iterative execution and correction.
- **For long-running tasks**: preserves session continuity and state across steps.
- **For real infrastructure**: shell, SSH, forwarding, file management, and multi-tab interactive terminal control.
- **For multi-device and agent flow**: desktop + command CLI + mobile-web with shared gateway semantics.
- **For multimodal workflows**: text and image inputs can be combined in one execution turn.

## v3.1.0 Key Highlights

- 🚀 **Cite from the chat**: right-click selected text in a reply, your own message, the reasoning, or agent activity and choose **Cite**. It goes into your message as a quotation badge, where your cursor was, and stays intact in drafts, the queue, rollbacks, and history.
- 🚀 **Cite from the terminal**: in Classic, select output and click **Cite**, or right-click a command's mark to **Cite Command**. In the Block view, a drag selects whole blocks: **Cite Command** for one, **Cite All Commands** for several, Cmd/Ctrl+C to copy them. The Agent learns the tab and each command's outcome, and can read the full output of commands it ran.
- **Clickable files and images in replies**: file links open at the right line in GyShell or in your default app (**Settings → General → Open Files With**; Cmd/Ctrl-click for the other), also on SSH tabs; right-click for Reveal in Finder, Show in Files Panel, or Copy Path. Images from your terminals show in the reply with copy and save; web images wait for a click by default (**Web Images in Chat**).
- **Find in chat, match by match**: highlights every match, including inside links and mentions, and steps through them; long histories are searched in the background.
- **Redesigned menus**: one design for every right-click and button menu, with icons, groups, and shortcuts; only the actions you can use are shown, and every menu works from the keyboard. GyShell's own menus replace the system Copy/Paste menu.
- **Smoother terminal sharing**: Agent commands finish as soon as the prompt returns, even after someone answered a question or pressed Ctrl+C, and unsent text at the prompt no longer blocks the Agent.
- **Requests identify as GyShell**: providers and remote MCP servers see `GyShell/3.1.0`, and every panel uses the slimmer Monitor-style scrollbar.

### From v3.0.0

- **A new model layer**: OpenAI Chat Completions, OpenAI Responses, or Anthropic Messages per model, with DeepSeek, Kimi, GLM, and OpenRouter reasoning dialects, per-model reasoning levels from Off to Max, Global and Composable profiles, and an effort switch in the chat. See the [v3.0.0 release notes](./changelogs/v3.0.0.md).

<p align="center">
  <img src="./demo_imgs/v3.0.0_live_block.png" width="100%" alt="A running Agent build streams its latest output inside its own block in the read-only Block view">
</p>
<p align="center">
  <img src="./demo_imgs/v3.0.0_model_settings.png" width="100%" alt="Settings → Model: one row per base model with endpoint, API, dialect and a reasoning ladder; Global and Composable profile cards with a per-role effort">
</p>

---

## Key Capabilities

### AI-Native Runtime

- Thinking-oriented execution for complex tasks.
- Context-aware responses from terminal state and selected resources.
- Supported, compatible tool calls—including read-only tools and commands targeting different machines—can execute safely in parallel to significantly accelerate Agent tasks.
- **Global** profiles (one model for every call) or **Composable** profiles (a model and an effort for each of the `Global`, `Action`, `Thinking`, and `Compaction` roles); a role without a model of its own uses the global model (Compaction first uses the Thinking model).
- Per-model reasoning levels (Off, Minimal, Low, Medium, High, Extra High, Max) with the value sent for each, a default, and optional display names; Anthropic levels may be thinking token budgets. The chat effort switch, the phone's effort select, and `gyll config profile effort` set the effort.
- Reusable Agent Setting profiles for model profile, security policy, tools, skills, memory, and experimental workflow flags, with automatic write-back while a profile is active.
- Silent Repetition Loop Guard stops and retries model responses whose text, reasoning, or tool calls start looping.
- Token-budget history compaction keeps long autonomous runs within the context limit even when no new user message arrives.
- Long-session context quality with dedicated compaction models, dynamic summaries, visible `[CTX COMPACTED]` boundary markers, efficient exit-only checkpoint serialization, and durable-frontier recovery for histories that still exceed the emergency context budget.
- SQLite-backed conversation history with automatic one-time migration from legacy JSON storage, and a backed-up, verified, resumable schema upgrade that shows its progress in the window.
- Guarded history writes: a rollback or delete that races another change is refused instead of cutting the chat, and branching waits for a stopped run to finish saving; exports leave out encrypted reasoning and raw provider errors and are written owner-only on macOS and Linux.
- AI-assisted terminal command drafting from recent tab context, with paste-before-run control.
- Background (nowait) commands automatically notify the agent on completion, so the agent can close the loop without polling.
- Terminal-targeting agent tools report runtime status and refuse stale operations on disconnected tabs until reconnect succeeds.
- Reference previous conversations with `Pass Chat` mentions; GyShell exports the selected chat as private local Markdown and tells the agent how to read it only when needed.
- **Cite** selected chat text, terminal output, or whole commands (one or several) into a message as quotation badges; the Agent receives the exact text in a quoted block with its source, terminal tab, and command outcome, treated as context rather than instructions.
- Replies link the files they mention and can show images: file links open at the right line in GyShell's editor or in the system's default app (also for files on SSH tabs), terminal images open in a viewer with copy and save, and web images load per **Web Images in Chat** (on click by default).
- Classic or Seamless chat activity display, with compact multi-level tool disclosure and accurate warning/failure severity in Seamless mode.
- Persistent memory injection via `memory.md`, scoped to the active Agent Setting profile when one is applied.
- Multimodal user input pipeline (text + images) for models with **Accepts Images** on; if any model of the profile is text-only, the profile sends text only.
- Per-model API choice: OpenAI Chat Completions (with DeepSeek, Kimi, GLM, and OpenRouter reasoning dialects, picked from the base URL or set by hand), OpenAI Responses (encrypted reasoning sent back only to the same model), and Anthropic Messages (signed thinking sent back, mid-chat system messages optional). With Anthropic Messages, chats on Anthropic and OpenRouter use prompt caching automatically.
- Validated per-model text, number, boolean, and JSON request-body overrides while runtime-owned fields remain protected; GyShell sends no temperature or top_p of its own, and saving a model sends no request.
- Streamed multi-tool calls are reconciled from raw response identities before planning so call IDs, indices, arguments, and results remain intact across execution and recovery, including automatic fallback for malformed empty tool-call finishes.
- Command tools expose explicit execution, capture, and presentation states, allowing the Agent to distinguish complete output from incomplete capture or a bounded display excerpt and continue reading retained results.
- Optional experimental agent tools, including asynchronous cross-machine file transfer between terminal tabs with progress polling.
- Optional experimental terminal lifecycle tools let the agent create tabs from saved Local/SSH connections and close tabs after explicit opt-in.

### Terminal + SSH + File Management

- Shell support: Zsh, Bash, PowerShell.
- **Two terminal views**: Classic keeps the native terminal, and the opt-in Block view shows each command as a read-only block with its exit status, duration, intent, and origin; typing happens in Classic. A running block streams its latest output in place, output that waits for input (such as an SSH password prompt) offers **Switch to Classic to answer**, and Command Draft works from either view.
- Terminal scrollbars share the app's slim themed scrollbar style on macOS, Windows, and Linux.
- Terminal right-click menu (Shift+right-click while **Right Click to Paste** is on) with Copy, Paste, Select All, and **Cite**; a **Cite** bar under a mouse selection; **Cite Command** on a command's mark; and in the Block view, drag across blocks to **Cite All Commands** or copy them.
- Classic view command marks and a **Find command** navigator with search, an issues filter, and running/Agent/user markers.
- **Save Terminal History** (on by default) keeps terminal output, activity, and Agent command records across app restarts, with a **Session Resumed** divider.
- Older Windows PowerShell environments now use more reliable sidecar-based command completion tracking for local and SSH sessions.
- Windows PTY output, cursor geometry, and panel refits stay synchronized during continuous output and resizing.
- SSH support: password/key auth, proxy chaining, bastion workflows; duplicate a saved connection to add a similar one quickly.
- SSH sessions use protocol keepalive to reduce silent idle disconnects.
- Port forwarding: local, remote, and dynamic SOCKS.
- Agent can coordinate **multiple SSH/local terminal tabs** in parallel during one task.
- Control-character operations for interactive terminal apps.
- Draft a command for the current terminal tab from recent visible output, then paste it back without auto-running it.
- Search within the active terminal buffer without leaving the panel.
- Terminal tab restoration after backend restart, plus lossless output catch-up for renderer remount/reconnect within the same backend runtime.
- Private shell initialization and Unix dispatcher traffic remain hidden, with stricter startup retries, prompt-bound input gating, and terminal output flow control across local and SSH sessions.
- Local terminal tabs auto-respawn their shell if it exits, so a local tab stays usable instead of going dead.
- Disconnected SSH tabs can be reconnected in place from the tab right-click menu using their saved connection config.
- **Integrated file browser panel**: browse, create, rename, delete, preview, sort, filter, and search files across local and SSH sessions.
- **Cross-session file transfer** (copy/move) with real-time progress, cancellation, adaptive SFTP tuning, and direct routing for large single files between compatible Unix SSH hosts.
- **Built-in file editor panel** for editing text files, plus inline preview of images (`png/jpg/gif/webp/bmp/ico/svg/avif`) and PDFs (with page navigation and zoom), all directly in the workspace.
- **File row right-click menu** with Open in GyShell / Open with Default App / Reveal in Finder, Copy / Cut / Rename / Delete, and **Copy Full Path(s)** to the system clipboard; double-clicking a file follows **Settings → General → Open Files With**.
- **Paste conflict resolution**: choose between **Overwrite** and **Keep Both** (auto-numbered names) when pasting into a folder with same-named items.

### Workspace + Monitoring

- Detach panels into dedicated sub-windows and move tabs or whole panels across windows; a detached window that reloads keeps its tabs, and one that closes returns them to the window they came from.
- Crashed or unresponsive windows reload automatically while sessions keep running; repeated failures fall back to safe mode.
- One GyShell per data folder: launching again brings the running window forward, and a data folder in use or an unreadable settings file stops startup with a dialog that explains what to do.
- Every finished assistant answer shows the copy button and **Branch from here**; Branch explains when a running chat or command makes it unavailable, and code-block copy buttons work while an answer streams.
- The chat list's recency order changes only when you send a message or roll back, so chats running side by side keep their places.
- Very long chat sessions load in bounded pages and render through a virtualized list.
- Use the global Tab List panel to scan terminal/chat inventory, rename chat sessions, restore unhosted tabs, drag tabs across layout targets, close tabs, and create new chat/local/SSH tabs without forcing a terminal panel to appear.
- Save up to three workspace layout slots and restore them from the rail.
- Optionally keep the computer awake while any chat session is running, with the system-sleep block released automatically when runs finish.
- Chat tabs show a running indicator while a session is busy, mirroring terminal tab runtime-state dots.
- Choose `Auto`, `Expanded`, or `Select` panel tab display modes based on how much header space your workspace has.
- `Ctrl/Cmd+F` opens a panel-local find bar in terminal, current chat, file browser, and file editor; in a chat it highlights each match and steps through them one by one.
- One menu design across the app: icons, grouped actions, shortcut hints, only the actions available right now, and full keyboard support.
- Open a resource monitor panel for local and SSH terminals from the workspace rail.
- Monitor panel surfaces CPU, memory, disk, network, process, socket, and GPU telemetry when available.
- **Details** opens a full-panel view of processes, CPU cores, interfaces, sockets, storage, or GPUs with sort, filter, and a resource switcher that fits any panel size; capped lists say what they cover, such as "Busiest 16 by CPU". Process lists work on Linux hosts and show full process names on macOS.
- Monitor collection is shared across tabs that point at the same local or SSH target, with failover if the original source tab exits.
- Background SSH tabs remain available to existing or future monitor panels even when no terminal panel is hosting them.
- Monitor polling can be paused or resumed per local/SSH source, with the preference kept across restarts.
- Compact monitor layouts now give GPU telemetry its own card with clearer VRAM usage details.

### Skills + MCP + Tools

- Folder-based Skills workflow using GyShell's managed directory and `~/.agents/skills` as the default discovery roots.
- Dynamic MCP server integration.
- Precision editing tools for safe, targeted file updates.
- Runtime tool toggles and concise user-facing summaries exposed to clients.

### Mobile-Web Companion

- Mobile-first remote client for active session tracking and steering.
- Pick the model profile and its effort next to the phone composer.
- Desktop can serve the mobile-web companion directly and expose copyable access links from settings.
- OpenClawd-style conversational control from anywhere while your core runtime stays on your own machine.
- Session list with search and status hints.
- Pending approval badge with jump-to-blocked-session behavior, plus task-completion toasts.
- Conversation rollback and branch-from-message controls from mobile.
- Replies show images from your terminals and the web (web images on tap), and tapping a file link copies its path.
- Swipe-to-delete session flow for faster mobile cleanup.
- Read-only terminal output tails with unread indicators, local/saved-SSH terminal creation, and SSH reconnect.
- Detailed turn event inspection from phone browser.
- Tool, skill, Agent Setting profile, terminal, and settings access through gateway RPC.
- Session rename updates appear live without reloading the mobile client.
- Long chat timelines avoid full-list rerenders during composer input, keeping history-heavy mobile sessions responsive.
- Gateway exposure can now be limited to localhost, LAN-only, custom CIDR ranges, or all interfaces.

---

## Platforms

1. **Electron desktop app** (`apps/electron`)
2. **Standalone backend runtime** (`apps/gybackend`)
3. **Deprecated TUI runtime** (`apps/tui` wrapper + `packages/tui` core)
4. **Mobile-web runtime** (`apps/mobile-web` wrapper + `packages/mobile-web` core)
5. **Command-only agent CLI** (`apps/cli` wrapper + `packages/cli` core)

### Which Surface Should You Use?

- **Desktop app**: primary full-featured experience for daily development.
- **Command CLI (`gyll`)**: GyShell's terminal tabs and agent for other agents, through their bash tool.
- **Historical TUI**: deprecated and unsupported. Desktop packages no longer bundle it.
- **Mobile-web**: OpenClawd-style remote conversational control from phone/browser.

---

## Quick Start

### Development Prerequisites

- Node.js 22.12+
- npm

### Development

```bash
git clone https://github.com/MrOrangeJJ/GyShell.git
cd GyShell
npm install
npm run dev
```

### One-line Mental Model

`GyShell = persistent AI runtime + real terminal control + human override at any time.`

### Mobile-web development

```bash
npm run dev:mobile-web
```

---

## Command CLI (`gyll`)

`gyll` lets other agents (Claude Code, Codex, Cursor and so on) work in GyShell through their bash tool: run commands in its local and SSH tabs and get output and exit code, edit files on remote hosts, answer interactive programs, keep servers running, and give tasks to GyShell's own agent. You see all of it in the app.

With the desktop app or `gybackend` running and its WebSocket gateway enabled:

```bash
gyll status
gyll exec -t web -- 'cd /srv/app && make test'
gyll agent run -- 'On the tab "web": run the tests and summarize the failures.'
gyll skill install   # teaches your agent how to use it
```

For source-tree development, prefix each command with `npm --silent run cli --` (it runs the CLI source directly); `npm run build:cli` builds the distributable CLI.

The old interactive TUI remains deprecated. Desktop builds carry a self-contained `gyll` executable with no system Node.js dependency: Windows and Linux system installers expose it automatically, while macOS and AppImage builds offer an explicit first-run/menu setup. GyShell never appends new shell-profile blocks.

**[Read the complete `gyll` installation and usage tutorial ->](./docs/cli-usage.md)**

---

## Architecture Notes

GyShell follows strict layering:

- `packages/*`: implementation logic.
- `apps/*`: composition/bootstrap/build wrappers.
- Frontend logic does not belong in `packages/backend`.

Core runtime chain (simplified):

1. `startElectronMain` (desktop composition root)
2. `GatewayService` (session runtime + transport-agnostic orchestration)
3. `WebSocketGatewayControlService` (policy-based ws gateway control)
4. `WebSocketGatewayAdapter` / `ElectronWindowTransport` (transport implementations)
5. Client controllers in command CLI and mobile-web (plus the deprecated historical TUI)

See:

- `docs/monorepo-architecture.md`
- `docs/build-commands.md`

## Privacy and Update Policy

- Version checks query only this repository's GitHub `version.json`.
- No third-party auto-update endpoint is used.
- Version check is the only automatic background network request.

## Read More

- Release notes: [`changelogs/v3.1.0.md`](./changelogs/v3.1.0.md) (previous: [`changelogs/v3.0.0.md`](./changelogs/v3.0.0.md))
- Terminal Classic and Block views: [`docs/terminal-views.md`](./docs/terminal-views.md)
- `gyll` installation and usage: [`docs/cli-usage.md`](./docs/cli-usage.md)
- Build matrix and packaging: `docs/build-commands.md`
- Monorepo boundaries and runtime flow: `docs/monorepo-architecture.md`

---

## Build and Packaging

- `npm run build`
- `npm run build:backend`
- `npm run build:cli`
- `npm run build:mobile-web`
- `npm run dist`
- `npm run dist:mac`
- `npm run dist:win`
- `npm run dist:linux`
- `npm run dist:linux-arm64`
- `./build.sh --help`

For the full command matrix and packaging notes, see `docs/build-commands.md`.

---

## License

This project is licensed under **CC BY-NC 4.0**.

Special acknowledgment: inspirations and references from [Tabby](https://github.com/Eugeny/tabby) (MIT).

---

**GyShell** - _The shell that thinks with you._
