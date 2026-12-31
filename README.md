<div align="center">
  <img src="assets/icon.png" alt="ModelDeck icon" width="80" height="80" />
  <h1>ModelDeck</h1>
  <p><strong>Multi-host AI model console, live segmented quota strip &amp; hybrid preset deck for all your Orca bots.</strong></p>

  <p>
    <a href="https://github.com/tonyhe109/model-deck/releases"><img src="https://img.shields.io/badge/version-0.3.1-5849d9?style=flat-square" alt="Version 0.3.1" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-058578?style=flat-square" alt="MIT License" /></a>
    <a href="https://orca.dev/plugins/tonyhe109/model-deck"><img src="https://img.shields.io/badge/Orca-Plugin-6253e5?style=flat-square" alt="Orca Plugin" /></a>
  </p>

  <p>
    <a href="https://orca.dev/plugins/tonyhe109/model-deck"><strong>Install in Orca Marketplace →</strong></a>
    &nbsp;·&nbsp;
    <a href="#key-features">Key Features</a>
    &nbsp;·&nbsp;
    <a href="#permissions--privacy">Permissions &amp; Privacy</a>
    &nbsp;·&nbsp;
    <a href="#简体中文简介">简体中文</a>
  </p>
</div>

<p align="center">
  <img src="assets/preview.png" alt="ModelDeck overview showing multi-host switcher, live segmented quota bars, daily token usage, and staged bot switches" width="100%" />
</p>

---

## Why ModelDeck?

When you run a team of Orca bots across multiple engines (`Antigravity / Gemini`, `Codex`, `Claude Code`, `OpenCode`, etc.) and paired machines, keeping every bot on the right model—and watching quotas before you hit a wall—quickly gets tedious.

| Workflow | Managing Bots One by One | With **ModelDeck** |
| --- | --- | --- |
| **Compare live bot configs** | Open each bot's settings individually | One crisp matrix showing every bot's engine, model &amp; 4-level effort dots |
| **Monitor engine quotas** | Switch between account screens &amp; CLI outputs | Single-row segmented quota strip with reset countdowns &amp; multi-window breakdown |
| **Rebalance models fast** | Repeat clicks per bot with no preview | Stage single or batch edits, preview diffs, or load a saved hybrid preset before confirming |
| **Multi-host fleets** | Jump across servers &amp; risk mixing settings | Strict host isolation (`Local` vs. paired remote hosts) with honest write-only boundaries |
| **Track daily token spend** | Inspect logs manually | Local-timezone daily token rollup + one-click `Tokens today ↑↓` sorting |

---

## Key Features

- **Multi-Host Discovery &amp; Strict Isolation**:
  - Automatically discovers your local Orca host alongside paired remote hosts (`orca bot list`, `orca environment list`, `orca host list`).
  - Strictly isolates local state from remote machines: remote hosts never read local SQLite defaults or local token logs, push updates via `orca bot set --environment <selector>`, and track recently sent configs as `Applied`.
- **Hybrid Mix &amp; Per-Host Presets (Preview Before Apply)**:
  - Zero hardcoded bots or presets—dynamically adapts to your installed engines and bots.
  - Mix engines freely (e.g., Gemini for planning, Codex for coding, Claude for design) and save, overwrite, or delete per-host presets. Selecting a preset stages changes for review before anything is written.
- **3-in-1 Native Model &amp; Effort Popover**:
  - Pick engine, model, and reasoning effort in one viewport-aware popover (auto-flips upward near the bottom edge) with cross-engine instant search, on-demand catalog sync, batch editing for selected bots, and silent degradation for unconfigured engines.
- **Live Segmented Quota Energy Strip**:
  - Displays real-time remaining percentages, 16-segment energy bars, and reset countdowns inline—with hover tooltips for multi-window details and an **All quotas** modal covering every installed engine.
- **Daily Token Rollup, Sorting &amp; Hover Quick-Peek**:
  - Aggregates today's local token usage per bot and across the entire fleet, supports clickable **`Tokens today ↑↓`** sorting, and opens a buffered Hover Quick-Peek card showing `SOUL.md` positioning, token breakdown, active chats, and one-click **Open Bot Home**.
- **Built-in Version Check &amp; One-Click Update**:
  - Subtle `v0.3.1` version badge in the top bar with silent, 12-hour cached GitHub release checks (completely offline-safe, zero warning spam). When a newer version is released, a compact `↑ vX.Y.Z` pill lights up with release notes and one-click marketplace updating (respecting Orca's permission-approval guardrails).
- **Automatic Bilingual UI (`English` / `简体中文`) &amp; Light/Dark Themes**:
  - Automatically follows Orca's UI language and Light/Dark theme, with an instant `EN / 中` switcher right in the header.

<p align="center">
  <img src="assets/screenshot-filter.png" alt="ModelDeck English UI with grouped engine and model filter dropdown" width="100%" />
</p>

---

## Installation

### 1. From Orca Marketplace (Recommended)

Open **Settings → Plugins → Browse** in Orca, search for **`ModelDeck`**, and click **Install**.

### 2. Open Directly in Orca

Visit **[https://orca.dev/plugins/tonyhe109/model-deck](https://orca.dev/plugins/tonyhe109/model-deck)** to open ModelDeck directly in your Orca desktop app.

### 3. Via Orca CLI

```bash
orca plugin install tonyhe109/model-deck --json
```

> Because ModelDeck uses the `trusted-worker` profile, Orca displays the exact capabilities requested and asks for your explicit approval before enabling it.

---

## Permissions &amp; Privacy

ModelDeck keeps all of your bot data, configs, and token metrics **100% local**. The **only** outbound network request is an optional, read-only check against GitHub's public API (`api.github.com/repos/tonyhe109/model-deck/releases/latest`, falling back to `/tags`) to compare the latest release tag once every 12 hours—it sends **zero** bot names, token counts, host identifiers, or local config data, times out after 5 seconds, and degrades completely silently when offline.

| Profile / Capability | Why ModelDeck Requests It |
| --- | --- |
| `trusted-worker` | Runs a local Node.js worker to invoke official Orca CLI commands (`orca bot list`, `orca environment list`, `orca host list`, `orca agent installed`, `orca agent models`, `orca account list`, `orca bot set`, `orca plugin list`, `orca plugin update`) and read local session metrics strictly in read-only mode (`mode=ro`). |
| `storage:own` | Persists your per-host saved presets, cached UI locale, recently applied remote configs, and 12-hour update-check cache inside the plugin's isolated storage folder. |
| `notifications:show` | Displays local desktop notifications when presets are applied via Command Palette commands. |

---

## Development &amp; Verification

```bash
orca plugin types . --json
npx --yes -p typescript tsc -p .
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin inspect . --json
```

---

## 简体中文简介

**ModelDeck v0.3.1** 是面向 Orca 多主机、多 Bot 用户的紫靛主视觉模型控制台、混搭方案面板与实时配额监控插件：

- **多主机隔离控制**：统一管理本机与已配对远端主机的 Bot，严格隔离本机与远端数据，远端清晰标明只写边界。
- **自由混搭编排与方案预设**：按主机保存、覆盖、删除单引擎或跨引擎混搭方案，预选预览后再确认写入。
- **三合一原生 Popover + 批量编辑**：在一枚自适应弹层内同时选择引擎、模型与推理等级，支持跨引擎搜索、手动同步目录与勾选批量赋值。
- **实时配额能量条 + 今日 Token 汇总排序**：单行 16 格微格能量条直览各引擎剩余配额与重置倒计时；列表实时汇总今日 Token 总量，支持点击「今日 Token ↑↓」排序与悬停速览卡直达 Bot 主页。
- **版本提醒与一键更新**：顶栏轻量化 `v0.3.1` 标签 + 后台 12 小时静默检查新版本（断网零报错、零弹窗）；发现新版时亮起 `↑ vX.Y.Z` 胶囊，支持市场版一键更新与权限确认温和引导，本地目录版自动保护不误触发。
- **自动双语 &amp; 浅/深双主题**：默认跟随 Orca 界面语言与明暗主题，支持顶栏一键切换 `EN / 中`。
- **零新增权限、隐私透明**：仅使用 `storage:own` 与 `notifications:show`，全部本地采集均为只读，仅向 GitHub 公开接口只读查询 `tonyhe109/model-deck` 最新版本号，绝不上传任何本地 Bot 或 Token 数据。

## License

[MIT](./LICENSE)
