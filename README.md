# ModelDeck

**Multi-host AI model console, hybrid preset deck, glossy engine energy monitor & daily token tracker for all your Orca bots.**

ModelDeck gives you a single compact control console in Orca's sidebar to inspect, mix, save, and switch the agent engine, default model, and reasoning effort across your **local host** and **paired remote hosts**—while keeping live engine energy gauges and per-bot daily token usage visible at a glance.

---

## What's New in v0.2.0

- **Multi-Host Filter & Isolated Control**:
  - Automatically discovers your **local machine** alongside paired **remote Orca hosts** (`orca bot list --json`, `orca environment list --json`, `orca host list --json`) and displays a crisp host switcher tab bar with per-host bot counts and pending-change indicators.
  - **Strict Local / Remote Isolation**: Remote bots are never mixed into the local bot list and never read local `profile-state.db` defaults or local token logs.
  - **Full-Featured Local Host**: Retains every local capability—real avatars, cross-engine daily token column with proportional micro progress bars, prefix-stripped model names + 4-bar semantic reasoning effort capsules, 380ms buffered hover quick-peek cards, one-click Open Bot Home jump, and silent degradation for unconfigured engines.
  - **Honest Remote Write-Only Control**:
    - Queries remote bot lists and model catalogs via `--environment <selector>` (silently falling back to the local model catalog if a remote catalog probe is unavailable).
    - Pushes configuration updates via `orca bot set --environment <selector> --bot <name> --agent <agent> --model <model> --effort <effort> --json`.
    - Clearly surfaces write-only boundaries: remote live config displays **Remote write-only**, today's tokens show **—**, and engine energy shows **Local host only**. When ModelDeck successfully pushes a config to a remote bot, it remembers the applied config in plugin-scoped `storage:own` and tags it **Applied** for smooth follow-up edits.
- **Upgraded Console Header & Glossy Engine Energy Pod**:
  - Pearlescent micro-gradient console header adapted to both Light and Dark Orca themes, featuring an instant **EN / 中** toggle pill alongside automatic Orca UI language detection.
  - **Dual-Pod Command Deck**:
    - **Left Pod (Preset Deck)**: Stream Deck–inspired tactile preset keys with active green glow / amber preview states, per-host preset isolation, and 1-click `+ Save Preset`.
    - **Right Pod (Engine Energy)**: Glossy 8px segmented energy gauges with semantic emerald / amber / coral tiers, reset countdowns, and a rich hover breakdown showing both 5-hour burst and 7-day weekly windows.

---

## Features

- **All Bots in One Compact Matrix**:
  - View every local Orca bot's avatar (uploaded `avatar.png`, bundled Orca mascot, emoji, or gradient initial), running/paused status indicator, and one-click **Open Bot Home** jump button.
  - **Persistent Daily Token Column**: See each local bot's local-timezone token usage since midnight (`00:00`) right in the main table (`0`, `12.4K`, `50.2M`, or `—`) with a subtle relative bar and input/output/cache + call-count breakdown on hover.
  - **Buffered Quick-Peek Card**: Hover a local bot identity (`380ms` open / `150ms` close buffer) to inspect its one-line positioning from `SOUL.md`, daily tokens, active chat count, and full live configuration.
  - **Clean Live vs. Target Comparison**: Strips redundant brand prefixes (`Gemini`, `GPT-`, `Claude`), pairs each live config with a color-coded 4-bar reasoning effort meter (`Low` / `Med` / `High` / `Extra+` / `Auto`), and highlights staged changes before anything is written.
- **Hybrid Preset Deck (Preview Before Apply)**:
  - Zero hardcoded bots or presets—ModelDeck dynamically discovers all bots on each host.
  - Mix and match any engines, models, and effort levels, then click **`+ Save Preset`** to store, overwrite, or delete reusable single-engine or hybrid decks in plugin-scoped storage.
  - Clicking a preset stages a preview first; changes are applied only when you press **`Switch`** (or **`Push`** on remote hosts).
- **Orca-Native 3-in-1 Model & Effort Picker + Batch Assignment**:
  - Select multiple bots to switch the smart toolbar in place into batch-assignment mode.
  - Search across all installed engines and models, sync the latest catalog on demand, and dial reasoning effort with Orca's signature green pill slider.
- **Live Engine Energy & Multi-Window Breakdown**:
  - Displays real-time remaining quota gauges and reset countdowns from `orca account list --json`, with 5h burst and 7d weekly window tooltips on hover.
- **Automatic Bilingual UI (English & Simplified Chinese)**:
  - Follows Orca's UI language automatically (`window.orca.locale` → Orca profile `settings.uiLanguage` → browser/system locale) with an optional in-panel toggle pill.
- **Status Bar & Command Palette**:
  - Live status bar summary showing the active local preset or engine split (`ModelDeck`).
  - Commands:
    - `ModelDeck: Open Panel`
    - `ModelDeck: Refresh Bots & Quotas`
    - `ModelDeck: Apply Saved Preset`

---

## Permissions & Privacy

ModelDeck runs **100% locally** with **zero external network calls or telemetry**. v0.2.0 adds **no new capabilities**.

| Permission / Profile | Why ModelDeck Requests It |
| --- | --- |
| `trusted-worker` | Runs a local Node.js worker to invoke official Orca CLI commands (`orca bot list`, `orca environment list`, `orca host list`, `orca agent installed`, `orca agent models`, `orca account list`, `orca bot set`) and read local read-only session metrics. |
| `storage:own` | Persists your custom saved presets, cached UI locale, and recently pushed remote bot configs (`Applied` badge) inside the plugin's own isolated storage folder. |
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

**ModelDeck v0.2.0** 是面向 Orca 多主机、多 Bot 用户的模型控制台、方案卡组与引擎能量监控插件：

- **多主机独立筛选控制（本机满血 + 远端隔离）**：自动发现本机与已配对远端主机，顶部主机切换器一键切换并严格隔离数据（绝不把远端 Bot 混入本机，也绝不拿本机数据库套远端 Bot）。远端主机诚实展示「远端只写 / 仅本机可读」边界，并在通过 ModelDeck 远程下发成功后记住并在界面标注「刚切换」。
- **珠光主控台头部 + 双舱设计**：左舱为 Stream Deck 质感「方案控制」键台（支持按主机保存、预览、覆盖、删除混搭方案），右舱为 8px 分段光泽「引擎能量」仪表舱（翡翠/琥珀/珊瑚三色阶，悬停展开 5h 短期窗 + 7天周窗实时明细）。
- **主列表一屏全览**：保留真实头像、运行/暂停状态点、**今日 Token 消耗独立列**（附微进度条与输入/输出/缓存悬停拆解）、去前缀模型名 + 4 格语义色阶推理胶囊、380ms 防误触速览卡及一键直达 Bot 主页。
- **自动跟随 Orca 语言 & 一键中英切换**：默认跟随 Orca 当前界面语言，并支持面板右上角随时切换中/英界面。
- **零新增权限、100% 本地透明**：沿用 `storage:own` 与 `notifications:show`，全部本地采集均为只读，所有本机与远端变更均经官方受控命令 `orca bot set` 执行。

## License

[MIT](./LICENSE)
