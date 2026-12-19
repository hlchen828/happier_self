<div align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/logotype-white.svg" />
    <img src=".github/logotype-black.svg" alt="Happier" width="340" />
  </picture>

  <h1>Happier · 增强定制版</h1>

  <p>在一个工作台里跟进多台机器上的 AI 编程会话，查看监督建议，直接操作远程浏览器。</p>

  <p>
    <a href="https://github.com/hlchen828/happier_self/releases/tag/custom-client-v0.2.24-20261218.02"><strong>下载定制客户端</strong></a> ·
    <a href="https://github.com/hlchen828/happier_self/tree/feat/stable-unified-memory-20261129">定制版源码</a> ·
    <a href="https://github.com/hlchen828/happier_self/tree/main">主分支源码</a> ·
    <a href="https://github.com/hlchen828/happier_self/compare/87aea336dab0ba98b187e32c59cc2fa15c2b677e..64051f6bdee9ba0c8712e07b5ed16b385315864c">查看代码差异</a>
  </p>
</div>

本仓库基于 [Happier](https://github.com/happier-dev/happier) 0.2 系列独立维护。**两个分支都支持子账号、邀请注册和机器授权。** 如果你需要多会话工作台、AI 监督或远程浏览器，请选择 `feat/stable-unified-memory-20261129` 定制分支。直接克隆仓库默认得到 `main`。

## ✨ 核心增强功能

| 功能 | 你可以做什么 |
| --- | --- |
| 🖥️ 多会话工作台 | 并排查看任务进展，优先处理等待回复或审批的会话。每张卡片保留独立草稿。 |
| 🤖 AI 自动监督 | 让监督 Agent 提供下一步建议，或在明确授权后按规则干预。 |
| 🔍 主动巡检 | 一次检查多个会话，查看建议和理由。检查已停止的会话时无需启动它。 |
| 🌐 远程浏览器 | 打开远程机器上的开发页面，让 AI 操作，也可以随时人工接管。 |
| 🧠 分布式记忆 | 一次搜索多台已授权机器上的历史内容，按来源机器查看结果。 |
| 🐾 Android 悬浮桌宠 | 使用其他应用时也能看到会话提醒，点击即可返回对应会话。 |
| ⚙️ 自定义模型网关 | 从兼容网关读取模型目录，选择模型支持的 Thinking 推理等级。 |
| 🗂️ 历史会话管理 | 按机器和工作目录查找非活跃或已归档的会话。 |

## 📊 主分支与增强定制版对比

下表比较本仓库的 [main · 87aea33](https://github.com/hlchen828/happier_self/tree/87aea336dab0ba98b187e32c59cc2fa15c2b677e) 和 [定制版 · 64051f6](https://github.com/hlchen828/happier_self/tree/64051f6bdee9ba0c8712e07b5ed16b385315864c)。上游官方项目的当前版本不在对比范围内。

✅ 两版共有　🟢 定制版新增　🔵 定制版调整或增强　— 该分支未提供此项功能

<details open>
<summary><strong>1. 基础能力与账号管理</strong></summary>

| 功能 | 主分支 | 增强定制版 |
| --- | --- | --- |
| Claude Code、Codex 等多种 Agent | ✅ 支持 | ✅ 支持 |
| Web、桌面端和移动端协同 | ✅ 支持 | ✅ 支持 |
| 自部署 Relay、端到端加密会话 | ✅ 支持 | ✅ 支持 |
| 多机器管理、独立子账号 | ✅ 支持 | ✅ 支持 |
| 邀请注册与预分配机器 | ✅ 支持 | ✅ 支持 |
| 受托机器管理 | 分配机器、运行会话 | 🔵 按授权使用监督、巡检和浏览器 |
| 会话停止、归档、删除 | 支持，权限取决于部署方式和会话身份 | 🔵 扩展会话管理员操作范围，执行时复核权限 |
| CLI 版本识别 | 常规版本判断 | 🔵 识别定制版本的构建标识，减少误判 |
| 产品更新 | 提供内置更新入口 | 🔵 由部署方统一升级，避免自动替换定制版 |

</details>

<details>
<summary><strong>2. 多会话工作台</strong></summary>

| 功能 | 主分支 | 增强定制版 |
| --- | --- | --- |
| 会话列表与独立聊天 | ✅ 支持 | ✅ 支持 |
| 多会话卡片工作台 | — | 🟢 宽屏可选 1～3 列，手机和窄屏使用单列 |
| 工作台默认排序 | — | 🟢 等待人工处理的会话优先，其余按实际进展排序 |
| 快捷筛选 | 常规会话列表 | 🔵 在工作台按状态、机器或工作目录筛选 |
| 卡片内交互 | — | 🟢 直接回复、审批，每张卡片独立保存草稿 |
| 紧凑布局 | — | 🟢 双行卡片头部，输入框从 1 行自动扩展至 4 行 |
| 同一文件写入冲突提醒 | — | 🟢 标记多张卡片上指向同一文件的待审批写入请求 |

冲突提醒适用于同一台机器上路径明确的 Edit、Write 和 MultiEdit 请求。提醒不会锁定文件。

</details>

<details>
<summary><strong>3. AI 自动监督与主动巡检</strong></summary>

| 功能 | 主分支 | 增强定制版 |
| --- | --- | --- |
| 人工查看与审批 | ✅ 支持 | ✅ 支持 |
| 独立监督 Agent | — | 🟢 可只观察并提供建议，也可按规则或在授权范围内执行干预 |
| 一键巡检 | — | 🟢 按当前筛选范围检查，或手动选中多个会话 |
| 历史会话只读巡检 | — | 🟢 无需启动已停止的目标会话 |
| 受托机器巡检 | — | 🟢 运行监督 Agent 的账号可检查有权管理的会话 |
| 建议与理由 | — | 🟢 在卡片中查看，采纳到草稿后可编辑再发送 |
| 批量接管 | — | 🟢 分步完成准备和授权，可单独撤销 |
| 监督经验与规则 | — | 🟢 管理干预规则和处理经验 |
| 监督配置恢复 | — | 🟢 重启后恢复配置，并重新校验授权 |

> 巡检会将所选会话的状态和可用标题或摘要发送给监督模型，可能产生费用。巡检和准备接管都不会授予控制权。自动干预需要处于隔离运行状态的兼容 Claude Agent SDK 会话及明确授权。

</details>

<details>
<summary><strong>4. AI 远程浏览器</strong></summary>

| 功能 | 主分支 | 增强定制版 |
| --- | --- | --- |
| 会话内嵌远程浏览器 | — | 🟢 在会话所在机器运行 Chromium，客户端实时查看和操作 |
| AI 操作与人工接管 | — | 🟢 新建时默认允许兼容 Agent 操作，人工接管即撤销 AI 控制权 |
| 鼠标、键盘与触屏 | — | 🟢 点击、拖动、滚动、中文输入、粘贴及移动端触控 |
| 页面跳转与窗口 | — | 🟢 跟随链接、新标签页和弹出窗口，支持处理网页原生弹窗 |
| 网站数据 | — | 🟢 新建浏览器默认隔离网站数据 |
| 后台资源回收 | — | 🟢 后台空闲 5 分钟暂停画面采集，默认空闲 30 分钟关闭工作区 |

例如，AI 在远程机器启动前端服务后，你可以在会话的浏览器面板打开 `http://localhost:3000`。这里的 `localhost` 指向运行浏览器的远程环境。

> **打开敏感页面前请检查控制权限。** 拥有控制权的 Agent 可以查看和操作已登录的页面。需要自己操作时，请先接管浏览器。

</details>

<details>
<summary><strong>5. 分布式记忆与模型管理</strong></summary>

| 功能 | 主分支 | 增强定制版 |
| --- | --- | --- |
| 机器本地记忆索引 | ✅ 支持 | ✅ 支持 |
| 历史记忆搜索 | 选择单台机器 | 🔵 在个人搜索页联合查询多台已授权机器 |
| 结果与覆盖范围 | 单机结果和状态 | 🔵 按机器分组，标明离线、未启用或查询失败的机器 |
| 原生会话文件来源 | — | 🟢 可配置来源目录和历史范围 |
| 记忆授权与采集 | 机器级设置 | 🔵 增加账号授权，由管理员管理采集范围 |
| Claude 兼容模型网关 | 支持兼容网关 | 🔵 改进模型目录识别和原生用户配置读取，优先使用显式认证配置 |
| Thinking 推理等级 | 支持标准模型能力字段 | 🔵 额外识别网关声明的 `reasoning_levels` |

每台机器独立保存索引。启用记忆搜索并完成授权后，个人搜索页汇总可访问机器的结果。离线机器的内容不会出现在本次搜索中。

</details>

<details>
<summary><strong>6. 历史会话与移动端体验</strong></summary>

| 功能 | 主分支 | 增强定制版 |
| --- | --- | --- |
| 非活跃会话 | 列表展示 | 🔵 按机器和工作目录分组，显示最后活跃时间，最近活跃的排在前面 |
| 归档会话 | 按归档时间列出 | 🔵 按机器和工作目录分组，保留历史机器信息 |
| 归档分页 | 基础分页 | 🔵 按归档时间和会话 ID 稳定分页 |
| 桌面端桌宠 | ✅ 支持 | ✅ 支持 |
| Android 系统悬浮桌宠 | — | 🟢 跨应用显示提醒，支持拖动和快捷打开会话 |
| Claude 聊天记录 | 常规展示 | 🔵 过滤部分内部提示，保留用户消息与工具结果 |

</details>

## 🏗️ 系统架构

```mermaid
flowchart TB
    subgraph Clients["客户端"]
        Web["Web 浏览器"]
        Mac["macOS 桌面端"]
        Win["Windows 桌面端"]
        Android["Android 移动端"]
    end
    Relay["自部署 Happier Relay<br/>账号与机器授权 · 会话路由<br/>权限校验"]
    Web <--> Relay
    Mac <--> Relay
    Win <--> Relay
    Android <--> Relay
    Relay <--> Daemon["会话机器上的 CLI / Daemon"]
    Daemon <--> Agents["Claude Code / Codex 等"]
    Daemon <--> Supervisor["AI 监督 Agent"]
    Daemon <--> Browser["远程 Chromium 浏览器"]
    Daemon <--> Memory["本地记忆索引"]
```

客户端通过 Relay 连接已授权的机器。AI 会话、远程浏览器和记忆索引都在对应机器上运行或保存。每台机器可按需启用监督、浏览器和记忆搜索。

## 📦 版本与下载

| 组件 | 定制版本 | 获取方式 |
| --- | --- | --- |
| Android ARM64 | `0.2.24+custom.composer.20261218.02` | [下载 APK](https://github.com/hlchen828/happier_self/releases/download/custom-client-v0.2.24-20261218.02/Happier_0.2.24%2Bcustom.composer.20261218.02_arm64.apk) |
| Windows x64 | `0.2.24+custom.composer.20261218.02` | [下载安装包](https://github.com/hlchen828/happier_self/releases/download/custom-client-v0.2.24-20261218.02/Happier_0.2.24%2Bcustom.composer.20261218.02_x64-setup.exe) |
| macOS、WebUI | `0.2.24+custom.composer.20261218.01` | [从定制版源码构建](https://github.com/hlchen828/happier_self/tree/64051f6bdee9ba0c8712e07b5ed16b385315864c/apps/ui) |
| CLI / Daemon | `0.2.23+custom.managed.20261217.02` | [从定制版源码构建](https://github.com/hlchen828/happier_self/tree/64051f6bdee9ba0c8712e07b5ed16b385315864c/apps/cli) |
| Relay Server | `0.2.23+custom.managed.20261217.02` | [从定制版源码构建](https://github.com/hlchen828/happier_self/tree/64051f6bdee9ba0c8712e07b5ed16b385315864c/apps/server) |

[全部发布版本](https://github.com/hlchen828/happier_self/releases) · [下载 SHA-256 校验文件](https://github.com/hlchen828/happier_self/releases/download/custom-client-v0.2.24-20261218.02/SHA256SUMS.txt)

### 使用注意事项

- 远程浏览器和受托监督需要配套的定制版 Relay 与 CLI，并启用对应服务端功能。仅安装客户端无法启用这些能力。
- 使用远程浏览器时，请打开活跃的端到端加密会话，并确保会话所在机器有可用的 Chrome 或 Chromium。
- Android 悬浮桌宠需要系统悬浮窗权限。APK 沿用定制版的 Android Debug 签名证书。Windows 安装包未使用 Authenticode 签名。
- 升级定制版请使用上方的定制安装包或定制源码。下方保留的原项目说明和下载链接指向上游发行渠道。

---

<div align="center">

  ### The multi-device control room to orchestrate teams of 100+ coding agents
  **From your phone, desktop and browser.**

  Claude Code, Codex, OpenCode, Pi and more, working together and in parallel on your own machines.

  Sessions can spawn subagents across agents: e.g. Claude asking Codex for a review, or Codex delegating work to Claude subagents. Switch agents mid-session. Approve, steer, review and commit from wherever you are.

  **Open source · Self-hostable · End-to-end encrypted**

  <p><a href="README.md">English</a> | <a href="README.ja.md">日本語</a> | <a href="README.zh-CN.md">简体中文</a> | <a href="README.ko.md">한국어</a> | <a href="README.es.md">Español</a> | <a href="README.tr.md">Türkçe</a></p>

  <p>
    <a href="#get-started">Get started</a> ·
    <a href="#downloads">Downloads</a> ·
    <a href="https://docs.happier.dev">Docs</a> ·
    <a href="#self-hosting">Self-host</a> ·
    <a href="https://discord.gg/W6Pb8KuHfg">Discord</a>
  </p>

  <p>
    <a href="LICENCE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue" /></a>
    <a href="https://happier.dev/download"><img alt="Downloads" src="https://img.shields.io/endpoint?url=https%3A%2F%2Fstats.happier.dev%2Fdownloads-badge.json" /></a>
    <a href="https://discord.gg/W6Pb8KuHfg"><img alt="Discord" src="https://img.shields.io/endpoint?url=https%3A%2F%2Fstats.happier.dev%2Fdiscord-badge.json" /></a>
    <a href="https://docs.happier.dev/releases"><img alt="Latest stable release" src="https://img.shields.io/npm/v/%40happier-dev%2Fcli?label=stable&color=2ea043" /></a>
  </p>

  <a href="https://github.com/happier-dev/happier/discussions/226"><strong>Latest Happier project update</strong></a>

  <p>Happier is free and open source.<br />
    You use your existing subscriptions and coding agents.</p>

  <p>
    <img src=".github/desktop-2000.png" alt="Happier desktop app: sessions, diffs and terminal in one window" width="100%" />
  </p>
  <p>
    <img src=".github/mobile-2000.png" alt="Happier mobile app: the same session from your phone" width="88%" />
  </p>

  <p><b>Built-in supported agents (& 30+ more)</b></p>
    <!-- .github/supported-agents-light.png and .github/supported-agents-dark.png are generated by scripts/generateSupportedAgentsStrip.mjs; regenerate them, do not hand-edit -->
<p align="center">
  <a href="https://happier.dev/agents">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/supported-agents-dark.png" />
      <img width="550" src=".github/supported-agents-light.png" alt="Agents supported by Happier: Claude Code, Codex, OpenCode, Gemini CLI, Auggie, Qwen Code, Kimi, Kilo, Kiro, Devin, Pi, GitHub Copilot, Cursor, Grok, FX, Droid and Antigravity" />
    </picture>
  </a>
</p>

<p>Any agent that speaks ACP can be added from the settings.</p>
</div>


## Get started

### 1. Install on your computer

The desktop app is the recommended way in: it sets up the CLI and the daemon for you.

<a href="https://happier.dev/download">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/download-desktop-white.svg" />
    <img width="186" height="45" alt="Download Happier for desktop: macOS, Windows, Linux" src=".github/download-desktop-white.svg" />
  </picture>
</a>
<br /><br />
<details>
<summary><b>Prefer the terminal?</b> Install the CLI and daemon without the desktop app</summary>

macOS/Linux:

```bash
curl -fsSL https://happier.dev/install | bash
```

Windows:

```powershell
iwr https://happier.dev/install.ps1 -useb | iex
```

If you specifically want the npm package instead: `npm install -g @happier-dev/cli` ([CLI docs](https://docs.happier.dev/apps/cli)).

</details>

<details>
<summary><b>Already use Claude Code, Codex or another coding agent?</b> Let it set Happier up with you</summary>

Paste this into your agent:

```text
Set up Happier on this computer by following https://docs.happier.dev/getting-started/agent-setup.mdx
Fetch that file raw (for example with curl) and follow it step by step with me.
```

It asks what it needs to know, confirms each change, and leaves the sign-in approval and your agent's own login to you. [Set up with your coding agent](https://docs.happier.dev/getting-started/agent-setup)

</details>

<details>
<summary><b>Use Grok Bot?</b> Install and manage Happier through Grok on X</summary>

Install the [Happier session control Grok Bot](https://x.ai/bot/eI3Gm7MjAxV_bgJ_MB0pk) on X. On first run it installs the Happier CLI on its own computer, pairs with your Happier Cloud account or self-hosted relay, and starts the daemon. You control how hands-on it is: watch only, assist, or drive sessions. [Grok Bot integration](https://docs.happier.dev/extending/grok-bot-integration)

</details>

<details>
<summary><b>Installing on a remote computer or devbox?</b> Set it up over SSH, from your machine</summary>

One command installs the CLI and the daemon on the remote host (release-signature verified) and registers it as one of your machines:

```bash
happier machine setup --ssh user@host
```

To sign the remote machine in without a browser on its side, run this from a machine where you are already signed in:

```bash
happier auth pair-remote --ssh user@host
```

Headless alternative on the remote host itself: `happier auth login --no-open --method web` prints an authorization URL you approve from any browser. [Machines and the daemon](https://docs.happier.dev/apps/daemon)

</details>

You sign in from the app, or on first run.

### 2. Add your phone

<table>
  <tr>
    <td align="center">
      <a href="https://happier.dev/appstore"><img width="135" height="39" alt="Download on the App Store" src="https://github.com/user-attachments/assets/45e31a11-cf6b-40a2-a083-6dc8d1f01291" /></a>
    </td>
    <td align="center">
      <a href="https://happier.dev/playstore"><img width="135" height="39" alt="Get it on Google Play" src="https://github.com/user-attachments/assets/acbba639-858f-4c74-85c7-92a4096efbf5" /></a>
    </td>
    <td align="center">
      <a href="https://happier.dev/apk"><b>Direct&nbsp;APK</b></a><br /><sub>stable release</sub>
    </td>
  </tr>
  <tr>
    <td align="center">
      <a href="https://happier.dev/appstore"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/qr-app-store-white.svg" /><img width="110" height="110" alt="App Store QR code" src=".github/qr-app-store-black.svg" /></picture></a>
    </td>
    <td align="center">
      <a href="https://happier.dev/playstore"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/qr-play-store-white.svg" /><img width="110" height="110" alt="Google Play QR code" src=".github/qr-play-store-black.svg" /></picture></a>
    </td>
    <td align="center">
      <a href="https://happier.dev/apk"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/qr-apk-white.svg" /><img width="110" height="110" alt="Direct APK QR code" src=".github/qr-apk-black.svg" /></picture></a>
    </td>
  </tr>
</table>

Sign in with the same account and your sessions, machines and settings are already there.

### 3. Start a session

**In the app →** Press **New session**, pick the machine, the folder and the agent. No terminal needed.

**Or in the terminal**, from any project folder:

```bash
happier            # Claude Code
happier codex      # Codex
happier opencode   # OpenCode
```

Either way, the session shows up everywhere at once: keep typing in the terminal, follow along and approve from your phone, review in the browser. `happier --help` lists the other agents and commands.

## What you can do

<h3 align="center">📱 Run your agents from your phone, desktop or the web</h3>

<p align="center">Start, steer, review and approve sessions from whichever device is in your hand. Sessions are cross-device, so you pick up the same session wherever you are, including Claude Code, Codex or OpenCode sessions already running on your machine. <a href="https://docs.happier.dev/sessions/continuing-a-session">Continuing a session</a></p>

<p align="center"><img src=".github/screenshots/session.png" width="640" alt="A Happier session showing the agent thinking, tool calls and the final reply" /></p>

<br/>

<h3 align="center">🖥️ Orchestrate parallel sessions across machines</h3>

<p align="center">Run as many sessions as you like and pick the machine, folder, agent and model for each one. Follow all of them from one list, whichever machine they run on. <a href="https://docs.happier.dev/sessions/new-session-shortcuts">Starting a session</a> · <a href="https://docs.happier.dev/apps/daemon">Machines and the daemon</a></p>

<p align="center"><img src=".github/screenshots/session-list.png" width="360" alt="Session list with several sessions running in parallel" /></p>

<br/>

<h3 align="center">🔄 Switch agents mid-session</h3>

<p align="center">Move a session from Claude to Codex, or back, in place. The session keeps its id, history and settings, and the arriving agent gets a summary of the recent conversation. <a href="https://docs.happier.dev/sessions/continue-with-another-agent">Continue with another agent</a></p>

<p align="center"><img src=".github/screenshots/agent-switch.png" width="380" alt="Agent and model picker with OpenCode, Claude, Codex and other agents" /></p>

<br/>

<h3 align="center">🔔 An inbox for what needs you</h3>

<p align="center">Permission requests, agent questions and unread sessions gather in one attention center across all sessions and machines. A push notification opens the exact session that asked. <a href="https://docs.happier.dev/sessions/inbox-and-approvals">Inbox and approvals</a></p>

<p align="center"><img src=".github/screenshots/inbox-popover.png" width="300" alt="Needs attention inbox with sessions waiting on you" /></p>

<br/>

<h3 align="center">📝 Review diffs and send notes back</h3>

<p align="center">Browse your agent's changes and mark the exact lines you want addressed. Send the notes straight back to the same session or to a new one. <a href="https://docs.happier.dev/code/review-comments">Review comments</a></p>

<p align="center"><img src=".github/screenshots/diff-short.png" width="640" alt="Diff review of an agent change" /></p>

<br/>

<h3 align="center">🌿 Git and worktrees from any device</h3>

<p align="center">Stage, commit, push, branch and open pull requests without leaving the app. Start a session in its own Git worktree from any local or remote branch, or in the folder you are already in. <a href="https://docs.happier.dev/code/git">Git</a> · <a href="https://docs.happier.dev/sessions/new-session-shortcuts">New session options</a></p>

<p align="center"><img src=".github/screenshots/git.png" width="600" alt="Review diff with stage buttons next to the Git panel with changed files and a commit message field"></p>

<br/>

<h3 align="center">📬 Queue it, steer it</h3>

<p align="center">Queue messages while the agent works and reorder or edit them before they run. Steer a running turn without interrupting it. <a href="https://docs.happier.dev/sessions/steering">Steering</a> · <a href="https://docs.happier.dev/sessions/pending-queue">Pending queue</a></p>

<p align="center"><img src=".github/screenshots/queue.png" width="640" alt="Pending queue with messages waiting while the agent works" /></p>

<br/>

<h3 align="center">🪪 Subscriptions, account pools and usage limits</h3>

<p align="center">Connect several accounts you own for the same service and group them in a pool. With automatic switching turned on, a pool moves sessions to another account when one hits a usage limit or its sign-in expires, so the work keeps going. When there is nowhere to switch, Claude sessions resume on their own once the limit resets. <a href="https://docs.happier.dev/accounts/connected-services">Connected services and pools</a> · <a href="https://happier.dev/features/usage-limits">Usage limits</a></p>

<p align="center"><img src=".github/screenshots/account-pools.png" width="390" alt="Account pools list with an automatic and a manual pool and a Create pool button" /></p>

<br/>

<h3 align="center">📊 Track your accounts usage</h3>

<p align="center">See how much is left on each of your connected accounts and subscriptions. For a Claude subscription that means the 5-hour and weekly limits, with the time until each one resets. <a href="https://docs.happier.dev/accounts/connected-services">Connected services</a></p>

<p align="center"><img src=".github/screenshots/account-usage.png" width="420" alt="Claude subscription usage card with 5-hour and weekly limits and reset times" /></p>

<br/>

<h3 align="center">🤝 Subagents across agents</h3>

<p align="center">A session can hand work to another agent. Claude can start a review, plan or delegate run on Codex, for example, and you follow every run from the Agents tab in the session. <a href="https://docs.happier.dev/extending/subagents">Delegated work</a></p>

<p align="center"><img src=".github/screenshots/subagents.png" width="480" alt="Agents panel listing working and finished subagents" /></p>

<br/>

<h3 align="center">🗂️ Files, editor and terminal</h3>

<p align="center">Browse, search and edit the files in a session's folder from any device. Open a terminal on the connected machine when you need a quick command. <a href="https://docs.happier.dev/code/files-and-editor">Files and editor</a> · <a href="https://docs.happier.dev/extras/embedded-terminal">Embedded terminal</a></p>

<p align="center"><img src=".github/screenshots/files-terminal.png" width="560" alt="File editor open on a project file next to the project file list" /></p>

<br/>

<h3 align="center">⌨️ Love the terminal? Keep using it!</h3>

<p align="center">Run Claude Code, Codex or OpenCode in their own terminal UIs. Happier mirrors those sessions to every device, so you can follow along, send messages and approve from anywhere. <a href="https://docs.happier.dev/sessions/claude-unified-terminal">Claude unified terminal</a></p>


<br/>

<h3 align="center">🎙️ Voice</h3>

<p align="center">The voice assistant follows your running sessions, answers permission requests for you and sends the messages you dictate. Use realtime ElevenLabs voice, or build a local pipeline from on-device speech, OpenAI-compatible endpoints, Google Gemini and Google Cloud, or Kokoro. <a href="https://docs.happier.dev/voice">Voice</a></p>

<p align="center">
<picture><source media="(prefers-color-scheme: dark)" srcset=".github/screenshots/voice/elevenlabs-dark.svg"><img src=".github/screenshots/voice/elevenlabs-light.svg" height="32" alt="ElevenLabs"></picture>&nbsp;&nbsp;&nbsp;
<picture><source media="(prefers-color-scheme: dark)" srcset=".github/screenshots/voice/openai-dark.svg"><img src=".github/screenshots/voice/openai-light.svg" height="32" alt="OpenAI"></picture>&nbsp;&nbsp;&nbsp;
<picture><source media="(prefers-color-scheme: dark)" srcset=".github/screenshots/voice/googlegemini-dark.svg"><img src=".github/screenshots/voice/googlegemini-light.svg" height="32" alt="Google Gemini"></picture>&nbsp;&nbsp;&nbsp;
<picture><source media="(prefers-color-scheme: dark)" srcset=".github/screenshots/voice/googlecloud-dark.svg"><img src=".github/screenshots/voice/googlecloud-light.svg" height="32" alt="Google Cloud"></picture>
</p>

<br/>

### Also in the box

- **Session handoff.** Move a live Claude Code or OpenCode session to another machine and bring the working tree along if you want it. [Session handoff](https://docs.happier.dev/sessions/session-handoff)
- **Session sharing.** Invite someone with view or edit access, or publish a read-only public link. [Session sharing](https://docs.happier.dev/accounts/session-sharing)
- **Happier as an MCP server.** `happier mcp serve` lets any MCP host create sessions, send messages and run session actions. [Happier as an MCP server](https://docs.happier.dev/extending/happier-as-mcp-server) · [CLI](https://docs.happier.dev/apps/cli)
- **Grok Bot integration.** Install and manage Happier sessions through Grok on X — setup, monitoring, and session control in one shareable bot. [Grok Bot integration](https://docs.happier.dev/extending/grok-bot-integration)
- **MCP servers, configured once.** Use them with every agent on every machine. [MCP servers](https://docs.happier.dev/extending/mcp-servers)
- **Add a machine over SSH** from the app or the CLI. [Machines and the daemon](https://docs.happier.dev/apps/daemon)
- **Self-hosting.** The self-hosted relay runs the same apps, encryption and features. [Self-hosting](https://docs.happier.dev/self-hosting)
- **End-to-end encryption.** Content is encrypted on your devices by default. [Security](#security)

Step-by-step guides live at [guides.happier.dev](https://guides.happier.dev).

## How Happier works

```
      Phone           Desktop          Browser
        │                │                │
        └────────────────┼────────────────┘
                         │
                         ▼
          Happier relay (hosted or yours)
        syncs end-to-end encrypted sessions
          between your devices and machines
                         │
                         ▼
      Your machines (laptop, desktop, VPS, dev box)
        the Happier daemon starts and manages
          agent processes where your code lives
                         │
                         ▼
      Claude Code · Codex · OpenCode · Pi · ...
        each agent talks to its own model
                provider directly
```

The relay stores and forwards content it cannot read: session content is encrypted on your devices before it reaches the server. The server only processes what routing needs, such as session ids, timestamps, turn status and usage metadata. Your agents keep talking to their model providers directly.

## Self-hosting

Run your own relay with one command:

```bash
happier relay host install --mode system
```

This installs and updates a managed relay service on the current machine. For a remote host: `happier relay host install --ssh user@host --mode system`.

The [self-hosting docs](https://docs.happier.dev/self-hosting/self-host-runtime) (also reachable at [happier.dev/self-host](https://happier.dev/self-host)) cover the details, with [Docker](https://docs.happier.dev/self-hosting/docker) and [Proxmox](https://happier.dev/self-hosting/proxmox) as alternatives.

## Sub-accounts and managed machines

A self-hosted relay can hand *specific machines* to a sub-account instead of the whole
account. The administrator preauthorizes machines on the invitation; the sub-account
sees only those machines and can run sessions on them. Nothing on the machine is a copy
of the administrator's credentials.

### Before you start

- The relay must advertise `accounts.machineAccess` and `accounts.inviteMachineAssignment`
  (`curl -s https://your-relay/v1/features`). Both turn on automatically once the relay is
  configured with an administrator public key.
- **Only managed machines can be preassigned.** A machine still using pre-managed (legacy)
  credentials has no independent identity, so it never appears in the invitation picker.
  Enroll it first, as described in option B below.
- The CLI must be a build that includes managed machine access. Check it before relying on
  it — `happier auth enroll` with no arguments must answer
  `A machine invitation is required: ...`, not an unknown-command error.

### Enroll a new machine

1. As the administrator, open **Settings → Managed accounts → Invite**, pick
   **Machine invitation**, set an expiry and create it. The token is shown once.
2. On the target machine, enroll into a dedicated home so nothing existing is touched:

   ```bash
   HAPPIER_HOME_DIR=~/.happier-managed happier auth enroll \
     --server-url https://your-relay --persist --invite '<token>'
   ```

   Expected output: `Machine identity enrolled. Start the daemon to register this machine.`
3. Start the daemon from that same home:

   ```bash
   HAPPIER_HOME_DIR=~/.happier-managed happier daemon start
   ```

   Registration happens here. Until the daemon connects, the machine does not exist in
   the picker, so an enrollment without a running daemon looks like nothing happened.
4. Back in **Settings → Managed accounts → Invite**, create a **Member invitation**, open
   **Invite machines**, select the machine, create the invitation and send the token to
   the sub-account.
5. The sub-account opens `https://your-relay/join`, redeems the token and finds the
   machine under **Settings → Machines**. While the machine's daemon is online the entry
   goes from *Waiting for encryption keys* to ready within seconds; while it is offline it
   stays pending and fills in when it reconnects. Neither side needs a restart.

#### One command instead of steps 2–3

[`scripts/self-host/enroll-managed-machine.sh`](scripts/self-host/enroll-managed-machine.sh)
does the same work on macOS and Linux: it resolves a Node runtime, installs the CLI payload
into a private directory, checks that the build supports managed enrollment, enrolls into a
dedicated home, and starts the daemon.

```bash
HAPPIER_MACHINE_INVITE='<token>' \
  ./enroll-managed-machine.sh --relay https://your-relay \
  --cli-tarball https://your-host/happier-cli-managed.tgz \
  --cli-tarball-sha256 '<sha256>'
```

- `--cli-tarball` is a `tar.gz` of the build's `dist/`, `bin/` and `scripts/`. Any static host
  works — the relay can serve it, or you can point at a file path. Without it the script uses
  a payload already installed in `--cli-dir`.
- `--cli-tarball-sha256 <hex>` pins the payload. Use it whenever the tarball is fetched over
  the network, so a tampered or truncated download fails before anything is extracted.
- The dependency closure comes from npm by default (`--deps-from-npm`, pinned through
  `--npm-cli-version`); `--deps-from <dir-or-user@host:path>` reuses an existing
  `node_modules` instead, which is what an air-gapped host needs.
- The token is read from `HAPPIER_MACHINE_INVITE` or prompted for, so it never appears in
  the process list. `--invite` exists for automation and is less private.
- `--service` requests a launchd/systemd user service. On macOS this is login startup,
  not startup before anyone signs in. An existing service owned by another Happier home can
  block installation; do not remove or replace it to make the installer proceed.
- `--check` runs the environment and payload checks and exits without touching the account.
- Re-running the script leaves an already-enrolled home alone and ensures the daemon is
  running. Installing a service is a separate step and can fail; check the command's exit
  status and the actual service state.

### A machine that already runs the old CLI

Existing installations keep working. You choose whether that machine can also be shared:

**A. Leave it exactly as it is.** The current daemon keeps running with its current
credentials and nothing is migrated. The machine stays private to the administrator,
because a legacy machine has no per-machine identity and therefore cannot be listed in an
invitation. Choose this when the machine should not be shared.

**B. Add a managed identity next to it.** The old setup stays untouched; the managed
identity lives beside it in its own home:

1. Create a **Machine invitation** as above.
2. Enroll into a dedicated home — never the default one. `auth enroll` refuses to run when
   the target home already has credentials, and that refusal is what protects the old
   identity:

   ```bash
   HAPPIER_HOME_DIR=~/.happier-managed happier auth enroll \
     --server-url https://your-relay --persist --invite '<token>'
   HAPPIER_HOME_DIR=~/.happier-managed happier daemon start
   ```

3. Both daemons now run side by side. They use separate homes, control ports and state
   files, and daemon ownership is scoped per installation, so neither replaces the other.
   Confirm with `ps` plus `HAPPIER_HOME_DIR=... happier daemon status` under each home.
4. The machine appears in the invitation picker from then on.

For long-term use, check the managed build's `happier daemon service list` and preview
`happier daemon service install --dry-run` with the dedicated `HAPPIER_HOME_DIR` before
installing automatic startup. A manually running daemon may need an explicit takeover,
and a service owned by another Happier home can block installation even with a different
instance label. Do not remove, overwrite or take over the old home's service.

On macOS, a LaunchAgent starts when its user logs in; it does not provide unattended
startup before login. If `gui/<uid>` is unavailable in the current SSH session, immediate
activation is blocked. A service file alone is not proof of a running service: confirm the
launchd PID matches the managed daemon's state and that it reconnects to the relay. This
installer does not provide a separate service-manager bypass for coexisting homes.

### What a managed machine stores

Only its own material: `servers/<relay>/auth/machine-identity.key` (a 32-byte signing
seed created exclusively, `0600`), `servers/<relay>/access.key` (its own machine token,
content public key and machine key, `0600`), plus daemon state, logs and caches. It holds
no administrator credential, no sub-account credential, no other machine's key, and no
plaintext content key. The machine's data key is generated locally when it first registers
and reused afterwards; it leaves the machine only as an envelope sealed for each
authorized recipient, and only that envelope is stored on the relay.

### Common errors

| Message | Cause |
| --- | --- |
| `This relay already has local credentials. Use a separate HAPPIER_HOME_DIR ...` | You pointed enrollment at a home that is already signed in. Use a dedicated home; do not delete the existing credentials. |
| `This relay does not support managed-machine invitations.` | The relay does not advertise `accounts.machineAccess`, usually because no administrator public key is configured. |
| `This invitation did not enroll a machine identity.` | The token was a member invitation. Create a **Machine invitation** instead. |
| `Cannot find module .../scripts/...` | The CLI tree is incomplete. Copy the whole package (`bin`, `dist`, `scripts`, `node_modules`), not just `dist`. |

### Security note

A managed daemon runs as the OS user that started it, and sessions it hosts run as that
user. Authorizing a machine therefore grants the sub-account code execution as that user.
Do not share a machine that runs your relay, your production database, or holds other
credentials — put shared work on a dedicated machine or a dedicated OS user instead.

## Security

- **Content is end-to-end encrypted by default.** Code, prompts, messages and transcripts are encrypted on your devices before they ever reach a server. [Encryption](https://docs.happier.dev/security/encryption)
- **The server processes routing metadata.** Session ids, timestamps, turn status and usage metadata are visible to the relay so it can sync your devices.
- **Self-host operators choose their storage policy.** A self-hosted server can be configured with other storage policies for its deployment. [Server encryption settings](https://docs.happier.dev/self-hosting/encryption)
- **Model traffic stays with your agents.** Each agent talks to its own model provider directly.

More in the [security docs](https://docs.happier.dev/security).

## Downloads

| Platform | Get it |
| --- | --- |
| iOS | [App Store](https://apps.apple.com/app/happier-claude-codex-opencode/id6758554297) |
| Android | [Google Play](https://happier.dev/playstore) · [APK](https://happier.dev/apk) |
| macOS · Windows · Linux (desktop app) | [happier.dev/download](https://happier.dev/download) · [all desktop builds](https://github.com/happier-dev/happier/releases/tag/ui-desktop-stable) |
| Web | [cloud.happier.dev](https://cloud.happier.dev) |
| CLI (macOS, Linux) | `curl -fsSL https://happier.dev/install \| bash` |
| CLI (Windows) | `iwr https://happier.dev/install.ps1 -useb \| iex` |

Release notes live in the [changelog](https://docs.happier.dev/releases).

### Release channels and nightly builds

Everything above installs the **stable** channel. Two faster channels ship
ahead of it, and they install side by side (`happier`, `hprev`, `hdev`), so
trying one never breaks your stable setup:

- **preview**: new features land here first, ahead of stable.
- **dev**: nightly builds of the latest changes. Can contain partial commits
  and can break at any moment.

<details>
<summary><b>Install preview or dev builds</b></summary>

Preview (macOS/Linux, then Windows):

```bash
curl -fsSL https://happier.dev/install-preview | bash
```

```powershell
iwr https://happier.dev/install-preview.ps1 -useb | iex
```

Dev:

```bash
curl -fsSL https://happier.dev/install-dev | bash
```

```powershell
iwr https://happier.dev/install-dev.ps1 -useb | iex
```

Then run **`hprev`** or **`hdev`** instead of `happier`. If you want `happier`
to map to your dev lane, add `alias happier='hdev'` to your `.bashrc`/`.zshrc`.

On `dev` you must run everything from the dev releases (CLI, app, daemon and
server): the hosted cloud (cloud.happier.dev) runs `stable`, so `preview` and `dev` features may not work
against it, and `dev` has no hosted web app (self-host the dev server to use
the dev web UI).

Mobile and server dev builds:

- [iOS TestFlight](https://testflight.apple.com/join/PyRCsaS3)
- [Android dev APK](https://github.com/happier-dev/happier/releases/download/ui-mobile-dev/happier-dev-android.apk)
- Server images: [Docker Hub `happierdev/relay-server:dev`](https://hub.docker.com/repository/docker/happierdev/relay-server/tags/dev) · [GHCR](https://github.com/happier-dev/happier/pkgs/container/relay-server)
- Dev box (CLI + daemon + agents preinstalled): [Docker Hub `happierdev/dev-box:dev`](https://hub.docker.com/repository/docker/happierdev/dev-box/tags/dev)

</details>

How channels map to release tags and how each install method updates:
[docs.happier.dev/releases/updates](https://docs.happier.dev/releases/updates).

## Community and contributing

Happier is built in the open, and it grows through real feedback. If something feels broken, missing or awkward, we want to hear about it.

- Bugs, with repro steps: [GitHub issues](https://github.com/happier-dev/happier/issues)
- Ideas and design questions: [GitHub discussions](https://github.com/happier-dev/happier/discussions)
- News, questions and quick feedback: [Discord](https://discord.gg/W6Pb8KuHfg)
- Code, docs and development setup: [CONTRIBUTING.md](CONTRIBUTING.md)

A clear issue is often worth more than a pull request: say what you did, what you expected, and what happened instead.

## Why “Happier”?

We originally started as contributors to [Happy](https://github.com/slopus/happy), submitting fixes, improvements, and new features upstream.

We were using it daily for work and genuinely loved the concept.
Over time, we realized that our own needs required faster iteration that we could not comfortably explore within the main project.

So we started building them for ourselves.

After weeks of refining, fixing, and extending the foundation, we decided to share Happier so others could try it, use it, and help shape what comes next.

Happier is about exploring a faster-moving, more collaborative direction, while remaining deeply grateful for the foundation Happy provided. We loved and still love Happy. ❤️ Happier would not exist without it.

<div align="center">
<hr />
Built in Switzerland. MIT licensed.

Not affiliated with or endorsed by Anthropic, OpenAI, or Google.
</div>
