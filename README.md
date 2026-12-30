# ModelDeck

**Multi-host AI model deck, indigo quota strip, grouped model filter, daily token sorting & hybrid preset switcher for all your Orca bots.**

ModelDeck gives you a crisp, uncluttered control deck in Orca's sidebar to inspect, filter, mix, save, and switch the agent engine, default model, and reasoning effort across your **local host** and **paired remote hosts**—with live engine quota bars and per-bot daily token usage always at hand.

---

## What's New in v0.3.0

- **Redesigned Indigo / Violet Visual Language (Light & Dark Themes)**:
  - Clean airy layout anchored by the layered indigo brand mark, soft lavender-indigo quota strip, and crisp tabular typography adapted to both Light and Dark Orca themes.
- **Unified Top Bar & Host Dropdown**:
  - Compact host dropdown (`Local · <hostname>` / remote hosts) with per-host bot counts and unsaved-change indicators, paired with instant search, manual refresh, and `中 / EN` language toggle (automatically following Orca's UI language by default).
- **Single-Row Engine Quota Energy Strip + Full Breakdown Modal**:
  - Displays live remaining percentages, micro-segmented energy bars, and reset countdowns inline, with hover tooltips for multi-window breakdowns and `All quotas N >` to inspect every installed engine and quota window.
  - On remote hosts, honestly surfaces the write-only boundary (`Remote · write only`) without mixing local quotas or local defaults.
- **Sticky Plan & Primary Action Row**:
  - Left side: Preset selector dropdown (click to stage/preview without immediate writes) + `Save preset` modal supporting save, overwrite, and delete per host.
  - Right side: `Reset` + primary indigo `Switch N bots` (or `Send N bots` on remote hosts) with a dedicated Review & Confirm modal before executing changes.
- **Enhanced Bot Matrix**:
  - Header bar with **Today's Total Tokens** rollup, dynamic installed-engine quick filters, `Changes` filter, and a grouped **`Models ∨`** dropdown filtering by current default engine and model.
  - **Clickable `Tokens today ↑↓` Sorting** (default order → highest first → lowest first), real bot avatars, 380ms/150ms buffered Hover Quick-Peek cards with one-click **Open Bot Home**, prefix-stripped model names + **4 semantic color-coded effort dots** (`Low` / `Med` / `High` / `Extra`), per-row `→` / `↺` reset controls, and viewport-aware 3-in-1 Model & Effort picker popovers (automatically flipping upward near the bottom edge).

---

## Features

- **All Bots in One Clean Matrix**:
  - Real local bot avatars (uploaded `avatar.png`, bundled Orca mascot, emoji, or monogram), paused indicator, and one-click **Open Bot Home** jump.
  - **Daily Token Tracking & Sorting**: Aggregates local-timezone token usage since midnight (`00:00`) per bot and across all local bots, with input/output/cache + call-count breakdowns on hover and one-click column sorting.
  - **Buffered Hover Quick-Peek Card**: Hover a local bot identity (`380ms` open / `150ms` close buffer) to view its `SOUL.md` positioning summary, current default configuration, daily token breakdown, active chat count, and a direct jump button.
  - **Live vs. Target Diff**: Strips redundant brand prefixes (`Gemini`, `GPT-`, `Claude`), renders 4 color-coded semantic effort dots, highlights modified targets in pale indigo, and lets you revert individual rows or all staged edits at once.
- **Multi-Host Discovery & Strict Isolation**:
  - Discovers your local machine alongside paired remote Orca hosts (`orca bot list --json`, `orca environment list --json`, `orca host list --json`).
  - Strictly isolates local bots from remote hosts: remote bots never read local `profile-state.db` defaults or local token logs, write via `orca bot set --environment <selector>`, and remember recently pushed configs locally as `Applied`.
- **Hybrid Preset Deck (Preview Before Apply)**:
  - Zero hardcoded bots or presets—dynamically adapts to your bots and installed engines.
  - Save, overwrite, or delete per-host single-engine or hybrid presets in plugin-scoped storage.
- **3-in-1 Model & Effort Picker + Batch Editing**:
  - Select multiple bots to switch the toolbar into batch-assignment mode.
  - Search across all installed engines and models, sync the latest catalog on demand, and dial reasoning effort with an adaptive pill slider (with silent degradation for unconfigured engines).
- **Status Bar & Command Palette**:
  - Live status bar summary showing the active local preset or engine mix (`ModelDeck`).
  - Commands:
    - `ModelDeck: Open Panel`
    - `ModelDeck: Refresh Bots & Quotas`
    - `ModelDeck: Apply Saved Preset`

---

## Permissions & Privacy

ModelDeck runs **100% locally** with **zero external network calls or telemetry**. v0.3.0 adds **no new capabilities**.

| Permission / Profile | Why ModelDeck Requests It |
| --- | --- |
| `trusted-worker` | Runs a local Node.js worker to invoke official Orca CLI commands (`orca bot list`, `orca environment list`, `orca host list`, `orca agent installed`, `orca agent models`, `orca account list`, `orca bot set`) and read local read-only session metrics. |
| `storage:own` | Persists your custom saved presets, cached UI locale, and recently pushed remote bot configs (`Applied` tag) inside the plugin's own isolated storage folder. |
| `notifications:show` | Displays local desktop notifications when presets are applied via Command Palette commands. |

### Read / Write Boundary

- **Read-only local inspection**: Local bot launch defaults, avatars, `SOUL.md` summaries, and daily token metrics (Antigravity, Codex, Claude Code, and Pi local session logs) are read strictly in read-only mode (`mode=ro`). ModelDeck **never** writes directly to Orca SQLite databases and **never** applies local database state to remote bots.
- **Controlled writes only**: All bot configuration updates go exclusively through the official Orca CLI:
  - Local: `orca bot set --bot <name> --agent <agent> --model <model> --effort <effort> --json`
  - Remote: `orca bot set --environment <selector> --bot <name> --agent <agent> --model <model> --effort <effort> --json`

---

## Installation

### From the Orca Plugin Marketplace

Search for **ModelDeck** in **Settings → Plugins → Browse** and click **Install**.

### Via Orca CLI

```bash
# Install from GitHub (replace <owner>/<repo> with the published repository)
orca plugin install <owner>/<repo> --json

# Or install from a local checkout
orca plugin install /path/to/model-deck --json
```

> Because ModelDeck uses the `trusted-worker` profile, Orca will display the exact permissions requested and ask for your explicit approval before enabling it.

---

## Development & Verification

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

**ModelDeck v0.3.0** 是面向 Orca 多主机、多 Bot 用户的紫靛主视觉模型控制台、混搭方案面板与实时配额监控插件：

- **全新紫靛主视觉体系（浅/深双主题自适应）**：清爽通透的 Indigo/Violet 配色、淡紫柔光单行配额能量条、紫色主「切换 N 个 Bot」按钮与全量响应式布局。
- **顶部集成控制栏**：紫色叠层图标 + `ModelDeck`、本机/远端主机下拉选择器（严格隔离本机与远端数据）、实时搜索框、手动刷新与 `中 / EN` 一键语言切换（默认跟随 Orca 界面语言）。
- **单行引擎配额能量条 + 全部配额弹窗**：直览本机真实引擎剩余百分比、分段微格能量条与重置倒计时，悬停展开多窗口明细，点击「全部配额 N >」查看全部已安装引擎详情；远端主机诚实展示「远端仅写入 / 仅本机可读」。
- **方案与主控行 + Bot 列表全面升级**：
  - 方案下拉预选（点击仅预览，确认后再写入）+ 存为/覆盖/删除方案；切换前展示完整变更核对弹窗。
  - Bot 列表标题实时汇总**今日 Token 总量**，支持动态引擎筛选胶囊、`变更`筛选与 **`模型 ∨` 按当前默认配置分组筛选**。
  - 支持 **`今日 Token ↑↓` 点击排序**、真实 Bot 头像、380ms/150ms 防误触 Hover 速览卡、一键直达 Bot 主页、去前缀模型名 + **4 颗语义色阶圆点推理等级**、单行 `→ / ↺` 还原、批量勾选赋值，以及底部自动向上翻转的三合一模型/推理选择 Popover。
- **零新增权限、100% 本地透明**：沿用 `storage:own` 与 `notifications:show`，全部本地采集均为只读，所有本机与远端变更均经官方受控命令 `orca bot set` 执行。

## License

[MIT](./LICENSE)
