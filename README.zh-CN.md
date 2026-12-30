# <img src="./demo_imgs/icon.png" width="40" height="40" align="center" style="margin-right: 10px;"> GyShell

> [!WARNING]
> **面向新一代高智能模型的建议：** 对于当前更聪明的模型（例如 `gpt-6.2-xxx`、`claude opus 5-5`、`gemini-4-xxx`），建议在 **设置 → 机制** 中关闭除 **首轮使用思考模型** 和 **重复循环守卫** 之外的所有开关。经实测，新模型已经不再需要其他机制辅助约束；保持开启可能会拖慢任务完成速度，甚至导致完成效果更差。

> **会思考、会执行、可协作的 AI 原生终端。**

[![License](https://img.shields.io/badge/License-CC%20BY--NC%204.0-lightgrey.svg)](https://creativecommons.org/licenses/by-nc/4.0/)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-blue)](#支持平台)
[![Shell](https://img.shields.io/badge/Shell-Zsh%20%7C%20Bash%20%7C%20PowerShell-orange)](#核心能力)

[English README](./README.md) | 中文 README  
最新发布说明：[`changelogs/v3.2.0.md`](./changelogs/v3.2.0.md)

> [!IMPORTANT]
> 🚀 **v3.2.0 核心更新：让其他 Agent 进入你的 GyShell。** 通过重写后的 `gyll` 命令，Claude Code、Codex、Cursor 等可以在你的本地和 SSH 标签页中运行命令并拿到输出和退出码，编辑远程主机上的文件，应答需要输入的程序，还能把任务交给 GyShell 自己的 Agent。它们运行的命令都在真实终端里，你看得见；向 Agent 讲解 `gyll` 的技能可以一键安装。

> [!TIP]
> **马上体验：** 打开 **设置 → 通用**，找到 **供其他 Agent 使用的 gyll 技能**，点击 **安装**。然后对 Codex 或其他读取 `~/.agents/skills` 的 Agent 说：*“用 gyll 看看我 GyShell 里标签页 `web` 的 nginx 为什么起不来。”* 从 v2.x 或更早版本更新？请先阅读下方的 v3.0.0 升级提示。**[查看 v3.2.0 发布说明 ->](./changelogs/v3.2.0.md)**

如果有任何建议或者问题，欢迎在 [GitHub Discussions](https://github.com/MrOrangeJJ/GyShell/discussions) 中提交。

使用教程：
[`gyll` CLI 教程](./docs/cli-usage.md) ·
[SSH 连接说明](./docs/ssh-connections.md) ·
[Mobile Web 教程](./docs/mobile-web-usage.md) ·
[GyBackend 教程](./docs/gybackend-usage.md)

> [!WARNING]
> **项目处于快速迭代阶段**：如果某个版本引入了历史数据兼容性变更，会在发布说明中明确标注。

> [!CAUTION]
> **v3.0.0 升级提示**（从 v2.x 或更早版本更新时适用；之后的版本本身没有数据升级）：首次启动会对聊天历史和模型设置各升级一次，并在窗口中显示进度（2.2 GB 的历史约需 46 秒）。GyShell 会在原文件旁保留 `gyshell-history.sqlite.backup-v1-….sqlite3` 与 `gyshell-backend-settings.backup-….json`。升级不可逆：如果之后可能回退到旧版本，请保留这些备份。配置的强度会从各模型的默认强度开始，GyShell 也不再自行发送 temperature。详见 [升级须知](./changelogs/v3.0.0.md#upgrade-notes-zh)。

> [!NOTE]
> **v1.4.0 升级提示**：从 1.4.0 以下版本升级后的首次启动可能会短暂阻塞，因为 GyShell 会把旧的 JSON 历史迁移到 SQLite，并写入带时间戳的备份文件。

<p align="center">
  <img src="./demo_imgs/v3.0.0_workspace_dark.png" width="100%" alt="GyShell 深色主题：Agent 修复失败的测试；完成的回答下方显示复制与分支按钮，输入框下方是强度开关，右侧只读块视图列出每一条命令">
</p>
<p align="center">
  <img src="./demo_imgs/v3.0.0_workspace_light.png" width="100%" alt="GyShell 浅色主题：只读块视图中的同一次 Agent 运行">
</p>
<p align="center">
  <video controls width="100%" src="https://github.com/user-attachments/assets/f9daf884-bda0-4a58-8a6d-934db0eddeb5"></video>
</p>

---

## GyShell 的差异化价值

很多 AI 终端工具要么一次性给脚本，要么跑在与真实工作流脱节的隔离沙盒里。

GyShell 的定位是“运行在真实终端中的持续执行系统”：

- **持续执行闭环**：读取输出 -> 判断状态 -> 继续推进。
- **天然可干预**：你可以随时接管，不打断工作流。
- **原生模型 API 与可选强度**：每个模型使用 OpenAI Chat Completions、OpenAI Responses 或 Anthropic Messages，提供自己的推理强度，并按你在聊天中选择的强度运行。
- **命令历史一目了然**：只读的块视图把每条命令展示为带标题的命令块，Agent 命令以其意图命名。
- **多标签并行调度**：编译、看日志、修复可跨标签协同。
- **向其他 Agent 开放**：Claude Code、Codex、Cursor 等可以通过 `gyll` 命令在你的真实终端标签页中工作，运行了什么你都看得见。
- **全局 Tab 清单**：在一个列表中搜索终端、已打开的对话和聊天历史，并从中恢复、拖动、关闭和创建标签。
- **工作区可恢复**：terminal tab、面板布局和已保存布局槽位可跨重启恢复，快速续作。
- **可拆分的多窗口工作区**：面板可独立成子窗口，标签和整块面板都能跨窗口移动。
- **为大量服务器设计的标签**：标签栏可以滑动，窄面板使用紧凑选择器，全部标签的列表可以按名称或地址筛选。
- **可复用的 Agent Setting 配置档**：保存并重新应用模型、工具、策略、memory 和 workflow flags 组成的完整运行配置。
- **准确引用你指的内容**：把回复中的一段话、终端输出或整条命令引用进消息，Agent 收到的是原文及其来源。
- **跨对话上下文传递**：在输入框中用 `Pass Chat` 提及引用之前的对话，无需手动复制历史。
- **集成文件管理**：可视化文件浏览、编辑、跨本地/SSH 会话传输，无需离开工作区。
- **实时资源可视化**：本地与 SSH 会话都可直接查看 CPU、内存、磁盘、网络、进程、套接字、GPU 等信息。
- **OpenClawd 风格远程对话控制**：核心运行在你自己的电脑上，你可以在任何地方通过对话持续控制。
- **桌面端内置 Mobile Web 发布能力**：可直接在桌面设置中对局域网发布移动端页面并复制访问链接。
- **多端同语义**：桌面端、纯命令 CLI、Mobile Web 共用统一网关模型。
- **Profile Lock 安全性**：会话繁忙期间锁定模型配置，保证行为一致。
- **长上下文质量保障**：`memory.md` + 智能压缩摘要 + 可见边界 + 确定性兜底恢复让长会话依然清晰可控。
- **工具能力原生化**：Skills、MCP、内置工具是运行时一等能力。

### 一屏速览

- **面向真实交付**：不仅“给方案”，还能持续执行和纠偏。
- **面向长流程任务**：会话状态连续，不是一次性问答。
- **面向真实基础设施**：Shell、SSH、端口转发、文件管理、多标签交互式终端控制。
- **面向多设备与 agent 协作**：桌面端 + 纯命令 CLI + Mobile Web 共用网关语义。
- **面向多模态执行**：单轮里可组合文字与图片输入，直接推进真实任务。

## v3.2.0 关键亮点

- 🚀 **为 Agent 重写的 `gyll`**：一次调用只做一件事，做完就返回。`exec` 会打印输出并以命令自己的退出码结束；耗时较长的命令在 Agent 停止等待后仍会继续运行。Agent 可以打开你保存的连接，编辑和复制标签页所在机器上的文件，向交互式程序输入，还可以给 GyShell 的 Agent 派任务。
- 🚀 **一键教会你的 Agent**：**设置 → 通用 → 供其他 Agent 使用的 gyll 技能** 可以把讲解 `gyll` 的技能安装到 `~/.agents/skills` 并保持更新，这是 Codex 等许多 Agent 共用的目录；升级后带来了新的技能时，GyShell 会主动询问。Claude Code 请运行 `gyll skill install --dir ~/.claude/skills`。
- 🚀 **找到任何标签页或对话**：标签列表可以按名称或地址搜索终端，搜索已打开的对话，以及按标题或最后一条消息搜索聊天历史。
- **为大量服务器设计的标签**：标签可以用鼠标滚轮滑动，当前标签始终可见，点一下就能打开可筛选的全部标签列表；列表行、搜索框和滚动条都更紧凑。
- **文件和监控按需跟随**：点一下定位按钮，就切到你最近使用的终端所在的服务器。
- **对话中的命令会说明用途**，点击 **在终端中显示** 可以跳到对应位置；审批会显示完整的命令或输入，桌面端和手机端都是如此。
- **更安全的 SSH**：GyShell 会记住每台服务器的密钥，之后如果密钥不同，会在发送密码之前拒绝连接，跳板机也一样；HTTP 代理现在可以正常使用。
- **修复 Windows 终端问题**：关闭本机标签页不再多启动一个 GyShell；Windows Server 2016 和 2019 的本机终端改用适合它们的后端。

<p align="center">
  <img src="./demo_imgs/v3.2.0_gyll.png" width="100%" alt="其他 Agent 通过 gyll 在标签页 web-prod-1 中工作：运行测试，读取 nginx 配置，修改后再次检查；它运行的命令和输出都显示在标签列表与文件面板之间的终端里">
</p>
<p align="center">
  <img src="./demo_imgs/v3.2.0_tabs.png" width="100%" alt="浅色主题下面板的全部标签列表：输入 web 后，11 个标签中剩下 3 个">
</p>

### 来自 v3.1.0

- 把对话文字、终端输出或整条命令 **引用** 进消息，点击回复中的文件链接、直接查看图片，用查找逐个定位每一处匹配，全应用使用统一的菜单设计。详见 [v3.1.0 发布说明](./changelogs/v3.1.0.md)。

### 来自 v3.0.0

- **全新的模型层**：每个模型可选择 OpenAI Chat Completions、OpenAI Responses 或 Anthropic Messages，内置 DeepSeek、Kimi、GLM、OpenRouter 推理适配，每个模型可设置从关闭到最高的推理强度，支持全局与组合两种配置，并可在聊天中切换强度。详见 [v3.0.0 发布说明](./changelogs/v3.0.0.md)。

<p align="center">
  <img src="./demo_imgs/v3.0.0_live_block.png" width="100%" alt="只读块视图中，Agent 运行的构建命令在自己的命令块内实时显示最新输出">
</p>
<p align="center">
  <img src="./demo_imgs/v3.0.0_model_settings.png" width="100%" alt="设置 → 模型：每个基础模型一行，显示端点、API、厂商适配与推理强度条；全局与组合配置卡片可为各角色设置强度">
</p>

---

## 核心能力

### AI 原生运行时

- 面向复杂任务的思考式执行流程。
- 基于终端上下文和选中资源的上下文感知。
- 受支持且互不冲突的工具调用（包括只读工具和面向不同机器的命令）可安全并行执行，大幅提升 Agent 任务运行速度。
- 支持 **全局** 配置（一个模型负责所有调用）与 **组合** 配置（为 `全局`、`执行`、`思考`、`压缩` 每个角色分别选择模型和强度）；没有单独指定模型的角色使用全局模型（压缩角色会先使用思考模型）。
- 每个模型可设置自己的推理强度（关闭、极低、低、中、高、超高、最高），包括每个强度的发送值、默认强度和可选显示名称；Anthropic 的强度可以是思考 token 预算。聊天中的强度开关、手机端的强度选择和 `gyll config profile effort` 都可以设置强度。
- 支持可复用 Agent Setting 配置档，保存模型 Profile、安全策略、工具、Skills、memory 和实验 workflow flags；Profile 激活期间的更改会自动写回。
- 静默的重复循环守卫会中止并重试开始循环的模型回复（文本、推理或工具调用）。
- 按 token 预算压缩历史，即使没有新的用户消息，长时间自主运行也会保持在上下文上限以内。
- 长会话智能压缩、独立压缩模型链路、可见的 `[CTX COMPACTED]` 压缩边界标记、高效的退出时 checkpoint 序列化，以及历史仍超过紧急上下文预算时可从持久化阅读进度继续的恢复机制。
- 会话与 UI 历史改为基于 SQLite 持久化，并支持从旧 JSON 存储自动做一次迁移；历史格式升级会先备份、再校验，可中断后续跑，并在窗口中显示进度。
- 历史写入受到并发保护：与其他修改冲突的回撤或删除会被拒绝，而不是截断聊天；分支会等待已停止的运行完成保存；导出内容不包含加密推理和服务商原始错误，并在 macOS 和 Linux 上仅你本人可读。
- 支持基于当前 tab 最近上下文生成命令草稿，并保留”先粘贴、再由你决定是否执行”的控制权。
- 后台（nowait）命令完成后会自动通知 Agent，无需轮询即可形成异步闭环。
- 面向终端的 Agent 工具会报告运行状态，在 tab 断开期间拒绝过期操作，直到重新连接成功。
- 可用 `Pass Chat` 提及引用之前的对话；GyShell 会把选中的对话导出为本地私有 Markdown，并仅在需要时告诉 Agent 如何读取。
- 可将选中的对话文字、终端输出或整条命令（一条或多条）以引用徽标的形式 **引用** 进消息；Agent 会在引文块中收到原文及其来源、终端标签页和命令结果，并把它视为上下文而非指令。
- 回复会为提到的文件加上链接，也可以显示图片：文件链接会跳到对应行，在 GyShell 编辑器或系统默认应用中打开（SSH 标签页上的文件同样可用）；终端中的图片可在查看器中复制和保存；网络图片按 **对话中的网络图片** 设置加载（默认点击后加载）。
- 对话面板支持 `传统模式` 与 `无感模式` 两种 Agent 活动呈现方式；无感模式通过紧凑的多层结构呈现工具细节，并准确标记警告与失败级别。
- 支持通过 `memory.md` 注入持久记忆；当应用 Agent Setting 配置档时，memory 会按活跃配置档隔离。
- 支持多模态输入链路（文字 + 图片），需要模型开启 **接受图片**；只要配置中有一个模型只支持文本，该配置就只发送文本。
- 每个模型可选择 API：OpenAI Chat Completions（内置 DeepSeek、Kimi、GLM、OpenRouter 推理适配，可根据 Base URL 自动选择或手动指定）、OpenAI Responses（加密推理只回传给同一个模型）和 Anthropic Messages（回传签名思考，可选对话中途的系统消息）；使用 Anthropic Messages 时，在 Anthropic 和 OpenRouter 上聊天会自动使用提示缓存。
- 可按模型添加经过校验的文本、数字、布尔值和 JSON 请求体覆盖字段，同时保护运行时管理的字段；GyShell 不再自行发送 temperature 或 top_p，保存模型也不会发送任何请求。
- 执行规划前会依据原始响应标识校准流式多工具调用，确保调用 ID、序号、参数和结果在执行与恢复过程中保持完整，并能自动回退处理畸形的空工具调用结束流。
- 命令工具会明确提供执行、捕获和展示状态，让 Agent 能区分完整输出、不完整捕获与受限的展示节选，并继续读取已保留的结果。
- 提供可选的试验性 Agent 工具，包括在终端 tab 之间进行异步跨机器文件传输并轮询进度。
- 明确选择启用后，实验性终端生命周期工具可让 Agent 从已保存的本地/SSH 连接创建标签并关闭标签。

### 终端、SSH 与文件管理

- 原生支持 Zsh、Bash、PowerShell。
- **两种终端视图**：经典视图保留原生终端；可选的块视图把每条命令展示为只读命令块，附带退出状态、耗时、意图与来源；输入在经典视图中进行。运行中的命令块在块内实时显示最新输出，等待输入的内容（例如 SSH 密码提示）提供 **切换到经典视图作答**，命令草稿在两种视图中都能使用。
- 终端滚动条与应用其他部分使用同一套纤细的主题滚动条样式，在 macOS、Windows、Linux 上保持一致。
- 终端右键菜单（开启 **右键直接粘贴** 时按住 Shift 再右键）提供复制、粘贴、全选和 **引用**；鼠标选中文字后下方出现 **引用** 小条；右键命令标记可 **引用命令**；块视图中拖动选中多个命令块后可 **引用全部命令** 或复制。
- 经典视图提供命令标记与 **定位命令** 面板，支持搜索、异常筛选以及运行中/Agent/用户标识。
- **保存终端历史**（默认开启）会在应用重启后保留终端输出、活动信息和 Agent 命令记录，并显示 **会话已恢复** 分隔线。
- 较旧的 Windows PowerShell 环境在本地与 SSH 场景下都会使用更稳的 sidecar 命令完成跟踪。
- Windows PTY 持续输出和面板缩放同时发生时，光标位置、画面重排与输出仍能保持同步。
- SSH 支持密码/密钥认证、SOCKS5 和 HTTP 代理、堡垒机场景；可为已保存的连接创建副本，快速添加相似连接。
- 首次连接时会记住 SSH 主机密钥，之后每次连接都会在发送密码之前核对，跳板机也一样（[详情](./docs/ssh-connections.md)）。
- SSH 会话使用协议层 keepalive，减少空闲时的静默断连。
- 端口转发支持 Local / Remote / Dynamic SOCKS。
- Agent 可在单个任务中同时协调**多个 SSH/本地 terminal tab**。
- 支持控制字符，便于操控交互式终端程序。
- 可基于当前终端最近可见输出生成命令草稿，再粘回当前 tab，不会自动执行。
- 支持直接在当前终端缓冲区内搜索，不必离开 panel。
- 支持 terminal tab 跨后端重启恢复，并在同一后端运行期内为终端视图重挂载/重连提供输出无损补齐。
- 本地与 SSH 终端会隐藏内部 shell 初始化和 Unix 调度命令，并通过更严格的启动重试、与 prompt 绑定的输入门控和输出流控保持状态一致。
- 本地 terminal tab 在 shell 退出时会自动重新拉起 shell，让本地 tab 保持可用而不"假死"。
- 已断开的 SSH tab 可从 tab 右键菜单用其保存的连接配置在原地重新连接。
- **集成文件浏览面板**：可在本地与 SSH 会话中浏览、创建、重命名、删除、预览、排序、筛选和搜索文件。
- **跨会话文件传输**（复制/移动），支持实时进度、单任务取消、自适应 SFTP 调优，以及兼容 Unix SSH 主机之间的单个大文件直传。
- **内置文件编辑器面板**：直接在工作区内编辑、刷新、搜索和保存文本文件，并支持图片（`png/jpg/gif/webp/bmp/ico/svg/avif`）与 PDF（含翻页与缩放）的内联预览。
- **文件行右键菜单**：包含在 GyShell 中打开 / 用默认应用打开 / 在访达中显示、复制 / 剪切 / 重命名 / 删除等操作，并支持 **复制完整路径**（多选时复制多条）到系统剪贴板；双击文件时按 **设置 → 通用 → 文件打开方式** 打开。
- 替换、移动和删除文件时会保留链接和权限，中途失败也会保住原文件。
- **粘贴冲突处理**：粘贴到含同名项的目录时，可在 **覆盖** 与 **保留两者**（自动添加数字后缀）之间选择。

### 工作区与监控

- 面板可拆到独立子窗口，标签和整块面板都能跨窗口移动；分离窗口重新加载后保留自己的标签，关闭时会把标签交还给来源窗口。
- 窗口崩溃或无响应时会自动重新加载，会话继续运行；连续失败时进入安全模式。
- 一个数据目录只运行一个 GyShell：再次启动会把已运行的窗口切到前台；数据目录被占用或设置文件无法读取时，启动会停止并弹出对话框说明如何处理。
- 每条完成的助手回答都会显示复制按钮和 **从此处分支**；当聊天或命令仍在运行时，分支按钮会说明为什么暂不可用；代码块复制按钮在回答输出过程中也能使用。
- 聊天列表的最近活动排序只在你发送消息或回撤时更新，同时运行的多个聊天不会互相交换位置。
- 超长聊天会话按页加载，并通过虚拟化列表渲染。
- 可通过全局 Tab List 面板搜索终端（按名称或地址）、已打开的对话和历史对话，打开聊天历史，重命名 chat session、恢复未托管 tab、跨布局目标拖动 tab、关闭 tab，并创建新的 chat、本地 terminal 或 SSH tab，且不会强制打开 terminal panel。
- 可保存最多 3 个工作区布局槽位，并从 Rail 快速恢复。
- 可选在任意对话会话运行期间保持电脑唤醒，运行结束后自动解除系统睡眠阻止。
- 聊天 tab 会在会话繁忙时显示运行中指示器，与终端 tab 的运行状态圆点一致。
- 可按空间在 `自动`、`展开`、`Select` 三种 panel tab 显示模式之间切换；无论哪种模式，放不下的标签都可以在全部标签的列表中找到，有 8 个或更多标签时还可以筛选。
- 点一下即可让文件或监控面板切到你最近使用的终端所在的服务器；其他时候，每个面板都会保持你为它选择的标签。
- 对话中的命令卡片先显示命令的用途，点击 **在终端中显示** 会跳到它所在的标签页，无论在哪个面板或窗口。
- 未发送的消息（包括图片）属于它所在的对话：调整面板时不会丢失，对话移到其他窗口时也会一起带过去。
- `Ctrl/Cmd+F` 可在终端、当前对话、文件浏览器、文件编辑器中打开统一的 panel 内搜索条；在对话中会高亮每一处匹配并逐个切换。
- 全应用统一的菜单设计：图标、按用途分组、快捷键提示，只显示当前可用的操作，并支持完整的键盘操作。
- 可从工作区 Rail 直接打开资源监控面板，覆盖本地与 SSH 终端。
- 监控面板可展示 CPU、内存、磁盘、网络、进程、套接字，以及可用时的 GPU 信息。
- **详情** 会以整个面板打开进程、CPU 核心、网卡、套接字、存储或 GPU 的详细视图，支持排序、筛选和资源切换，适配任意面板尺寸；有数量上限的列表会注明范围（例如 "CPU 占用最高的 16 个"）。Linux 主机可正常列出进程，macOS 显示完整进程名。
- 指向同一台本机或同一 SSH 目标的标签页可共享监控采样，原始采样标签页退出时也能自动切换。
- 即使后台 SSH 标签没有挂载到 terminal panel，也仍可出现在已有或之后创建的 monitor panel 中。
- 资源监控现在支持按本机/SSH 来源分别暂停或恢复，并保留该偏好设置。
- 紧凑监控布局下，GPU 拥有独立卡片，并能显示更清晰的显存占用信息。

### Skills + MCP + Tools

- 支持文件夹式 Skills 组织与复用，默认从 GyShell 管理目录和 `~/.agents/skills` 自动发现。
- 一键安装或更新教其他 Agent 使用 `gyll` 的技能（设置 → 通用）；它有自己的版本号，有新版本时 GyShell 会主动询问。
- MCP 服务器可动态接入与管理。
- 提供精细化文件编辑能力，减少粗暴覆盖。
- 工具启用状态和简短直观的说明可被各客户端实时读取与控制。

### Mobile Web 伴随端

- 面向手机浏览器的远程会话伴随与控制体验。
- 可在手机输入框旁选择模型配置及其强度。
- 桌面端可直接托管 Mobile Web，并在设置中复制访问链接。
- 支持 OpenClawd 风格的对话式远程操控（核心运行在你的电脑上）。
- 会话列表支持搜索和运行状态提示。
- 审批会显示完整的命令或输入，特殊按键会显示为按键。
- 支持待审批 badge 与跳转到阻塞会话，并在任务完成时显示 toast。
- 支持在移动端执行对话回滚与从消息分支。
- 回复中可显示终端和网络中的图片（网络图片点击后加载），点击文件链接会复制其路径。
- 会话列表支持左滑删除，移动端清理更高效。
- 支持只读终端输出尾部、未读输出提示、本地/已保存 SSH terminal 创建，以及 SSH 重连。
- 可在移动端查看单轮详细事件链路。
- 通过网关 RPC 统一访问工具、技能、Agent Setting Profiles、终端和设置能力。
- 会话重命名会实时同步，无需重新加载移动端页面。
- 长对话时间线在输入时不会整表重渲染，历史很长的移动端会话依然流畅。
- 网关暴露范围支持仅本机、仅局域网、自定义 CIDR 范围和全部网卡。

---

## 支持平台

1. **Electron 桌面端**（`apps/electron`）
2. **独立后端运行时**（`apps/gybackend`）
3. **已废弃的 TUI 运行时**（`apps/tui` + `packages/tui`）
4. **Mobile Web 运行时**（`apps/mobile-web` + `packages/mobile-web`）
5. **面向 agent 的纯命令 CLI**（`apps/cli` + `packages/cli`）

### 怎么选入口？

- **桌面端**：主力全功能体验，适合日常开发。
- **纯命令 CLI（`gyll`）**：让其他 agent 通过自己的 bash 工具使用 GyShell 的终端标签页和 agent。
- **历史 TUI**：已废弃且不再提供支持。桌面安装包不再内置它。
- **Mobile Web**：OpenClawd 风格远程对话控制，适合随时随地接管活跃会话。

---

## 快速开始

### 本地开发前置要求

- Node.js 22.12+
- npm

### 本地开发

```bash
git clone https://github.com/MrOrangeJJ/GyShell.git
cd GyShell
npm install
npm run dev
```

### 一句话理解 GyShell

`GyShell = 持续 AI 运行时 + 真实终端控制 + 随时人工接管。`

### Mobile Web 开发

```bash
npm run dev:mobile-web
```

---

## 纯命令 CLI（`gyll`）

`gyll` 让其他 agent（Claude Code、Codex、Cursor 等）通过自己的 bash 工具在 GyShell 中工作：在本地和 SSH 标签页里执行命令并得到输出和退出码、修改远程主机上的文件、应答交互式程序、让服务保持运行，以及把任务交给 GyShell 自己的 agent。它们运行的命令，你在标签页里都能看到。

先启动桌面端或 `gybackend`，并启用 WebSocket gateway：

```bash
gyll status
gyll exec -t web -- 'cd /srv/app && make test'
gyll agent run -- '在标签页 "web" 里运行测试并总结失败原因。'
gyll skill install   # 让读取 ~/.agents/skills 的 agent 学会使用
gyll skill install --dir ~/.claude/skills   # 让 Claude Code 学会使用
```

在桌面端，**设置 → 通用 → 供其他 Agent 使用的 gyll 技能** 可以一键安装和更新同一个技能。

在源码仓库中开发时，在每条命令前加上 `npm --silent run cli --`（直接运行 CLI 源码）；`npm run build:cli` 用于构建可分发的 CLI。

旧交互式 TUI 仍然处于废弃状态。桌面构建会携带不依赖系统 Node.js 的自包含 `gyll`：Windows 与 Linux 系统安装包自动提供命令，macOS 与 AppImage 则在首次启动/应用菜单中明确征求安装。GyShell 不会再向 shell profile 追加 PATH block。

**[阅读完整的 `gyll` 安装与使用教程 ->](./docs/cli-usage.md)**

---

## 架构说明（简版）

GyShell 采用严格分层：

- `packages/*`：承载实现逻辑。
- `apps/*`：仅承载组合、启动、构建壳层。
- 前端实现代码不放入 `packages/backend`。

核心运行链路（简化）：

1. `startElectronMain`（桌面组合入口）
2. `GatewayService`（会话运行时与跨传输编排）
3. `WebSocketGatewayControlService`（访问策略控制）
4. `WebSocketGatewayAdapter` / `ElectronWindowTransport`（传输层实现）
5. 纯命令 CLI 与 Mobile Web 客户端控制器（以及已废弃的历史 TUI）

详见：

- `docs/monorepo-architecture.md`
- `docs/build-commands.md`

## 隐私与更新策略

- 版本检查只请求本项目 GitHub 仓库中的 `version.json`。
- 不使用第三方自动更新接口。
- 版本检查是应用自动后台网络请求中的唯一来源。

## 延伸阅读

- 发布说明：[`changelogs/v3.2.0.md`](./changelogs/v3.2.0.md)（上一版本：[`changelogs/v3.1.0.md`](./changelogs/v3.1.0.md)）
- 终端经典视图与块视图：[`docs/terminal-views.md`](./docs/terminal-views.md)
- `gyll` 安装与使用：[`docs/cli-usage.md`](./docs/cli-usage.md)
- SSH 主机密钥、代理与服务器上的文件：[`docs/ssh-connections.md`](./docs/ssh-connections.md)
- 构建与打包命令矩阵：`docs/build-commands.md`
- Monorepo 边界与运行链路：`docs/monorepo-architecture.md`

---

## 构建与打包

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

完整命令矩阵与打包约束见 `docs/build-commands.md`。

---

## 许可证

项目使用 **CC BY-NC 4.0** 许可证。

特别鸣谢：参考与启发来源于 [Tabby](https://github.com/Eugeny/tabby)（MIT）。

---

**GyShell** - _会和你一起思考并执行的终端。_
