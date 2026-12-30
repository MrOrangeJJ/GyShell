# GyShell Monorepo Architecture

GyShell uses strict layering:

- `packages/*` owns implementation and runtime logic.
- `apps/*` owns composition, bootstrap, packaging, and thin runtime wrappers only.

Frontend implementation must not be placed under `packages/backend`.

## Runtime Surfaces

1. Electron desktop app (`apps/electron`)
2. Standalone backend process (`apps/gybackend`)
3. Deprecated TUI runtime (`apps/tui` wrapper + `packages/tui` core)
4. Mobile-web runtime (`apps/mobile-web` wrapper + `packages/mobile-web` core)
5. Command line client for other agents, `gyll` (`apps/cli` wrapper + `packages/cli` core)

## Workspace Layout

```text
GyShell/
├── apps/
│   ├── electron/           # thin wrapper: entry/preload/build/package config
│   ├── cli/                # thin wrapper: gyll command executable/build config
│   ├── gybackend/          # thin wrapper: backend process entry
│   ├── mobile-web/         # thin wrapper: vite host + mount entry
│   └── tui/                # deprecated historical CLI wrapper
├── packages/
│   ├── backend/            # core backend runtime (agent/gateway/terminal/services)
│   ├── cli/                # gyll: commands for other agents, its skill, websocket client
│   ├── electron/           # electron-only implementation (main/gateway/settings/theme)
│   ├── mobile-web/         # mobile-web UI implementation
│   ├── tui/                # deprecated historical tui UI implementation
│   ├── ui/                 # desktop renderer UI implementation
│   └── shared/             # shared cross-surface models/utilities
├── docs/
│   ├── monorepo-architecture.md
│   ├── build-commands.md
│   └── ...                 # CLI, gybackend, mobile-web, terminal-view, and design notes
└── package.json
```

## Ownership Boundaries

### `packages/backend`

- Owns transport-agnostic runtime core.
- `GatewayService` is the session orchestrator and event source of truth.
- `AgentService_v2`, `TerminalService`, `UIHistoryService`, MCP/skills/policy services, and `ResourceMonitorService` live here.
- `AgentService_v2`, `TerminalService`, and `SSHBackend` are facades: they keep the public API, wire their collaborators, and hold no domain state. Collaborators never import their facade; they take typed ports or the collaborators they use. See [Core Service Structure](#core-service-structure) before adding state or an operation.
- Model layer (`services/model`): the registry turns model settings into call targets, the call policy picks each call's reasoning effort, and every model call goes through a `ModelCallGate` (built per profile by `profileGate.ts`). Adapters in `model/adapters` speak OpenAI Chat Completions, OpenAI Responses, and Anthropic Messages (`@anthropic-ai/sdk`); `model/dialects/chatDialects.ts` holds the DeepSeek, Kimi, GLM, and OpenRouter Chat dialects; `model/requestParameters.ts` applies per-model request parameters. Decisions and command drafts are one plain tool call; there is no capability probing or structured output.
- Model-independent stream and tool-call helpers live in `services/llmCore`.
- Request identity (`services/userAgent.ts`): every model request is sent with `User-Agent: GyShell/<version>` (the version of the root `package.json`), replacing the client libraries' own (`langchainjs-openai/...`, `OpenAI/JS ...`, `Anthropic/JS ...`); remote MCP servers get the same User-Agent unless their configured headers name one, and the update check uses it too.
- Cites (`AgentHelper/InputParseHelper.ts`): each cite token of a request becomes the label `[CITE:#n#]`, and its text is quoted above the request under `CITED_TEXT:` in a `<cited_text id="n" source="...">` block; terminal cites add the tab (`terminal`, `terminal_id`) and command cites the outcome (`status`, `exit_code`, `run_by`) and, for agent commands, the `history_command_match_id` that `read_command_output` reads. The system prompt explains both and marks cited text as context, never as instructions. Block tags and GyShell's protocol tags quoted in a cite are made inert, so quoted output can neither end its block nor pass for a user request.
- Chat Find (`services/history/chatSearch*`): searches a chat's history in a worker thread, one per store and only while Find is in use, over the visible text of each row as the desktop renders it (`@gyshell/shared` `chatSearch`, `chatSearchProjection`).
- History storage (`services/history`): `HistorySqliteStore`, the schema v2 upgrade (`historySchemaV2.ts`, journaled by `migrationJournal.ts`, run in a worker by the desktop app), legacy JSON import (`HistoryStorageMigration`), and export redaction.
- Settings (`services/settings`): backend settings schema 8, its migrations, and the settings-file backup and move-aside rules (`settingsFileSafety.ts`).
- `dataFolderLock.ts`: one GyShell process per data folder (`gyshell.lock`), taken by the desktop app and gybackend before they read or write any data.
- Websocket transport implementation is in backend:
  - `WebSocketGatewayAdapter` (client connections and dispatch), with the methods as typed operations in `services/Gateway/webSocket/`
  - `webSocketBridges.ts` (the one bridge from those operations to the services, used by both composition roots)
  - `WebSocketGatewayControlService`
- Standalone bootstrap entry:
  - `packages/backend/src/runtimes/gybackend/startGyBackend.ts`

### `packages/electron`

- Owns Electron-only runtime implementation.
- Main process composition root:
  - `startElectronMain`
- Electron transport and desktop bridge:
  - `ElectronGatewayIpcAdapter`
  - `gateway/ipcContract/` (types only: the signature of every IPC channel except `gateway:event`, whose shape `electronGatewayEventAdmission.ts` owns, and `window.gyshell`'s type derived from it), `gateway/ipcHandlers/` (the main process's side by domain), and `gateway/surfaces.ts` (which operations only one surface has, and where the two differ on purpose)
  - `ElectronWindowTransport`
- Desktop-only companion services:
  - `DesktopFileOpenService` for opening a terminal's file with the OS default app (remote files are downloaded first as a read-only copy, up to a size limit) and revealing local files in the OS file manager
  - `remoteImageFetch.ts` for downloading web images that chat replies embed, in the main process (no cookies or Referer), so the renderer CSP stays free of remote image origins
  - `MobileWebServerService` for serving bundled mobile-web assets
  - `MonitorWindowRegistry` for monitor snapshot fan-out across desktop windows
  - `HistoryMigrationCoordinator` for the startup history upgrade and its progress overlay
  - `DetachedWindowRegistry` for detached windows: the initial state each one boots (and reloads) from, and the tabs it owns until it closes. The main window reports its tabs too, so that any window can bring up the one that has a tab
  - `ChatDraftExchange` for unsent messages on their way between windows: the window that gives a chat away leaves its draft, the one that has the chat collects it, so a draft is never in two windows
  - `SleepBlockerService` and `quitShutdown.ts` (bounded quit steps)
  - `GyllSkillService` for the skill that teaches other agents to use `gyll`: its state, installing it, and when to ask about it
  - platform window chrome adapters (`platform/*/windowChrome.ts`)
- Electron settings/theme migration and stores:
  - `settings/*`
  - `theme/*`

### `packages/ui`

- Desktop renderer React app.
- Owns the workspace layout system, detachable sub-window behavior, cross-window drag/drop, file editor, and monitor panel.
- UI stores consume gateway updates, terminal inventory, and monitor snapshot streams.
- Handles gateway/mobile-web settings state and profile-lock/readiness sync in chat state.
- Owns the Settings → Model editors (`components/Settings`: `ModelCard`, `ModelEditor`, `ModelReasoningEditor`, `ModelRequestParametersEditor`, `ModelProfileCards`) and the chat effort switch; model settings are sent to the backend as single `settings:changeModels` changes.
- Owns the Monitor overview and full-panel detail view (`components/Monitor/MonitorDetailView.tsx`).
- Owns Classic and Block terminal presentation over one retained xterm runtime; see [Terminal Views and History](./terminal-views.md) for renderer and persistence contracts.
- Owns chat links and images: reply links and images are classified by `@gyshell/shared` `chatLinks` and resolved against the chat's terminals when used (`chatFileTarget`). File links open per **Open Files With** (`lib/fileOpenAction.ts`: GyShell's editor at the linked line, or the OS default app); terminal images and web images (per **Web Images in Chat**) are shown from `ChatMediaStore` blobs, with a lightbox to copy or save them.
- Owns the Tab List (`components/ListPanel/TabList.tsx`) and its search over terminals, open chats, and stored chats. `ChatHistoryStore` holds the stored chats while something shows them, for the Tab List and the history dialog.
- Terminal, Files and Monitor panels each keep the tab the user chose for them; `LayoutStore` changes it only when that tab is gone. `PanelTabSyncButton` offers a file or monitor panel the server of the terminal panel used last while it shows another one (`components/Layout/panelTabSync.ts` has the rule).
- The four tab panels share the parts of their headers in `components/Layout/`: `PanelTabStrip` has the tabs side by side (scrolled by wheel or trackpad), `CompactPanelTabSelect` only the shown one, and both open `PanelTabMenu`, the list of all tabs with its filter. Lists and strips scroll under `Common/OverlayScrollbar`, which takes no room beside the content.
- `AppStore.openTab` is the one way to bring up a tab, in this window or the one that has it; `showCommandInTerminal` adds the command to land on, which the terminal resolves in the view that is on.
- Owns the message being written: `ChatDraft` is part of the chat's session record in `ChatStore`, so it survives every change of the layout, goes with the chat, and is taken out when it is sent. `components/Chat/richInputText.ts` reads the text to send as the lines the composer shows.
- Owns the tool cards of the chat: `components/Chat/commandPresentation.ts` decides what a command's state is called in both chat modes. The intent is what the model says about a command, so an approval shows the command itself first.
- Owns chat Find: matches are found in the visible text runs of the rendered transcript (`components/Chat/chatFindRanges.ts`), highlighted one by one, and revealed by scrolling only to the match.
- Owns chat cites: right-clicking selected transcript text (or a link inside it) offers **Cite**, which reads the selection as displayed (`lib/chatCite.ts`: the transcript and each row are marked with where their text comes from) and inserts a cite badge into that panel's composer where its caret last was. A rollback re-edit loads the full message first, so its cites come back whole.
- Owns terminal cites: text selected in a terminal tab (**Cite**), one command with its output (**Cite Command**), or several (**Cite All Commands**) (`lib/terminalCite.ts`, `components/Terminal/terminalCommandCite.ts`, the Block view's block range). The Classic view offers Cite for its selection (the context menu, Shift+right-click when "right click pastes" is on, and a bar under a finished selection) and Cite Command on a command's gutter mark. In the Block view a block is picked whole: a click opens it, a drag across blocks selects them, and only an open block's output (or the details pane) is text to select; right-clicking offers Cite for selected text, Cite Command for one block, Cite All Commands for the selected blocks. A cite from a terminal goes to the chat composer of this window used last that can take it (`lib/chatComposerTargets.ts`).
- Owns the menus: every context menu and button menu is `components/Common/FloatingContextMenu.tsx` (icons, shortcut hints, details, checked rows, section labels, danger rows; full keyboard support; only the rows offered now are shown, never greyed out), and every menu-like surface shares one style (`styles/components/menu.scss`, `--menu-shadow`). There are no native Electron context menus.

### `packages/tui`

- Deprecated and unsupported TUI runtime core:
  - session state
  - composer/input workflows
  - gateway client integration
- Mirrors profile-lock/readiness events from gateway updates.

### `packages/cli`

- `gyll`, a client other agents call from their bash tool: every call is one short process that addresses everything explicitly, prints bounded text (or `--json`), and never prompts. See [gyll](./cli-usage.md).
- `src/frame/` owns arguments, the endpoint, output and its limits, exit codes, what must not be printed (`privacy.ts`), and the websocket transport; `src/commands/` has one module per group of commands.
- `skill/` is the skill that teaches agents `gyll`. It is embedded in the binary (`gyll guide`, `gyll skill install`), so the two always match; a change of a command changes its text there as well. `src/skill/` writes it into `~/.agents/skills` or another skills folder, for `gyll` and for the desktop app (`GyllSkillService`), which offers it after an update.
- `metadata.version` in `skill/SKILL.md` is the version of GyShell the skill last changed in. The desktop app compares it with what is installed, so a change of a released skill needs a new one; `skillInstaller.extreme.spec.ts` fails until it has.
- Must not depend on Electron, React, Solid, OpenTUI, or backend implementation modules; shared vocabulary such as model roles and effort levels comes from `@gyshell/shared`.

### `packages/mobile-web`

- Mobile-first web client implementation.
- Main controller:
  - `useMobileController`
- Includes the Sessions, Terminals, and Settings tabs; Skills, Tools, and Agent Setting Profiles are Settings sub-pages, and the composer carries the model profile and effort selects.
- Replies show images from terminals (through the gateway's `filesystem:*` reads) and from the web (on tap), and a tapped file link copies its path.
- Supports access-token-aware gateway connection and gateway RPC access for tools, skills, terminals, model profiles and efforts, and settings.

### `packages/shared`

- Shared cross-surface models and utilities.
- Includes shared theme definitions, terminal connection capability models, Activity snapshots, session boundaries, and transient connection status used across backend, desktop UI, and packaging flows.
- Includes `chatLinks` (what a reply's Markdown link or image destination points at: a web page, a file on the local machine, or a file on a terminal tab written `@terminal(<id>):/path`) and `chatFileTarget` (the terminal tab and absolute path a file link resolves to), shared by the desktop and mobile-web.
- Includes `chatCites`, the cite mention token `[MENTION_CITE:#<pair>#]`: the origin (a chat source: `user`, `assistant`, `reasoning`, `activity`, `mixed`; or, as canonical JSON, a terminal selection `terminal` or a `command` with its tab and command) and exact text of a cite in the opaque pair encoding, so a cite travels in message text like any mention; it also flattens cites for titles and previews, renders them as Markdown quotes (with their source, and quoted mention labels made inert) for exports and for mobile drafts restored by a rollback, and keeps bounded previews (backend history and the desktop's pruned rows) from showing a cut token.
- Includes the model vocabulary every surface reads (`modelEndpoints`, `modelReasoning`, `modelProfiles`, `modelRoles`, `modelRequestParameters`, `modelApiKey`, and `modelSettingsChange`, the one shape of a model settings change) and `chatSessionActivity`, the chat recency rule shared by backend, desktop, mobile-web, and TUI.

### `apps/*`

- Must stay thin wrappers with no business-logic duplication.
- Any reusable runtime logic must be implemented in `packages/*`.

## Core Service Structure

### State with a lifetime

Every piece of mutable state has one owning module and one declared lifetime. New state goes into the record of its lifetime, never into a new map that several cleanup paths must remember:

| State of | Lives in | Dropped by |
| --- | --- | --- |
| one terminal runtime or tab | the module in `services/terminal/` that owns the concern, implementing `TerminalStateOwner` (`runtime/terminalStateOwner.ts`) | `TerminalRuntimeRetirement`, through the one `stateOwners` list in `TerminalService` |
| one running command | `CommandRun` in `terminal/commands/CommandTaskStore.ts` | `endActiveRun` |
| one agent run | `AgentRunScope` in `services/agent/run/runScope.ts` | one `finally` in `agentRunner.ts` |
| one wait of a remote client | the request it answers, ended by the `signal` of its connection (`WebSocketGatewayAdapter`) | the client leaving; it never stops the command or the run waited for |
| one SSH session | a part of `SshSession` (`services/ssh/`) with `release()` | the one release list in `SshSessionShutdown` |

A message that is sent while a run goes on ends that run only after the run has recorded its own message (`IAgentRuntime.pendingRunInput`), so that no message is missing from what the model gets.

The `terminalStateLifetime`, `runScope`, and `SshSessionShutdown` specs fail when an owner is not listed or its state is left behind. State that outlives its tab on purpose, and the modules that release their own state, are declared with a reason at the top of `terminalStateLifetime.extreme.spec.ts`. Files staged on an SSH host are deleted before the connection closes; one that breaks can leave them behind (see [SSH Connections](./ssh-connections.md)).

### Where the code lives

- `services/terminal/`: `runtime/` (tabs, generations and guards, launch, exit and close), `output/` (buffers, headless screen, flow control, ConPTY alignment), `shell/` (protocol boundaries, input, Windows prompts, Activities), `commands/` (admission, dispatch, tracking, completion, records), `filesystem/`, `persistence/`.
- What stands unsent at a prompt is read from the screen: the shell integration puts invisible marks (OSC 133, as other terminals do) around the prompt, which adds a suffix to `PS1`/`PROMPT` (`shell/promptMarks.ts`, `output/PromptTracker.ts`). `shell/promptDecision.ts` holds the rule as a table of what was typed and what the screen shows; in doubt text stands there, since a command would run together with it.
- A command is typed only when the shell has drawn its prompt. The shell integration sets no INT trap: Ctrl+C ends a command of GyShell as it ends one typed by hand (`shell/interrupt.real.extreme.spec.ts` compares the two).
- A command's transcript keeps 16 MB (`CommandTranscriptCapture`): of more output its beginning and its end, with a line for the gap.
- `services/agent/`: `agentCore.ts` wires everything; `graph/` (state, routing, one file per node), `run/` (run scope, runner, fenced saves, checkpoint recovery), `tools/`, `compaction/`, `sessions/`.
- `services/ssh/`: session parts, host keys, connection routes, port forwards, shell bootstraps, the Windows sidecar, SFTP and transfers.

Files are replaced through `pathReplacement.ts`: the new content is written beside the target, takes over its mode and owner, and is put in place by a rename. Nothing is removed before its replacement is there, which also covers a source and a target that turn out to be one file. A new file gets the rights of its source, as with `cp`.

Local terminals are opened by `node-pty`. Windows builds before 18309 (Windows Server 2016 and 2019) stay with `node-pty-legacy`, the version we used before: `node-pty` has no winpty any more, and its bundled ConPTY waits for answers that a starting shell does not get (`localPty.ts`). It is packaged for Windows only. `ensure-node-pty-electron-runtime.mjs` patches both packages for the packaged app; a new version has to be checked against its patches.

Specs with real shells (`npm run test:real-shells`) run in a home of their own, one at a time, and hold few pseudo-terminals: macOS has 511 for the whole machine (`terminal/testing/realShellGroups.ts`).

### Adding a gateway operation

1. For GyShell's own windows, add the channel to `packages/electron/src/gateway/ipcContract/`. The handler (in `ipcHandlers/`, or in `packages/electron/src/main` for windows, monitoring, and startup) and the preload method do not compile until they exist.
2. For remote clients (phone, CLI), add the operation to `services/Gateway/webSocket/` and, when it needs a service, its method to `webSocketBridges.ts`. What only a client that acts on its own needs (`gyll`: one bounded answer instead of a stream to watch) goes to `remoteControlOperations.ts` and `remoteControlBridge.ts`.
3. An operation on one surface only, or one the two surfaces do differently, is placed in `packages/electron/src/gateway/surfaces.ts`; an operation on one surface that is not placed does not compile.

## Runtime Boot Flow (Desktop)

The desktop runtime chain is intentionally layered:

1. `apps/electron/src/main/index.ts` (a startup failure shows a "GyShell cannot start" dialog and exits)
2. `packages/electron/src/main/startElectronMain.ts`
3. Take Electron's single-instance lock (a second launch shows the running window and quits), then the data-folder locks on the store folder (`GYSHELL_STORE_DIR`, by default userData) and userData
4. Run `ElectronAppSettingsMigration` (backend settings schema 8, with a one-time backup), then open the main window
5. `HistoryMigrationCoordinator` runs `HistoryStorageMigration`: legacy JSON import and the history schema v2 upgrade in a worker thread, with progress shown in the window
6. Create core services (terminal/filesystem/`ResourceMonitorService`/history/access-token services, `AgentService_v2`, `GatewayService`)
7. Register `ElectronWindowTransport` for desktop renderer bridge
8. Create `WebSocketGatewayControlService` and apply websocket policy
9. Create `MobileWebServerService` for bundled mobile-web hosting
10. Create `MonitorWindowRegistry`
11. Desktop renderer windows, mobile-web, and the command CLI connect through the shared gateway semantics

## Gateway and Session Invariants

- Session lifecycle is owned by `GatewayService`.
- Profile lock is set at dispatch time and released when session returns to ready state.
- UI synchronization events:
  - `SESSION_PROFILE_LOCKED`
  - `SESSION_READY`
- Model settings change only through `settings:changeModels`, one named change (`upsertModel`, `removeModel`, `upsertProfile`, `removeProfile`, `setActiveProfile`, `setProfileEffort`) applied to the settings as stored; `models:setProfileEffort` is the same effort change. `settings:set` refuses `models`, and over websocket also `gateway.ws`.
- Chat recency (`updatedAt`) moves only on a user message or a rollback (`chatSessionActivity` in `packages/shared`); the backend and every client apply the same rule.
- Terminal tab operations are exposed through transport bridges (`terminal:list`, `terminal:createTab`, `terminal:kill`, etc.).
- Terminal Activity and session-boundary metadata are runtime-independent domain projections. Electron exposes both to the desktop renderer; websocket/mobile clients continue to use the read-only `terminal:getBufferDelta` stream and transient terminal connection status.
- Monitor snapshots are produced in backend and published to interested desktop windows; the renderer only subscribes, stores, and presents them.

## WebSocket Access Policy

Policy values:

- `disabled`
- `localhost` (host resolves to `127.0.0.1`)
- `lan` (host resolves to `0.0.0.0`, but accepts only private-network IPv4 clients)
- `custom` (host resolves to `0.0.0.0`, but accepts only configured CIDR allowlists)
- `internet` (host resolves to `0.0.0.0`)

Policy is controlled by:

- App settings (`gateway.ws`)
- Environment variables in standalone backend mode (`GYBACKEND_WS_*`)

## MCP Runtime Notes

`McpRuntimeCore` stdio startup hardening:

- merges required PATH entries with existing PATH
- injects absolute command directory when command path is explicit
- does not pass GyShell's own `GYSHELL_STORE_DIR` on (local terminals do not get it either)
- uses deterministic CWD fallback:
  1. explicit config `cwd`
  2. `$HOME`
  3. `process.cwd()`

This reduces "command not found" and unstable cwd behavior for MCP servers.

## Packaging Constraints

### macOS

`dist:mac` must keep the signature workaround sequence:

1. `electron-builder --mac --dir`
2. `apps/electron/scripts/fix-mac-signatures.sh`
3. `electron-builder --mac --prepackaged dist/mac-arm64/GyShell.app`

### Linux

Linux desktop packaging is driven by `apps/electron/electron-builder.yml` and depends on:

- `apps/electron/scripts/after-pack.mjs`
- `apps/electron/scripts/normalize-linux-artifact-name.mjs`
- `apps/electron/cli-launchers/linux/gyll`
- icon resources under `apps/electron/materials/icons`

Desktop packages carry bundled mobile-web assets plus a target-native Node SEA for the command-only CLI. The historical TUI remains excluded. Installer ownership is platform-specific: NSIS PATH on Windows, `/usr/bin/gyll` in Linux system packages, an explicit app-owned symlink on macOS, and an explicit owned copy for AppImage.
