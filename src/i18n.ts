// Shared locale resolution and bilingual (en / zh) dictionary for ModelDeck worker & backend.

export type UiLocale = 'en' | 'zh'

export type LocaleSource = 'orca_frame' | 'orca_settings' | 'cached_frame' | 'system' | 'default'

export type ResolvedLocale = {
  locale: UiLocale
  source: LocaleSource
  rawTag: string
}

export function normalizeLocaleTag(tag: string | null | undefined): UiLocale {
  if (typeof tag !== 'string') return 'en'
  const cleaned = tag.trim().toLowerCase().replace(/_/g, '-')
  if (!cleaned) return 'en'
  if (cleaned === 'zh' || cleaned.startsWith('zh-')) {
    return 'zh'
  }
  return 'en'
}

export function isExplicitOrcaLanguage(tag: string | null | undefined): tag is string {
  if (typeof tag !== 'string') return false
  const cleaned = tag.trim().toLowerCase()
  return Boolean(cleaned && cleaned !== 'system' && cleaned !== 'auto' && cleaned !== 'default')
}

export function detectSystemLocaleTag(): string {
  const envCandidates = [
    process.env.LC_ALL,
    process.env.LC_MESSAGES,
    process.env.LANG
  ]
  for (const raw of envCandidates) {
    if (!raw) continue
    const cleaned = raw.trim().split('.')[0]?.split('@')[0]?.trim() || ''
    const lower = cleaned.toLowerCase()
    if (cleaned && lower !== 'c' && lower !== 'posix') {
      return cleaned.replace(/_/g, '-')
    }
  }
  try {
    const intlLocale = Intl.DateTimeFormat().resolvedOptions().locale
    if (typeof intlLocale === 'string' && intlLocale.trim()) {
      return intlLocale.trim()
    }
  } catch {
    // Ignore Intl errors in constrained runtimes.
  }
  return 'en'
}

export function resolveWorkerLocale(options?: {
  frameLocale?: string | null
  orcaSettingLocale?: string | null
  cachedFrameLocale?: string | null
  systemLocale?: string | null
}): ResolvedLocale {
  const frameTag = typeof options?.frameLocale === 'string' ? options.frameLocale.trim() : ''
  if (frameTag) {
    return {
      locale: normalizeLocaleTag(frameTag),
      source: 'orca_frame',
      rawTag: frameTag
    }
  }

  if (isExplicitOrcaLanguage(options?.orcaSettingLocale)) {
    const settingTag = options!.orcaSettingLocale!.trim()
    return {
      locale: normalizeLocaleTag(settingTag),
      source: 'orca_settings',
      rawTag: settingTag
    }
  }

  const cachedTag =
    typeof options?.cachedFrameLocale === 'string' ? options.cachedFrameLocale.trim() : ''
  if (cachedTag) {
    return {
      locale: normalizeLocaleTag(cachedTag),
      source: 'cached_frame',
      rawTag: cachedTag
    }
  }

  const sysTag =
    typeof options?.systemLocale === 'string' && options.systemLocale.trim()
      ? options.systemLocale.trim()
      : detectSystemLocaleTag()
  if (sysTag) {
    return {
      locale: normalizeLocaleTag(sysTag),
      source: 'system',
      rawTag: sysTag
    }
  }

  return {
    locale: 'en',
    source: 'default',
    rawTag: 'en'
  }
}

export function formatUsageWindowLabel(
  id: string,
  name: string | null,
  windowMinutes: number | null,
  locale: UiLocale = 'en'
): { label: string; shortLabel: string } {
  if (locale === 'zh') {
    if (id === 'gemini-weekly') return { label: 'Gemini 周额度', shortLabel: 'Gemini 周' }
    if (id === 'gemini-5h') return { label: 'Gemini 5小时', shortLabel: 'Gemini 5h' }
    if (id === '3p-weekly') return { label: 'Claude/GPT 周额度', shortLabel: '3P 周' }
    if (id === '3p-5h') return { label: 'Claude/GPT 5小时', shortLabel: '3P 5h' }
    if (id === 'weekly') return { label: '周额度', shortLabel: '周' }
    if (id === 'monthly') return { label: '月额度', shortLabel: '月' }
    if (id === 'session') {
      const hours = windowMinutes && windowMinutes >= 60 ? Math.round(windowMinutes / 60) : null
      return {
        label: hours ? `${hours}小时会话` : '会话额度',
        shortLabel: hours ? `${hours}h` : '会话'
      }
    }
  } else {
    if (id === 'gemini-weekly') return { label: 'Gemini Weekly', shortLabel: 'Gemini 7d' }
    if (id === 'gemini-5h') return { label: 'Gemini 5h', shortLabel: 'Gemini 5h' }
    if (id === '3p-weekly') return { label: 'Claude/GPT Weekly', shortLabel: '3P 7d' }
    if (id === '3p-5h') return { label: 'Claude/GPT 5h', shortLabel: '3P 5h' }
    if (id === 'weekly') return { label: 'Weekly Quota', shortLabel: '7d' }
    if (id === 'monthly') return { label: 'Monthly Quota', shortLabel: '30d' }
    if (id === 'session') {
      const hours = windowMinutes && windowMinutes >= 60 ? Math.round(windowMinutes / 60) : null
      return {
        label: hours ? `${hours}h Session` : 'Session Quota',
        shortLabel: hours ? `${hours}h` : 'Session'
      }
    }
  }
  const fallback = name || id
  return { label: fallback, shortLabel: fallback.slice(0, 12) }
}

export function getWorkerStrings(locale: UiLocale) {
  if (locale === 'zh') {
    return {
      brand: 'ModelDeck',
      statusNoBotsTooltip: 'ModelDeck：未检测到本机 Bot，点击打开面板',
      statusActiveTooltip: (presetName: string, count: number) =>
        `ModelDeck · 当前生效：${presetName}（${count} 个 Bot）· 点击打开面板`,
      statusCustomTooltip: (label: string, count: number) =>
        `ModelDeck · 当前配置：${label}（${count} 个 Bot）· 点击打开面板`,
      statusHybridPrefix: '混搭',
      statusCustomPrefix: '自定义',
      errEmptyCliResponse: 'Orca CLI 返回空响应',
      errInvalidCliJson: 'Orca CLI 返回非对象 JSON',
      errCliFailed: 'Orca CLI 执行失败',
      warnMissingProfileDb: (dbPath: string) =>
        `未找到 Orca profile 数据库，无法读取 Bot 默认模型与推理等级（${dbPath}）`,
      warnReadProfileDbFailed: (msg: string) =>
        `只读读取 profile-state.db 失败，已降级仅显示 Bot 引擎（${msg}）`,
      warnCatalogFailed: (agentName: string, msg: string) =>
        `加载 ${agentName} 模型目录失败：${msg}`,
      warnUsageFailed: (msg: string) =>
        `读取引擎用量失败（已自动隐藏用量条）：${msg}`,
      warnTokenIndexFailed: (msg: string) =>
        `读取会话归属索引失败，暂无法统计今日 Token（${msg}）`,
      warnTokenCollectFailed: (msg: string) =>
        `统计今日 Token 失败（${msg}）`,
      errBotNotFound: '未在目标主机找到该 Bot，已跳过',
      errHostNotFound: (hostId: string) => `未找到目标主机：${hostId}`,
      errRemoteHostReadOnly: (label: string) =>
        `远端主机「${label}」当前为已连接客户端，尚未配对为可写环境（请先通过 orca environment add 配对后再远程切换）`,
      errRemoteHostOffline: (label: string) =>
        `远端主机「${label}」当前离线，请待其恢复在线后再切换`,
      errEmptyTargetAgent: '目标引擎不能为空',
      errInvalidChanges: '缺少有效的变更配置',
      errPresetNameEmpty: '方案名称不能为空',
      errPresetNameTooLong: '方案名称不能超过 32 个字符',
      errPresetExists: (name: string) => `已存在同名方案「${name}」`,
      errPresetEmptyEntries: '方案内容不能为空',
      errPresetIdMissing: '缺少方案 ID',
      errPresetNotFound: (ref: string) => `未找到已保存方案：${ref}`,
      errBotNameMissing: '缺少 Bot 名称',
      msgPresetAlreadyActiveWithSkipped: (presetName: string, skipped: string[]) =>
        `全部匹配 Bot 已处于「${presetName}」（跳过未收录 Bot：${skipped.join('、')}）`,
      msgPresetAlreadyActive: (count: number, presetName: string) =>
        `全部 ${count} 个 Bot 已处于「${presetName}」配置，无需切换`,
      msgPresetApplied: (
        presetName: string,
        succeeded: number,
        failed: number,
        skippedNewBots: string[],
        failedDetails: string[]
      ) => {
        const parts: string[] = [`「${presetName}」切换完成：成功 ${succeeded} 项`]
        if (failed > 0) parts.push(`失败 ${failed} 项`)
        if (skippedNewBots.length > 0) {
          parts.push(`跳过未收录 ${skippedNewBots.length} 项（${skippedNewBots.join('、')}）`)
        }
        if (failedDetails.length > 0) {
          parts.push(`失败详情：${failedDetails.join('；')}`)
        }
        return parts.join('，')
      },
      msgFailedItemFallback: '失败',
      cmdPanelOpened: '已打开 ModelDeck 面板',
      cmdPanelOpenFailed: (msg: string) =>
        `打开面板失败（请先打开任意工作区窗口）：${msg}`,
      cmdRefreshed: (botCount: number, engineCount: number) =>
        `ModelDeck 已刷新：同步 ${botCount} 个 Bot 与 ${engineCount} 个引擎目录及实时配额`,
      cmdNoSavedPresets: '尚未保存任何方案，已打开 ModelDeck 面板，可点击「+ 存为方案」创建个人预设。',
      cmdChoosePresetInPanel: (names: string[]) =>
        `已打开 ModelDeck 面板预览并切换已保存方案（当前共 ${names.length} 个：${names.join('、')}）。`,
      updateLocalHint: (latestVersion: string | null) =>
        latestVersion
          ? `当前为本地目录安装版，远端已有新版 v${latestVersion}`
          : '当前为本地目录安装版，不会触发插件市场自动更新',
      updateApprovalRequired: '新版需确认权限，请前往 Settings → Plugins 点击更新批准',
      updateSucceeded: (version: string | null) =>
        version ? `已更新至 v${version}，正在刷新…` : '已更新至最新版本，正在刷新…',
      updateAlreadyLatest: '当前已是最新版本',
      updateUnknownInstall: '未能识别当前安装方式，请前往 Settings → Plugins 手动更新',
      updateFailed: (msg: string) => `更新未能完成：${msg}`
    }
  }

  return {
    brand: 'ModelDeck',
    statusNoBotsTooltip: 'ModelDeck: No local bots detected. Click to open panel.',
    statusActiveTooltip: (presetName: string, count: number) =>
      `ModelDeck · Active: ${presetName} (${count} ${count === 1 ? 'bot' : 'bots'}) · Click to open panel`,
    statusCustomTooltip: (label: string, count: number) =>
      `ModelDeck · Active: ${label} (${count} ${count === 1 ? 'bot' : 'bots'}) · Click to open panel`,
    statusHybridPrefix: 'Hybrid',
    statusCustomPrefix: 'Custom',
    errEmptyCliResponse: 'Orca CLI returned an empty response',
    errInvalidCliJson: 'Orca CLI returned non-object JSON',
    errCliFailed: 'Orca CLI command failed',
    warnMissingProfileDb: (dbPath: string) =>
      `Orca profile database not found; default model and effort levels are unavailable (${dbPath})`,
    warnReadProfileDbFailed: (msg: string) =>
      `Failed to read profile-state.db (read-only); showing bot engines only (${msg})`,
    warnCatalogFailed: (agentName: string, msg: string) =>
      `Failed to load model catalog for ${agentName}: ${msg}`,
    warnUsageFailed: (msg: string) =>
      `Failed to fetch live engine quotas (quota pills hidden): ${msg}`,
    warnTokenIndexFailed: (msg: string) =>
      `Failed to read session attribution index; daily token stats unavailable (${msg})`,
    warnTokenCollectFailed: (msg: string) =>
      `Failed to collect daily token usage (${msg})`,
    errBotNotFound: 'Bot not found on target host; skipped',
    errHostNotFound: (hostId: string) => `Target host not found: ${hostId}`,
    errRemoteHostReadOnly: (label: string) =>
      `Remote host "${label}" is a connected client without a saved environment selector (pair it with "orca environment add" to enable remote writes)`,
    errRemoteHostOffline: (label: string) =>
      `Remote host "${label}" is currently offline; wait until it reconnects before applying changes`,
    errEmptyTargetAgent: 'Target engine cannot be empty',
    errInvalidChanges: 'Missing valid configuration changes',
    errPresetNameEmpty: 'Preset name cannot be empty',
    errPresetNameTooLong: 'Preset name cannot exceed 32 characters',
    errPresetExists: (name: string) => `A preset named "${name}" already exists`,
    errPresetEmptyEntries: 'Preset must include at least one bot configuration',
    errPresetIdMissing: 'Preset ID is required',
    errPresetNotFound: (ref: string) => `Saved preset not found: ${ref}`,
    errBotNameMissing: 'Bot name is required',
    msgPresetAlreadyActiveWithSkipped: (presetName: string, skipped: string[]) =>
      `All matching bots are already using "${presetName}" (skipped unlisted: ${skipped.join(', ')})`,
    msgPresetAlreadyActive: (count: number, presetName: string) =>
      `All ${count} ${count === 1 ? 'bot is' : 'bots are'} already configured with "${presetName}"`,
    msgPresetApplied: (
      presetName: string,
      succeeded: number,
      failed: number,
      skippedNewBots: string[],
      failedDetails: string[]
    ) => {
      const parts: string[] = [`Switched to "${presetName}": ${succeeded} succeeded`]
      if (failed > 0) parts.push(`${failed} failed`)
      if (skippedNewBots.length > 0) {
        parts.push(`${skippedNewBots.length} unlisted skipped (${skippedNewBots.join(', ')})`)
      }
      if (failedDetails.length > 0) {
        parts.push(`Details: ${failedDetails.join('; ')}`)
      }
      return parts.join(', ')
    },
    msgFailedItemFallback: 'failed',
    cmdPanelOpened: 'Opened ModelDeck panel',
    cmdPanelOpenFailed: (msg: string) =>
      `Failed to open ModelDeck panel (open any workspace window first): ${msg}`,
    cmdRefreshed: (botCount: number, engineCount: number) =>
      `ModelDeck refreshed: ${botCount} ${botCount === 1 ? 'bot' : 'bots'} and ${engineCount} ${engineCount === 1 ? 'engine' : 'engines'} synced`,
    cmdNoSavedPresets: 'No saved presets yet. Opened ModelDeck so you can save your first preset with "+ Save Preset".',
    cmdChoosePresetInPanel: (names: string[]) =>
      `Opened ModelDeck to preview and apply a saved preset (${names.length} saved: ${names.join(', ')}).`,
    updateLocalHint: (latestVersion: string | null) =>
      latestVersion
        ? `Installed from a local directory. v${latestVersion} is available on GitHub.`
        : 'Installed from a local directory; marketplace auto-update is disabled.',
    updateApprovalRequired:
      'The new version requires permission approval. Open Settings → Plugins and click Update to approve.',
    updateSucceeded: (version: string | null) =>
      version ? `Updated to v${version}. Refreshing…` : 'Updated to the latest version. Refreshing…',
    updateAlreadyLatest: 'Already up to date',
    updateUnknownInstall: 'Could not detect install source. Please update from Settings → Plugins.',
    updateFailed: (msg: string) => `Update failed: ${msg}`
  }
}
