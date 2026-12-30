# ModelDeck

**Batch model switcher, hybrid preset deck, live quota & daily token monitor for all your Orca bots.**

ModelDeck gives you a single compact control deck in Orca's sidebar to inspect, mix, save, and switch the agent engine, default model, and reasoning effort across every local Orca bot—while keeping live provider rate limits and per-bot daily token usage visible at a glance.

---

## Features

- **All Bots in One Compact Matrix**:
  - View every local Orca bot's avatar (uploaded `avatar.png`, bundled Orca mascot, emoji, or color-coded initial), running/paused status indicator, and one-click **Open Bot Home** jump button.
  - **Persistent Daily Token Column**: See each bot's local-timezone token usage since midnight (`00:00`) right in the main table (`0`, `12.4K`, `50.2M`, or `—`), with input/output/cache and call-count breakdown on hover.
  - **Buffered Quick-Peek Card**: Hover a bot identity (`380ms` open / `150ms` close buffer to prevent accidental popups) to inspect its one-line positioning from `SOUL.md`, daily tokens, active chat count, and full live configuration.
  - **Clean Live vs. Target Comparison**: Strips redundant brand prefixes (`Gemini`, `GPT-`, `Claude`) when an engine icon is already shown, pairs each live config with a color-coded segmented reasoning effort meter (`Low` / `Med` / `High` / `Extra+` / `Auto`), and highlights staged changes before anything is written.
- **Hybrid Preset Deck (Preview Before Apply)**:
  - Zero hardcoded bots or presets—ModelDeck dynamically discovers all bots on your machine.
  - Mix and match any engines, models, and effort levels, then click **`+ Save Preset`** to store, overwrite, or delete reusable single-engine or hybrid decks in plugin-scoped storage.
  - Clicking a preset stages a preview first; changes are applied only when you press **`Switch`**.
- **Orca-Native 3-in-1 Model & Effort Picker + Batch Assignment**:
  - Select multiple bots to switch the smart toolbar in place into batch-assignment mode.
  - Search across all installed engines and models, sync the latest catalog on demand, and dial reasoning effort with Orca's signature green pill slider.
- **Live Engine Quotas & Reset Countdowns**:
  - Displays real-time provider usage percentages and reset countdowns from `orca account list --json` in both the preset bar and the model picker popover.
- **Automatic Bilingual UI (English & Simplified Chinese)**:
  - Automatically follows Orca's UI language (`window.orca.locale` → Orca profile `settings.uiLanguage` → system/browser locale), defaulting to English for international users.
- **Status Bar & Command Palette**:
  - Live status bar summary showing the active preset or engine split (`ModelDeck`).
  - Commands:
    - `ModelDeck: Open Panel`
    - `ModelDeck: Refresh Bots & Quotas`
    - `ModelDeck: Apply Saved Preset`

---

## Permissions & Privacy

ModelDeck runs **100% locally** with **zero external network calls or telemetry**.

| Permission / Profile | Why ModelDeck Requests It |
| --- | --- |
| `trusted-worker` | Runs a local Node.js worker to invoke Orca CLI commands (`orca bot list`, `orca agent installed`, `orca agent models`, `orca account list`, `orca bot set`) and read local read-only session metrics. |
| `storage:own` | Persists your custom saved presets and cached UI locale inside the plugin's own isolated storage folder. |
| `notifications:show` | Displays local desktop notifications when presets are applied via Command Palette commands. |

### Read / Write Boundary

- **Read-only local inspection**: Bot launch defaults, avatars, `SOUL.md` summaries, and daily token metrics (Antigravity, Codex, Claude Code, and Pi local session logs) are read strictly in read-only mode (`mode=ro`). ModelDeck **never** writes directly to Orca SQLite databases.
- **Controlled writes only**: All bot configuration updates go exclusively through the official Orca CLI:
  `orca bot set --bot <name> --agent <agent> --model <model> --effort <effort> --json`.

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

**ModelDeck** 是面向 Orca 多 Bot 用户的模型编排、预设管理与用量监控插件：

- **主列表一屏全览**：集中展示本机所有 Orca Bot 的头像、运行/暂停状态、**今日 Token 消耗独立列**（右对齐紧凑数字，悬停显示输入/输出/缓存拆解）、当前线上配置（去前缀模型名 + 语义色阶推理能量胶囊）及目标配置，支持一键直达 Bot 主页与防误触速览卡。
- **自由混搭与预设卡组**：不内置任何写死 Bot，自动读取本机全部 Bot；支持勾选批量赋值、点击 `+ 存为方案` 保存/覆盖/删除个人单引擎或混合编排方案，先预览后点击「切换」统一写入。
- **实时引擎配额**：直接读取 `orca account list --json`，在方案条右侧及选择器内展示各引擎已用比例与重置倒计时。
- **自动跟随 Orca 语言**：内置完整中英双语词典，自动跟随 Orca 当前界面语言（英文环境展示地道英文，中文环境展示简体中文）。
- **100% 本地与隐私透明**：零外部网络请求，全部数据库与会话日志均为只读采集，所有配置变更统一经受控命令 `orca bot set` 执行。

## License

[MIT](./LICENSE)
