# Bot 模型切换器（`bot-model-switcher`）

用于集中管理本机所有 Orca Bot 的引擎、默认模型与推理等级的 Orca 原生插件。

## 核心功能

- **一屏紧凑高密度面板（`ui: "html"`）**：
  - 顶栏实时展示当前线上生效方案与待切换变更数，右侧固定「还原 / 切换 · N 项 / 刷新」操作组。
  - **Bot 头像、运行状态、延迟缓冲速览卡与主页直达**：每行显示 Bot 真实头像（读取本地 `avatar.png` 或内置 mascot，缺失时彩色首字母降级）及运行/暂停状态点；悬停 Bot 身份 380ms 后弹出约 280px 的三层高价值速览卡（移出延迟 150ms 关闭、移入卡片保持显示），仅展示头像/状态、一句话核心定位及关键运行指标（今日 Token、活跃会话、完整当前配置），点击行内直达按钮即可跳转到该 Bot 主页。
  - **单 Bot 当日 Token 消耗列**：只读汇总本地时区今日 00:00 至今各 Bot 在 Antigravity / Codex / Claude / Pi 本地会话中的真实 Token 消耗，以右对齐等宽紧凑数值（`0`、`12.4K`、`50.2M`、`—`）呈现，并在速览卡及悬停详情中展示输入/输出与调用次数拆解。
  - **去前缀清爽对比**：前面已有引擎 Logo 时，「当前线上」列与「目标配置」三合一触发钮自动去掉 `Gemini `、`GPT-`、`Claude ` 等冗余品牌前缀（如 `Neon`、`6.3 Astra`），Popover 搜索仍同时支持完整名与简短名，悬停与速览卡保留完整全称；推理等级采用语义色阶分段能量胶囊（Low 灰蓝 / Med 森林绿 / High 琥珀橙 / Extra 靛紫）。
  - **方案预选与执行分离**：点击方案胶囊（内置「Gemini 标准」「Codex 标准」及自定义混搭方案）先载入预览，确认后再一键执行切换。
  - **实时引擎用量与重置倒计时**：直接读取 `orca account list --json` 的真实 `rateLimits` 数据，在方案条右侧及模型选择 Popover 内展示各引擎已用/剩余百分比与重置倒计时（无数据引擎自动隐藏或提示「暂无用量数据」）。
  - **智能复用工具条**：未勾选时支持按动态引擎与变更状态筛选、快捷按引擎勾选和关键词搜索；勾选 ≥1 个 Bot 时原地切换为浅翠绿批量赋值条，一键批量赋模型。
  - **Orca 原生同款三合一选择器**：支持跨引擎搜索、动态同步最新引擎/模型目录、底部绿色胶囊推理等级滑块以及底部行自动向上翻转防裁切。
  - **自定义方案持久化**：支持「+ 存为方案」、覆盖更新及删除自定义方案（两套内置标准方案受保护），数据保存在插件自身 `storage:own` 中。
- **状态栏快捷入口**：显示当前生效方案或混搭引擎分布，点击打开侧栏面板。
- **命令面板命令**：
  - 打开 Bot 模型切换器面板
  - 一键切换全部 Bot 为 Gemini 标准
  - 一键切换全部 Bot 为 Codex 标准

## 数据来源与读写边界

- **Bot 列表与引擎**：`orca bot list --json`
- **Bot 默认模型与推理等级**：只读查询活跃 Profile 的 `profile-state.db`（`profile_state_documents` 表 `domain = 'bots'`），**绝不直写数据库**
- **动态引擎与模型目录**：`orca agent installed --json` + `orca agent models --agent <id> --json`
- **单 Bot 今日 Token 统计**：只读关联 `profile-state.db`、`agent-session-domain.db`、`bot-work.sqlite`、`orchestration.db` 的会话归属索引，并只读扫描今日活跃的 Antigravity / Codex / Claude / Pi 本地会话日志（`transcript_full.jsonl`、`rollout-*.jsonl` 等），**绝不直写数据库**
- **实时用量与重置时间**：`orca account list --json`（`result.rateLimits`）
- **配置写入**：全部统一通过受控 CLI `orca bot set --bot <name> --agent <agent> --model <model> --effort <effort> --json` 执行

## 开发与校验

```bash
orca plugin types . --json
npx -p typescript tsc -p .
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin inspect . --json
```
