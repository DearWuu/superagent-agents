/** @jsxImportSource @opentui/solid */
import type { Plugin } from "@opencode/plugin/tui"
import { Plugin as PluginDef } from "@opencode/plugin/tui"
import { createEffect, createMemo, createSignal, onCleanup } from "solid-js"
import {
  buildAgentTree,
  flattenAgentTree,
  type AgentNode,
  type FlatNode,
} from "./agent-tree"
import { modelKey, sameModel, type ModelRef } from "./model-policy"
import { modelLabel, withLowThinkingVariant } from "./model-variant"
import {
  OVERSIGHT_LEVEL_NAMES,
  oversightLabel,
  oversightLevelForPin,
  renderAcceptanceOnlyProtocol,
  renderReportOnlyProtocol,
  resolveOversight,
  type OversightContract,
  type OversightLevel,
} from "./oversight"
import {
  SETTINGS_VERSION,
  formatSubagentCounter,
  isLegacySettings,
  migrateLegacySettings,
  readRootSettings,
  scopedRootDraft,
  type RootSettings,
  type ScopedSettings,
} from "./session-scope"
import { sessionRunning } from "./run-duration"
import { migrateLegacyPluginStorage, storageDirectory } from "./storage-migration"
import {
  DEFAULT_MAX_FLAGSHIP_SUBAGENTS,
  countFlagshipSubagents,
  effectiveFlagshipLimit,
} from "./flagship"
import { isExplicitModelDelegation, normalizeModelDelegationModel } from "./model-delegation"
import { isCriticSession } from "./critic"
import { pickerKey, type PickerGroup } from "./model-picker"
import { AgentPanelView } from "./panel-view"
import { createInstructionActions } from "./panel-instructions"
import { createModelActions } from "./panel-model-actions"
import { createManualNotifier, type ManualOpAction, type ManualOpDetail } from "./panel-notify"
import { createRowHelpers } from "./panel-rows"
import { createEvictionActions } from "./panel-eviction"
import {
  INSTRUCTION_KEYS,
  OVERSIGHT_LEVEL_DESCRIPTIONS,
  SUPERAGENT_DEFAULTS,
  collabEnabledFromInstructions,
  normalizeReportStyle,
  reportStyleLabel,
  summarize,
} from "./panel-defaults"
import {
  appendOversightEvent,
  criticDirectory,
  criticView,
  readCriticRecords,
  recentOversightEvents,
  type CriticRecord,
} from "./panel-critic"
import {
  defaultModelPreferencePath,
  readModelPreference,
  recentModels,
  updateModelPreference,
  type ModelPreference,
  type PreferenceModel,
} from "./panel-preferences"
import type {
  AgentAction,
  FallbackAction,
  ModelInfo,
  OversightAction,
  PolicyAction,
  ProviderInfo,
  SettingsAction,
} from "./panel-types"
import {
  DEFAULT_CONTENT_WIDTH,
  MIN_CONTENT_WIDTH,
  SEPARATOR,
  decorate,
  errorText,
  headerLine,
  isFreeGroupModel,
  isSessionRunning,
  subagentTitle,
  toSessionInput,
  truncate,
  withTimestampedFallback,
} from "./panel-utils"

export { OVERSIGHT_LEVEL_DESCRIPTIONS, SUPERAGENT_DEFAULTS, collabEnabledFromInstructions } from "./panel-defaults"
export { CONTEXT_WARN_TOKENS, contextTokens, contextUsageView, formatTokenCount } from "./panel-context"
export type { SessionTokenUsage } from "./panel-context"
export { ModelPicker } from "./model-picker"
export type { PickerGroup } from "./model-picker"

export function SidebarAgents(props: {
  context: Plugin.Context
  sessionID: string
  preferencePath?: string
  criticDir?: string
}) {
  const theme = props.context.theme
  const [settings, updateSettings] = props.context.storage.store<ScopedSettings>(STORAGE_KEY, {
    initial: {
      version: SETTINGS_VERSION,
      autoModels: [...SUPERAGENT_DEFAULTS.autoModels],
      roots: {},
    },
  })
  const preferencePath = props.preferencePath ?? defaultModelPreferencePath()
  const [preferences, setPreferences] = createSignal<ModelPreference>({ recent: [], favorite: [], variant: {} })
  async function loadPreferences() {
    setPreferences((await readModelPreference(preferencePath)).preference)
  }
  createEffect(() => {
    void loadPreferences()
  })
  async function rememberRecent(model: ModelInfo) {
    setPreferences(
      await updateModelPreference(preferencePath, (current) => ({
        recent: recentModels({ providerID: model.providerID, modelID: model.id }, current.recent),
      })),
    )
  }

  /**
   * This root's instruction entries. The root id is stored with the values so a
   * root switch never shows the previous root's switch state while the new
   * entries are still loading.
   */
  const [instructions, setInstructions] = createSignal<{ rootID?: string; values: Record<string, unknown> }>({
    values: {},
  })
  /** True once this root's instructions (and thus its cap) are loaded. */
  const [ready, setReady] = createSignal(false)

  /** The family root of the session the user is looking at. */
  const rootSessionID = createMemo(() => props.context.data.session.root(props.sessionID))
  const instructionValue = (key: string) => {
    const state = instructions()
    return state.rootID === rootSessionID() ? state.values[key] : undefined
  }
  const instructionText = (key: string) => {
    const value = instructionValue(key)
    return typeof value === "string" ? value : typeof value === "number" ? String(value) : ""
  }
  const instructionPresent = (key: string) => {
    const value = instructionValue(key)
    return value !== undefined && value !== null && String(value).trim() !== ""
  }
  /** Only this root's entry controls its switch; other roots are independent. */
  const collabOn = createMemo(() =>
    collabEnabledFromInstructions(instructions().rootID === rootSessionID() ? instructions().values : {}),
  )

  /** The settings of that root; every root keeps its own copy. */
  const root = createMemo(() => readRootSettings(settings, rootSessionID()))
  /** The global model list, shared by every root. */
  const autoModels = createMemo(() => (Array.isArray(settings.autoModels) ? settings.autoModels : []))

  const policy = createMemo(() => {
    const style = normalizeReportStyle(
      instructionText(INSTRUCTION_KEYS.reportStyle) || SUPERAGENT_DEFAULTS.reportStyle,
    )
    return {
      reportStyle: style,
      reportStyleCustom:
        instructionPresent(INSTRUCTION_KEYS.reportStyle) &&
        instructionText(INSTRUCTION_KEYS.reportStyle) !== SUPERAGENT_DEFAULTS.reportStyle,
      sessionPrompt: instructionText(INSTRUCTION_KEYS.sessionPrompt) || SUPERAGENT_DEFAULTS.sessionPrompt,
      sessionPromptCustom:
        instructionPresent(INSTRUCTION_KEYS.sessionPrompt) &&
        instructionText(INSTRUCTION_KEYS.sessionPrompt) !== SUPERAGENT_DEFAULTS.sessionPrompt,
      taskPrompt: instructionText(INSTRUCTION_KEYS.taskPrompt),
      taskPromptCustom: instructionPresent(INSTRUCTION_KEYS.taskPrompt),
      maxSubagents: instructionText(INSTRUCTION_KEYS.maxSubagents) || String(SUPERAGENT_DEFAULTS.maxSubagents),
      maxSubagentsCustom:
        instructionPresent(INSTRUCTION_KEYS.maxSubagents) &&
        instructionText(INSTRUCTION_KEYS.maxSubagents) !== String(SUPERAGENT_DEFAULTS.maxSubagents),
      maxFlagshipSubagents:
        instructionText(INSTRUCTION_KEYS.maxFlagshipSubagents) ||
        String(SUPERAGENT_DEFAULTS.maxFlagshipSubagents),
      maxFlagshipSubagentsCustom:
        instructionPresent(INSTRUCTION_KEYS.maxFlagshipSubagents) &&
        instructionText(INSTRUCTION_KEYS.maxFlagshipSubagents) !==
          String(SUPERAGENT_DEFAULTS.maxFlagshipSubagents),
      assignmentPrompt: root().assignmentPrompt || SUPERAGENT_DEFAULTS.assignmentPrompt,
      assignmentPromptCustom: root().assignmentPrompt !== "" && root().assignmentPrompt !== SUPERAGENT_DEFAULTS.assignmentPrompt,
    }
  })

  const session = createMemo(() => props.context.data.session.get(rootSessionID()))
  const sessions = createMemo(() =>
    props.context.data.session.list().filter((item) => item.time?.archived === undefined),
  )
  /** 子会话消息不会随列表自动加载；每个子代理同步一次，失败允许下一轮重试。 */
  const messageSyncPending = new Set<string>()
  createEffect(() => {
    const rootID = rootSessionID()
    if (!rootID || !collabOn()) return
    const family = new Set(props.context.data.session.family(rootID))
    for (const item of sessions()) {
      if (item.id === rootID || !family.has(item.id) || messageSyncPending.has(item.id)) continue
      const sync = props.context.data.session.message.sync
      if (typeof sync !== "function") continue
      messageSyncPending.add(item.id)
      void sync(item.id).catch(() => {
        messageSyncPending.delete(item.id)
      })
    }
  })
  /** The direct, non-archived children of the family root. */
  const directSubagents = createMemo(() => {
    const family = new Set(props.context.data.session.family(rootSessionID()))
    // 复核会话挂在 root 下但不是子代理：不占名额、不参与淘汰，
    // 否则一次复核期间会把正常子代理顶掉（与服务端 listChildren 同口径）。
    return sessions().filter(
      (item) => item.parentID === rootSessionID() && family.has(item.id) && !isCriticSession(item),
    )
  })
  /** How many of those children are running right now. */
  const runningSubagents = createMemo(
    () =>
      directSubagents().filter((item) => sessionRunning(isSessionRunning(props.context, item.id))).length,
  )
  /** The maximum number of Subagents this root may hold at the same time. */
  const subagentLimit = createMemo(() => {
    const instructed = Number(policy().maxSubagents)
    if (Number.isInteger(instructed) && instructed >= 1 && instructed <= 20) return instructed
    const scoped = root().maxSubagents
    if (typeof scoped === "number" && scoped >= 1 && scoped <= 20) return scoped
    return SUPERAGENT_DEFAULTS.maxSubagents
  })
  const subagentOverLimit = createMemo(() => directSubagents().length > subagentLimit())
  const subagentCountText = createMemo(() =>
    headerLine(
      "子代理",
      formatSubagentCounter({
        existing: directSubagents().length,
        limit: subagentLimit(),
        running: runningSubagents(),
      }),
    ),
  )

  // A legacy document holds one flat set of settings. It is migrated into the
  // root that is open right now, once, so it never leaks into another root.
  const migrationOwner: { current?: string } = {}
  createEffect(() => {
    if (!isLegacySettings(settings)) return
    const id = rootSessionID()
    if (!id) return
    if (!migrationOwner.current) migrationOwner.current = id
    const owner = migrationOwner.current
    // A flat document may already carry protections; scoping must keep them.
    const legacyKept = (settings as Record<string, unknown>).keptSubagents
    void updateSettings((draft: Record<string, any>) => {
      const migrated = migrateLegacySettings(draft, owner)
      if (legacyKept && typeof legacyKept === "object")
        migrated.roots[owner].keptSubagents = {
          ...(legacyKept as Record<string, boolean>),
          ...migrated.roots[owner].keptSubagents,
        }
      for (const key of Object.keys(draft)) delete draft[key]
      Object.assign(draft, migrated)
    })
  })

  /** Changes the scoped settings of the current root. */
  const updateRoot = (mutation: (draft: RootSettings) => void) =>
    updateSettings((draft: Record<string, any>) => {
      mutation(scopedRootDraft(draft, rootSessionID(), migrationOwner.current))
    })
  /** Changes the global part of the document. */
  const updateGlobal = async (mutation: (draft: Record<string, any>) => void) => {
    const before = autoModels().map((model) => modelKey(model))
    await updateSettings((draft: Record<string, any>) => {
      scopedRootDraft(draft, rootSessionID(), migrationOwner.current)
      mutation(draft)
    })
    const after = (Array.isArray(settings.autoModels) ? settings.autoModels : []).map((model: ModelRef) =>
      modelKey(model),
    )
    const added = after.filter((key: string) => !before.includes(key))
    const removed = before.filter((key: string) => !after.includes(key))
    // 只有写入真的改变了全局自动模型才回传；读取失败/无变化不记录。
    if (added.length > 0 || removed.length > 0) await notifyAutoModelsChange(added, removed)
  }
  /**
   * 全局自动模型变化的回传：设置写入成功后才调用；模型名的解析等到通知时再做。
   * 由下方 notifyManual 接线，setup 期间不会被触发。
   */
  let notifyAutoModelsChange: (added: string[], removed: string[]) => Promise<void> = async () => {}

  const models = createMemo(() =>
    ((props.context.data.location.model.list(session()?.location) ?? []) as ModelInfo[]).filter(
      (model) => model.status !== "deprecated",
    ),
  )
  const {
    loadInstructions,
    putInstruction,
    putSessionInstruction,
    removeInstruction,
    saveInstructionText,
    initializeInstructions,
    restoreDefaults,
    ensureFallbackQuotaDefaults,
    writeKeptEntry,
  } = createInstructionActions({
    context: props.context,
    rootSessionID,
    collabOn,
    root,
    models,
    instructionValue,
    instructionText,
    instructionPresent,
    updateRoot,
    updateGlobal,
    setInstructions,
    setReady,
  })

  createEffect(() => {
    const id = rootSessionID()
    if (!id) return
    // 停用时不为会话初始化/补写指令条目；重新开启后本 effect 会再跑。
    if (!collabOn()) return
    void initializeInstructions().catch(() => {})
  })

  const providerNames = createMemo(() => {
    const map = new Map<string, string>()
    for (const provider of (props.context.data.location.provider.list(session()?.location) ?? []) as ProviderInfo[])
      map.set(provider.id, provider.name)
    return map
  })
  const providerName = (providerID: string) => providerNames().get(providerID) ?? providerID
  const preferenceKey = (model: { providerID: string; id: string }) => `${model.providerID}/${model.id}`
  const modelFor = (item: PreferenceModel) =>
    models().find((model) => model.providerID === item.providerID && model.id === item.modelID)
  const favoritePickModels = () => preferences().favorite.flatMap((item) => modelFor(item) ?? [])
  const recentPickModels = () => {
    const favorite = new Set(favoritePickModels().map(preferenceKey))
    return preferences().recent.flatMap((item) => {
      const model = modelFor(item)
      return model && !favorite.has(preferenceKey(model)) ? [model] : []
    })
  }
  const listedModels = () => new Set([...favoritePickModels(), ...recentPickModels()].map(preferenceKey))
  const providerRank = (providerID: string) =>
    providerID === "opencode-go" ? 0 : providerID === "opencode" ? 1 : 2
  const byProvider = (a: ModelInfo, b: ModelInfo) =>
    providerRank(a.providerID) - providerRank(b.providerID) ||
    providerName(a.providerID).localeCompare(providerName(b.providerID))
  const modelChoice = (model: ModelInfo, category: string, favorite = false) => ({
    value: { kind: "model" as const, model },
    title: model.name || model.id,
    description: providerName(model.providerID),
    category,
    footer: favorite ? "*" : isFreeGroupModel(model) ? "Free" : undefined,
  })
  /** The bundled picker's sections: Favorites, Recent, each provider, then OpenCode's free models. */
  const pickerGroups = () => {
    const listed = listedModels()
    const remaining = models().filter((model) => !listed.has(preferenceKey(model)))
    const groups: PickerGroup[] = [
      { title: "Favorites", models: favoritePickModels() },
      { title: "Recent", models: recentPickModels() },
    ]
    for (const model of remaining.filter((item) => !isFreeGroupModel(item)).sort(byProvider)) {
      const title = providerName(model.providerID)
      const group = groups.find((item) => item.title === title)
      if (group) group.models.push(model)
      else groups.push({ title, models: [model] })
    }
    groups.push({ title: "Free", models: remaining.filter(isFreeGroupModel).sort(byProvider) })
    return groups
  }
  const pickerFavorites = () =>
    new Set(preferences().favorite.map((item) => `${item.providerID}/${item.modelID}`))
  const currentSelection = createMemo(() => {
    const selection = props.context.ui.model.current()
    return selection
      ? { providerID: selection.providerID, id: selection.modelID, variant: selection.variant }
      : undefined
  })

  const names = createMemo(() => {
    const map = new Map<string, string>()
    for (const model of models()) {
      const name = model.name || model.id
      map.set(modelKey(model), name)
      map.set(`${model.providerID}/${model.id}`, name)
      // 档位是选择的一部分：带档位的键也登记，档位本身由 modelLabel 补在名字后面。
      for (const variant of model.variants ?? []) {
        if (typeof variant.id !== "string" || !variant.id.trim()) continue
        map.set(`${model.providerID}/${model.id}#${variant.id.trim()}`, name)
      }
    }
    for (const model of autoModels()) if (!map.has(modelKey(model))) map.set(modelKey(model), modelKey(model))
    return map
  })

  /** A `providerID/modelID[#variant]` entry rendered with the catalog name and variant. */
  const modelEntryLabel = (entryKey: string) => {
    const value = instructionText(entryKey)
    const ref = normalizeModelDelegationModel(value)
    if (!ref) return value
    return modelLabel(ref, names())
  }
  const fallbackEnabled = createMemo(() => {
    const value = instructionText(INSTRUCTION_KEYS.fallbackEnabled)
    if (!value) return SUPERAGENT_DEFAULTS.fallbackEnabled
    return value === "true" || value === "1"
  })
  const criticEnabled = createMemo(() => {
    const value = instructionText(INSTRUCTION_KEYS.criticEnabled)
    if (!value) return SUPERAGENT_DEFAULTS.criticEnabled
    return value === "true" || value === "1"
  })
  /** 子代理状态监测：只有明确的 false 才停用，其余按启用处理（与服务端口径一致）。 */
  const statusWatch = createMemo(() => {
    const value = instructionText(INSTRUCTION_KEYS.statusWatch).trim().toLowerCase()
    if (!value) return SUPERAGENT_DEFAULTS.statusWatch
    return value !== "false"
  })
  /** `GLM-5.3 · 60 秒窗口内累计失败达阈值即切换 · 已启用`; `未设置` without a model. */
  const fallbackSummary = createMemo(() => {
    const label = modelEntryLabel(INSTRUCTION_KEYS.fallbackModel)
    const status = fallbackEnabled() ? "已启用" : "已停用"
    return `${label || "未设置"}${SEPARATOR}60 秒窗口内累计失败达阈值即切换${SEPARATOR}${status}`
  })
  const subagentFallbackSummary = createMemo(() => {
    const label = modelEntryLabel(INSTRUCTION_KEYS.subagentFallbackModel)
    return `${label || "未设置"}${SEPARATOR}子代理限额时切换`
  })

  const criticDir = props.criticDir ?? criticDirectory()
  const [criticRecords, setCriticRecords] = createSignal<Map<string, CriticRecord>>(new Map())
  async function refreshCriticRecords() {
    setCriticRecords(await readCriticRecords(criticDir))
  }
  createEffect(() => {
    rootSessionID()
    sessions()
    void refreshCriticRecords()
  })
  const criticRecord = (sessionID: string | undefined) =>
    sessionID ? criticRecords().get(sessionID) : undefined
  const criticColor = (record: CriticRecord) =>
    criticView(record.verdict).warning ? (theme.text.feedback?.warning?.base ?? theme.text.muted) : theme.text.muted
  const criticIndent = (row: FlatNode) => " ".repeat(titleColumn(row))
  async function openCritic(node: AgentNode, record: CriticRecord) {
    const differences =
      record.differences.length > 0
        ? record.differences.map((item, index) => `${index + 1}. ${item}`).join("\n")
        : "无差异明细。"
    await props.context.ui.dialog.alert({
      title: `critic 复核 · ${node.title}`,
      message: `复核结论：${record.verdict}\n\n差异明细：\n${differences}`,
    })
  }

  const oversightFor = (sessionID = rootSessionID()): OversightContract =>
    resolveOversight({
      sessionID,
      rootSessionID: rootSessionID(),
      pins: root().oversight.pins,
    })
  const rootOversight = createMemo(() => oversightFor(rootSessionID()))

  /** The report protocol of this root, injected into the assignment prompt. */
  const reportProtocol = createMemo(() =>
    renderReportOnlyProtocol(rootOversight(), policy().reportStyle),
  )
  const assignmentPromptEntry = createMemo(
    () => `${reportProtocol()}\n\n${root().assignmentPrompt || SUPERAGENT_DEFAULTS.assignmentPrompt}`,
  )

  async function writeOversightInstruction(contract: OversightContract) {
    const id = rootSessionID()
    if (!id) return
    // Superagent 自己的条目只写验收动作，不重复子代理的报告格式。
    const text = renderAcceptanceOnlyProtocol(contract)
    const level = String(contract.level)
    const textChanged = instructionText(INSTRUCTION_KEYS.oversight) !== text
    const levelChanged = instructionText(INSTRUCTION_KEYS.oversightLevel) !== level
    if (!textChanged && !levelChanged) return
    if (textChanged) await putInstruction(INSTRUCTION_KEYS.oversight, text)
    if (levelChanged) await putInstruction(INSTRUCTION_KEYS.oversightLevel, contract.level)
    await updateRoot((draft) => {
      draft.oversight.lastResolved = {
        ...draft.oversight.lastResolved,
        [id]: { level: contract.level, source: contract.source, at: Date.now() },
      }
    })
    void appendOversightEvent("oversight.computed", {
      rootSessionID: id,
      sessionID: id,
      oversight: { level: contract.level, source: contract.source },
    }).catch(() => {})
  }
  createEffect(() => {
    if (!ready()) return
    if (!collabOn()) return
    if (!session()) return
    void writeOversightInstruction(rootOversight()).catch(() => {})
  })

  /** The assignment prompt always starts with the report protocol. */
  createEffect(() => {
    const id = rootSessionID()
    if (!id) return
    if (!ready()) return
    if (!collabOn()) return
    if (!root().initialized[id]) return
    if (instructionText(INSTRUCTION_KEYS.assignmentPrompt) === assignmentPromptEntry()) return
    void putInstruction(INSTRUCTION_KEYS.assignmentPrompt, assignmentPromptEntry()).catch(() => {})
  })

  /**
   * Child sessions get their own machine-readable level and assignment prompt
   * so a running child sees acceptance changes on its next turn. Root changes
   * update unpinned children; a pinned child is written only when created or
   * when its own pin changes.
   */
  type OversightDesired = { sessionID: string; level: number; pinned: boolean; assignment: string }
  const oversightSynced = new Map<string, { level: number; pinned: boolean; assignment: string }>()
  let syncingOversight = false
  let pendingOversight: { rootID: string; desired: OversightDesired[] } | undefined
  async function syncChildOversightEntries(rootID: string, desired: OversightDesired[]) {
    if (syncingOversight) {
      // 同步中又收到新的 desired：只记最新一批，本轮结束后接着跑，不丢弃。
      pendingOversight = { rootID, desired }
      return
    }
    syncingOversight = true
    try {
      let job: { rootID: string; desired: OversightDesired[] } | undefined = { rootID, desired }
      while (job) {
        pendingOversight = undefined
        for (const child of job.desired) {
          const previous = oversightSynced.get(child.sessionID)
          const changed =
            !previous ||
            previous.level !== child.level ||
            previous.pinned !== child.pinned ||
            (!child.pinned && previous.assignment !== child.assignment)
          if (!changed) continue
          try {
            if (previous?.level !== child.level || !previous) {
              await putSessionInstruction(child.sessionID, INSTRUCTION_KEYS.oversightLevel, child.level)
            }
            if (!child.pinned || !previous || previous.pinned !== child.pinned || previous.assignment !== child.assignment) {
              await putSessionInstruction(child.sessionID, INSTRUCTION_KEYS.assignmentPrompt, child.assignment)
            }
            oversightSynced.set(child.sessionID, {
              level: child.level,
              pinned: child.pinned,
              assignment: child.assignment,
            })
          } catch {
            // A child that cannot be written keeps its previous entries; retry on the next change.
          }
        }
        job = pendingOversight
      }
    } finally {
      syncingOversight = false
    }
  }
  createEffect(() => {
    if (!collabOn()) {
      oversightSynced.clear()
      return
    }
    if (!ready()) return
    const rootID = rootSessionID()
    if (!rootID) return
    const family = new Set(props.context.data.session.family(rootID))
    const assignmentBase = root().assignmentPrompt || SUPERAGENT_DEFAULTS.assignmentPrompt
    const reportStyle = policy().reportStyle
    const pins = root().oversight.pins
    const desired = sessions()
      .filter((item) => item.id !== rootID && family.has(item.id))
      .map((item) => {
        const contract = oversightFor(item.id)
        return {
          sessionID: item.id,
          level: contract.level,
          pinned: pins.sessions?.[item.id] !== undefined,
          assignment: `${renderReportOnlyProtocol(contract, reportStyle)}\n\n${assignmentBase}`,
        }
      })
    if (desired.length === 0) return
    void syncChildOversightEntries(rootID, desired)
  })

  /** 主会话的标题：内部类型名对用户没有意义，用会话标题。 */
  const rootTitle = createMemo(() => {
    const current = session()
    const raw = current ? withTimestampedFallback(current).trim() : ""
    const usable = raw && !/^(New|Child) session/.test(raw) ? raw : ""
    return usable ? `Superagent${SEPARATOR}${usable}` : "Superagent"
  })

  const tree = createMemo(() => {
    const current = session()
    if (!current) return
    const rootNode = toSessionInput(props.context, current)
    if (currentSelection()) rootNode.model = currentSelection()
    const children = sessions()
      .filter((item) => item.id !== current.id)
      .map((item) => toSessionInput(props.context, item))
    const value = buildAgentTree({
      root: rootNode,
      sessions: children,
      tasks: [],
      autoConfigured: autoModels().length > 0,
    })
    decorate(value, root(), rootNode.model, names(), (sessionID) =>
      isExplicitModelDelegation(props.context.data.session.get(sessionID)),
    )
    value.title = rootTitle()
    return value
  })

  /** Flagship identity is the explicit-delegation marker only; model equality with the root never counts. */
  const rootModel = createMemo(() => tree()?.model?.actual)
  const flagshipLimit = createMemo(() => effectiveFlagshipLimit(policy().maxFlagshipSubagents, subagentLimit()))
  const flagshipCount = createMemo(() =>
    countFlagshipSubagents(
      (tree()?.children ?? []).flatMap((node) =>
        node.sessionID
          ? [
              {
                model: node.model?.actual,
                metadata: props.context.data.session.get(node.sessionID)?.metadata,
              },
            ]
          : [],
      ),
    ),
  )
  /** 旗舰数量只用于淘汰，面板不展示。 */

  /**
   * 默认模型批量同步：fixed 变更与 inherit 跟随都把当前 root 下所有普通非归档
   * 直属子代理切到目标模型（kept 只防淘汰，per-child 策略只管后续分配）；
   * 唯一业务豁免是显式 input.model 委派，critic 始终排除。auto 没有唯一模型，
   * 只影响后续分配。运行中的子代理直接走官方 switchModel：当前步骤继续，
   * 后续步骤使用新模型，不中断也不续跑；串行处理并逐项报告失败。
   *
   * 状态按 root 隔离：A→B→A 回到 A 时目标未变，不把切 root 当成用户改默认模型。
   * 同步中又收到新目标时只记最新 pending，本轮结束后接着跑最新目标。
   */
  type DefaultSyncState = {
    mountDone: boolean
    lastKey?: string
    appliedKey?: string
    running: boolean
    pending?: ModelRef
  }
  const defaultSyncStates = new Map<string, DefaultSyncState>()
  /**
   * 面板打开时刻：用于区分「打开前就存在的默认模型」与「打开期间用户刚改的」。
   * 树或指令还没加载完时用户就改了默认模型，仍要按用户变更批量同步。
   */
  const panelMountedAt = Date.now()
  const defaultSyncState = (rootID: string) => {
    let state = defaultSyncStates.get(rootID)
    if (!state) {
      state = { mountDone: false, running: false }
      defaultSyncStates.set(rootID, state)
    }
    return state
  }
  createEffect(() => {
    if (!ready()) return
    const current = session()
    if (!current) return
    const scoped = root()
    const rootModelRef = rootModel()
    // The tree must be known before a batch runs: the inherit target resolves
    // from the root's current model.
    if (!rootModelRef) return
    // fixed 默认模型条目没写档位时按模型目录补最低开启思考档：与服务端派工注入
    // 同口径，已有子代理的切换结果必须与新派工落在同一个模型上。
    const target =
      scoped.defaultPolicy === "fixed"
        ? scoped.defaultModel
          ? withLowThinkingVariant(scoped.defaultModel, models())
          : undefined
        : scoped.defaultPolicy === "inherit"
          ? rootModelRef
          : undefined
    if (!target) {
      // 没有唯一目标（auto/未配置）：清掉本 root 的同步状态，正在跑的批次
      // 也不会在结束后把子代理切到已放弃的旧目标。
      const idle = defaultSyncState(current.id)
      idle.lastKey = undefined
      idle.appliedKey = undefined
      idle.pending = undefined
      return
    }
    const key = `${scoped.defaultPolicy}|${modelKey(target)}`
    const state = defaultSyncState(current.id)
    if (key === state.lastKey) return
    state.lastKey = key
    if (!state.mountDone) {
      state.mountDone = true
      // Opening the panel never re-models existing subagents; only subagents
      // created after the default was set pick that default up. A target the
      // user changed after the panel opened is a real change, even when the
      // tree finished loading later.
      const changedWhileOpen =
        scoped.defaultPolicy === "fixed" && (scoped.defaultSetAt ?? 0) > panelMountedAt
      if (!changedWhileOpen) {
        if (scoped.defaultPolicy === "fixed") void applyDefaultToNewChildren(current.id, target)
        return
      }
    }
    if (key === state.appliedKey) return
    state.appliedKey = key
    void syncDefaultModels(current.id, target).catch(() => {})
  })

  /** Subagents created after the fixed default was set pick that model up. */
  async function applyDefaultToNewChildren(rootID: string, model: ModelRef) {
    const since = root().defaultSetAt
    if (since === undefined) return
    const family = new Set(props.context.data.session.family(rootID))
    const failures: string[] = []
    for (const item of sessions()) {
      if (item.id === rootID || !family.has(item.id)) continue
      if ((item.time?.created ?? 0) <= since) continue
      // 复核会话不是子代理：新建也不套默认模型。
      if (isCriticSession(item)) continue
      // 显式 `input.model` 委派优先于默认；marker 只在 child 仍运行该模型时有效，
      // stale 标记不保护，照常覆盖。
      if (isExplicitModelDelegation(item)) continue
      if (item.model && sameModel(item.model, model)) continue
      try {
        // A newly created child already has a running parent/tool call. Apply
        // its default for subsequent attempts without interrupting that call.
        await props.context.client.session.switchModel({ sessionID: item.id, model })
      } catch (error) {
        failures.push(`${subagentTitle(item)}：${errorText(error)}`)
      }
    }
    if (failures.length > 0) {
      props.context.ui.toast.show({
        message: `默认模型应用到新子代理：${failures.length} 个失败（${failures.join("；")}）。`,
      })
    }
  }

  async function syncDefaultModels(rootID: string, target: ModelRef) {
    const state = defaultSyncState(rootID)
    if (state.running) {
      // 同一 root 正在批量切换：只记最新目标，本轮结束后接续，不并发交错。
      state.pending = target
      return
    }
    state.running = true
    try {
      let job: ModelRef | undefined = target
      while (job) {
        state.pending = undefined
        await runDefaultBatch(rootID, job)
        job = state.pending
      }
    } finally {
      state.running = false
    }
  }

  async function runDefaultBatch(rootID: string, target: ModelRef) {
    // 目标、候选与模型名在批次开始时一次取齐：同步过程中用户继续操作也不会
    // 让本轮的失败提示错位。
    const family = new Set(props.context.data.session.family(rootID))
    // 默认模型落到所有普通非归档子代理：kept 只防自动淘汰，per-child 策略
    // 只管后续分配，都不阻止本次同步；显式 `input.model` 委派（marker 与当前
    // 模型一致）是唯一业务豁免；critic 不是子代理。
    const targets = sessions().filter(
      (item) =>
        item.id !== rootID &&
        family.has(item.id) &&
        !isCriticSession(item) &&
        !isExplicitModelDelegation(item),
    )
    const label = modelLabel(target, names())
    if (targets.length === 0) return
    // 默认模型批量同步不是显式旗舰委派：目标与 root 同模型也不做旗舰预检、
    // 不占旗舰名额（旗舰身份只认显式委派的 marker）。
    let switched = 0
    const failures: string[] = []
    for (const item of targets) {
      if (item.model && sameModel(item.model, target)) continue
      const outcome = await switchModelCore(item.id, target)
      if (outcome.error) failures.push(`${subagentTitle(item)}：${outcome.error}`)
      else switched++
    }
    if (failures.length > 0) {
      // 策略本身已经保存，切换失败只报告当前未切，不声称回滚策略。
      props.context.ui.toast.show({
        message: `默认模型策略已保存；本轮 ${switched} 个已切换，${failures.length} 个当前模型未切换（${failures.join("；")}）。`,
      })
    } else if (switched > 0) {
      props.context.ui.toast.show({ message: `已将 ${switched} 个普通子代理切到 ${label}。` })
    }
  }

  const rows = createMemo(() => {
    const value = tree()
    if (!value) return []
    const expanded = new Set<string>()
    const collapsed = new Set<string>()
    for (const [id, open] of Object.entries(root().expanded)) (open ? expanded : collapsed).add(id)
    return flattenAgentTree(value, { expanded, collapsed })
  })

  const setExpanded = (id: string, open: boolean) => {
    void updateRoot((draft) => {
      draft.expanded = { ...draft.expanded, [id]: open }
    }).catch(() => {})
  }

  /** 右栏内容的实测宽度；布局完成后由 onSizeChange 回填。 */
  const [measuredWidth, setMeasuredWidth] = createSignal(0)
  /** 可用宽度：实测优先，缺省按标准右栏宽度排版。 */
  const panelWidth = createMemo(() => Math.max(MIN_CONTENT_WIDTH, measuredWidth() || DEFAULT_CONTENT_WIDTH))

  /** 主题强调色：运行中的状态用它。旧主题没有 hue 时退回正文色。 */
  const accentColor = () => {
    const hue = props.context.theme.hue as { accent?: Record<string, unknown> } | undefined
    return (hue?.accent?.[200] as string | undefined) ?? props.context.theme.text.base
  }

  /** 警示色：长时间运行与失败共用。 */
  const warningColor = () => theme.text.feedback?.warning?.base ?? theme.text.muted

  /** 运行时长随时间推进：60s 一次轻量重算，面板销毁时清理。 */
  const [now, setNow] = createSignal(Date.now())
  const clock = setInterval(() => setNow(Date.now()), 60_000)
  onCleanup(() => clearInterval(clock))

  const manualNotifier = createManualNotifier(props.context, {
    rootID: () => rootSessionID(),
  })
  onCleanup(() => manualNotifier.dispose())

  /**
   * 面板手动操作回传：告诉 root 会话「这是用户手动做的」。
   * 与「子代理状态监测」开关无关；非立即操作共用一个聚合窗口，
   * 投递失败只提示，不影响操作本身。调用方不等投递完成，否则窗口永远
   * 聚不到同一次设置操作里的后续动作。
   */
  function notifyManual(input: {
    action: ManualOpAction
    childID?: string
    childTitle?: string
    detail?: ManualOpDetail
    immediate?: boolean
  }) {
    void manualNotifier
      .notify(
        {
          action: input.action,
          childID: input.childID,
          childTitle: input.childTitle,
          detail: input.detail,
        },
        { immediate: input.immediate },
      )
      .then((sent) => {
        if (!sent) props.context.ui.toast.show({ message: "已完成，但未能通知 Superagent。" })
      })
  }

  /** 通用设置项回传：写入成功后才调用，值写明实际生效内容。 */
  function notifySetting(label: string, value: string) {
    notifyManual({ action: "setting", detail: { label, value } })
  }

  notifyAutoModelsChange = async (added, removed) => {
    const labelOf = (key: string) => names().get(key) ?? key
    const parts: string[] = []
    if (added.length > 0) parts.push(`加入 ${added.map(labelOf).join("、")}`)
    if (removed.length > 0) parts.push(`移除 ${removed.map(labelOf).join("、")}`)
    await notifySetting("全局自动模型", parts.join("；"))
  }

  /** 协作模式总开关：只写当前 root 的 `superagent.collab-enabled` 条目。 */
  async function setCollabEnabled(enabled: boolean) {
    await putInstruction(INSTRUCTION_KEYS.collabEnabled, String(enabled))
    props.context.ui.toast.show({
      message: enabled ? "本会话 agents协作已启用。" : "本会话 agents协作已停用。",
    })
    await notifyManual({
      action: "collab",
      detail: { value: enabled ? "启用" : "停用" },
      immediate: true,
    })
  }

  const {
    rowStatus,
    rowPrefix,
    titleColumn,
    rowTitle,
    rowModel,
    rowBadge,
    rowUsage,
    rowInfo,
    titleColor,
    badgeColor,
  } = createRowHelpers({
    context: props.context,
    theme,
    root,
    autoModels,
    models,
    now,
    panelWidth,
    oversightFor,
    rootSessionID,
    accentColor,
    warningColor,
  })

  const { configureAutoModels, openDefaults, openModel, pickModel, switchModelCore, convergeFlagships } = createModelActions({
    context: props.context,
    preferencePath,
    preferences,
    setPreferences,
    models,
    autoModels,
    names,
    updateRoot,
    updateGlobal,
    rememberRecent,
    loadPreferences,
    root,
    tree,
    oversightFor,
    rootSessionID,
    providerName,
    pickerGroups,
    pickerFavorites,
    pickerKey,
    putInstruction,
    removeInstruction,
    notifyModelChange: async ({ childID, childTitle, value }) => {
      await notifyManual({ action: "model", childID, childTitle, detail: { value } })
    },
    notifyDefaultPolicy: async ({ policy, value }) => {
      await notifyManual({ action: "default-policy", detail: { policy, value } })
    },
    notifyChildPolicy: async ({ childID, childTitle, policy }) => {
      await notifyManual({ action: "child-policy", childID, childTitle, detail: { policy } })
    },
  })

  /** 默认模型的读法：模型名（含 `#档位`），或"跟随会话"、"自动"。 */
  const defaultModelName = createMemo(() => {
    const scoped = root()
    if (scoped.defaultPolicy === "auto") return "自动"
    if (scoped.defaultPolicy === "inherit") return "跟随会话"
    const model = scoped.defaultModel
    if (!model) return "跟随会话"
    return modelLabel(model, names())
  })

  /** 头部第一行：默认模型。监管等级另起一行，不挂在模型后面。 */
  const defaultLabel = createMemo(() => headerLine("默认模型", defaultModelName()))

  /** 头部第三行：监管等级、等级名与对应的验收深度。 */
  const oversightText = createMemo(() => {
    const contract = rootOversight()
    const acceptance = contract.acceptance?.name
    return headerLine("监管", `L${contract.level} ${contract.name}${acceptance ? `${SEPARATOR}${acceptance}` : ""}`)
  })

  /** 头部文字也按可用宽度收尾，窄栏下不会换行。 */
  const headerText = (text: string) => truncate(text, Math.max(MIN_CONTENT_WIDTH, panelWidth()))

  async function editReportStyle() {
    const selected = await props.context.ui.dialog.select<string>({
      title: "报告风格",
      options: [
        { value: "concise", title: "简洁", description: "只汇报结论与关键改动" },
        { value: "detailed", title: "详细", description: "汇报过程、依据与验证结果" },
      ],
      current: policy().reportStyle,
    })
    if (selected === undefined) return
    await putInstruction(INSTRUCTION_KEYS.reportStyle, selected)
    props.context.ui.toast.show({ message: `报告风格已设为${reportStyleLabel(selected)}。` })
    await notifySetting("报告风格", reportStyleLabel(selected))
  }

  async function editSessionPrompt() {
    const value = await props.context.ui.dialog.prompt({
      title: "会话补充提示词",
      description: "写入当前主会话的模型指令；留空清除。子代理模型不受影响。",
      placeholder: "例如：优先复用现有组件，不新增依赖",
      value: policy().sessionPrompt,
    })
    if (value === undefined) return
    await saveInstructionText(INSTRUCTION_KEYS.sessionPrompt, value)
    props.context.ui.toast.show({ message: value.trim() ? "会话补充提示词已保存。" : "会话补充提示词已清除。" })
    await notifySetting("会话补充提示词", value.trim() ? summarize(value.trim()) : "已清除")
  }

  async function editTaskPrompt() {
    const value = await props.context.ui.dialog.prompt({
      title: "当前任务补充提示词",
      description: "写入当前主会话的模型指令；留空清除。",
      placeholder: "例如：本次只改右栏插件，不动其他模块",
      value: policy().taskPrompt,
    })
    if (value === undefined) return
    await saveInstructionText(INSTRUCTION_KEYS.taskPrompt, value)
    props.context.ui.toast.show({ message: value.trim() ? "当前任务补充提示词已保存。" : "当前任务补充提示词已清除。" })
    await notifySetting("当前任务补充提示词", value.trim() ? summarize(value.trim()) : "已清除")
  }

  async function editMaxSubagents() {
    const value = await props.context.ui.dialog.prompt({
      title: "最大子代理数量",
      description:
        "1–20 的整数：同一主会话下最多保留的子代理数量。超出后自动淘汰最旧的已完成子代理，运行中、已保护与正在查看的子代理不会被删除。",
      placeholder: "例如：5",
      value: policy().maxSubagents,
    })
    if (value === undefined) return
    const text = value.trim()
    if (!text) {
      await removeInstruction(INSTRUCTION_KEYS.maxSubagents)
      await updateRoot((draft) => {
        draft.maxSubagents = SUPERAGENT_DEFAULTS.maxSubagents
      })
      props.context.ui.toast.show({ message: "最大子代理数量已清除。" })
      await notifyManual({
        action: "max-subagents",
        detail: { value: String(SUPERAGENT_DEFAULTS.maxSubagents) },
      })
      return
    }
    const parsed = Number(text)
    if (!/^\d+$/.test(text) || !Number.isInteger(parsed) || parsed < 1 || parsed > 20) {
      props.context.ui.toast.show({ message: "最大子代理数量必须是 1–20 的整数。" })
      return
    }
    await putInstruction(INSTRUCTION_KEYS.maxSubagents, parsed)
    await updateRoot((draft) => {
      draft.maxSubagents = parsed
    })
    props.context.ui.toast.show({ message: `最大子代理数量已设为 ${parsed}。` })
    await notifyManual({ action: "max-subagents", detail: { value: String(parsed) } })
  }

  /**
   * 调小旗舰上限后的收敛结果：一句话说明切换/跳过；无唯一目标时明确未切换。
   * 失败原因只带首个，避免 toast 过长。
   */
  function convergeSummary(
    result?: {
      target?: ModelRef
      reason?: "auto" | "missing-target" | "unavailable-target"
      switched: number
      skipped: number
      failures: string[]
    },
  ) {
    if (!result) return ""
    if (result.reason === "auto") return `当前默认模型为「自动」，没有唯一目标，${result.skipped} 个超额旗舰未自动切换。`
    if (result.reason === "missing-target") return `未找到子代理默认模型，${result.skipped} 个超额旗舰未切换。`
    if (result.reason === "unavailable-target") return `子代理默认模型不可用，${result.skipped} 个超额旗舰未切换。`
    if (result.switched === 0 && result.skipped === 0) return "现有旗舰未超出新上限。"
    const label = result.target ? modelLabel(result.target, names()) : "默认模型"
    const skipped =
      result.skipped > 0
        ? `，跳过 ${result.skipped} 个${result.failures[0] ? `（${summarize(result.failures[0])}）` : ""}`
        : ""
    return `已把 ${result.switched} 个超额旗舰切到 ${label}${skipped}。`
  }

  async function editMaxFlagshipSubagents() {
    const value = await props.context.ui.dialog.prompt({
      title: "旗舰子代理数量",
      description:
        `0–20 的整数：默认 ${DEFAULT_MAX_FLAGSHIP_SUBAGENTS}。旗舰子代理与 Superagent 同 provider/model/variant；仍计入子代理总上限。`,
      placeholder: `例如：${DEFAULT_MAX_FLAGSHIP_SUBAGENTS}`,
      value: policy().maxFlagshipSubagents,
    })
    if (value === undefined) return
    const text = value.trim()
    if (!text) {
      const nextLimit = effectiveFlagshipLimit(SUPERAGENT_DEFAULTS.maxFlagshipSubagents, subagentLimit())
      // 先收敛再写条目：新上限生效前把超额旗舰切走，避免既有淘汰逻辑删会话。
      const converged = nextLimit < flagshipLimit() ? await convergeFlagships(nextLimit) : undefined
      await removeInstruction(INSTRUCTION_KEYS.maxFlagshipSubagents)
      const summary = convergeSummary(converged)
      props.context.ui.toast.show({
        message: summary ? `旗舰子代理数量已清除（默认 ${nextLimit}），${summary}` : "旗舰子代理数量已清除。",
      })
      await notifyManual({
        action: "max-flagship",
        detail: {
          value: String(nextLimit),
          ...(converged ? { switched: converged.switched, skipped: converged.skipped } : {}),
        },
      })
      return
    }
    const parsed = Number(text)
    if (!/^\d+$/.test(text) || !Number.isInteger(parsed) || parsed < 0 || parsed > 20) {
      props.context.ui.toast.show({ message: "旗舰子代理数量必须是 0–20 的整数。" })
      return
    }
    const nextLimit = effectiveFlagshipLimit(parsed, subagentLimit())
    const converged = nextLimit < flagshipLimit() ? await convergeFlagships(nextLimit) : undefined
    await putInstruction(INSTRUCTION_KEYS.maxFlagshipSubagents, parsed)
    const summary = convergeSummary(converged)
    props.context.ui.toast.show({
      message: summary
        ? `旗舰子代理数量已设为 ${parsed}，${summary}`
        : `旗舰子代理数量已设为 ${parsed}。`,
    })
    await notifyManual({
      action: "max-flagship",
      detail: {
        value: String(parsed),
        ...(converged ? { switched: converged.switched, skipped: converged.skipped } : {}),
      },
    })
  }

  async function editAssignmentPrompt() {
    const value = await props.context.ui.dialog.prompt({
      title: "任务分配微调提示词",
      description: "写入当前主会话的编排指令；留空清除。报告协议会自动加在前面。",
      placeholder: "例如：优先按模块拆分，避免同时修改同一文件",
      value: root().assignmentPrompt,
    })
    if (value === undefined) return
    const text = value.trim()
    await updateRoot((draft) => {
      draft.assignmentPrompt = text
    })
    props.context.ui.toast.show({ message: text ? "任务分配微调提示词已保存。" : "任务分配微调提示词已清除。" })
    await notifySetting("任务分配微调提示词", text ? summarize(text) : "已清除")
  }

  /** Picks a fallback model; the choice only writes the entry, never a session. */
  async function editFallbackModel(kind: "superagent" | "subagent") {
    const entryKey =
      kind === "superagent" ? INSTRUCTION_KEYS.fallbackModel : INSTRUCTION_KEYS.subagentFallbackModel
    const title = kind === "superagent" ? "Superagent 备用模型" : "Subagent 备用模型"
    const entry = instructionText(entryKey)
    const slash = entry.indexOf("/")
    const current = slash > 0 ? { providerID: entry.slice(0, slash), id: entry.slice(slash + 1) } : undefined
    const picked = await pickModel(title, current)
    if (!picked) return
    await putInstruction(entryKey, `${picked.providerID}/${picked.id}`)
    // 配置了备用模型才需要限额切换：缺省的阈值与启用开关在这里补齐。
    await ensureFallbackQuotaDefaults()
    const label = picked.model.name || picked.model.id
    props.context.ui.toast.show({ message: `${title}已设为 ${label}。` })
    await notifySetting(title, label)
  }

  async function editFallbackEnabled() {
    const selected = await props.context.ui.dialog.select<FallbackAction>({
      title: "限额自动切换备用模型",
      options: [
        {
          value: { kind: "on" },
          title: "已启用",
          description: "60 秒窗口内累计限额失败达到阈值立即切换备用模型；未达阈值则窗口到期切换；窗口内任一成功即取消",
        },
        { value: { kind: "off" }, title: "已停用", description: "限额错误只报错，不切换模型" },
      ],
      current: fallbackEnabled() ? { kind: "on" } : { kind: "off" },
    })
    if (!selected) return
    await putInstruction(INSTRUCTION_KEYS.fallbackEnabled, selected.kind === "on" ? "true" : "false")
    const value = selected.kind === "on" ? "启用" : "停用"
    props.context.ui.toast.show({
      message: selected.kind === "on" ? "已启用限额自动切换备用模型。" : "已停用限额自动切换备用模型。",
    })
    await notifySetting("限额自动切换备用模型", value)
  }

  async function editCriticEnabled() {
    const selected = await props.context.ui.dialog.select<{ kind: "on" | "off" }>({
      title: "critic 他监督复核",
      options: [
        { value: { kind: "on" }, title: "已启用", description: "子代理完成后由独立会话复核其报告" },
        { value: { kind: "off" }, title: "已停用", description: "不发起复核，只保留已有审计结果" },
      ],
      current: { kind: criticEnabled() ? "on" : "off" },
    })
    if (!selected) return
    await putInstruction(INSTRUCTION_KEYS.criticEnabled, selected.kind === "on" ? "true" : "false")
    const value = selected.kind === "on" ? "启用" : "停用"
    props.context.ui.toast.show({
      message: selected.kind === "on" ? "已启用 critic 他监督复核。" : "已停用 critic 他监督复核。",
    })
    await notifySetting("critic 他监督复核", value)
  }

  async function editStatusWatch() {
    const selected = await props.context.ui.dialog.select<{ kind: "on" | "off" }>({
      title: "子代理状态监测",
      options: [
        { value: { kind: "on" }, title: "已启用", description: "子代理结束或后台任务在跑时回传状态，并做周期对账" },
        { value: { kind: "off" }, title: "已停用", description: "不登记监测、不做对账、不补发状态提醒" },
      ],
      current: { kind: statusWatch() ? "on" : "off" },
    })
    if (!selected) return
    await putInstruction(INSTRUCTION_KEYS.statusWatch, selected.kind === "on" ? "true" : "false")
    const value = selected.kind === "on" ? "启用" : "停用"
    props.context.ui.toast.show({
      message: selected.kind === "on" ? "已启用子代理状态监测。" : "已停用子代理状态监测。",
    })
    // 关闭监测本身也要回传：手动操作记录不依赖这个开关。
    await notifySetting("子代理状态监测", value)
  }

  async function openPolicyEditor() {
    await loadInstructions()
    while (true) {
      const current = policy()
      const selected = await props.context.ui.dialog.select<PolicyAction>({
        title: "当前会话策略",
        placeholder: "选择要修改的策略项",
        options: [
          {
            value: { kind: "report" },
            title: "报告风格",
            description: `${reportStyleLabel(current.reportStyle)}${current.reportStyleCustom ? "" : "（默认）"}`,
          },
          {
            value: { kind: "prompt" },
            title: "会话补充提示词",
            description: `${summarize(current.sessionPrompt)}${current.sessionPromptCustom ? "" : "（默认）"}`,
          },
          { value: { kind: "close" }, title: "完成", description: "返回agents协作设置" },
        ],
      })
      if (!selected || selected.kind === "close") return
      if (selected.kind === "report") await editReportStyle()
      else await editSessionPrompt()
    }
  }

  async function openOversight() {
    const contract = rootOversight()
    const selected = await props.context.ui.dialog.select<OversightAction>({
      title: "监管力度",
      options: [
        {
          value: { kind: "default" },
          title: "恢复默认 L2",
          description: `使用默认监管等级 L2（当前 L${contract.level}）`,
        },
        ...([0, 1, 2, 3, 4] as OversightLevel[]).map((level) => ({
          value: { kind: "pin" as const, level },
          title: `L${level} ${OVERSIGHT_LEVEL_NAMES[level]}`,
          description: OVERSIGHT_LEVEL_DESCRIPTIONS[level],
        })),
      ],
      current: contract.source === "pin" ? { kind: "pin", level: contract.level } : { kind: "default" },
    })
    if (!selected) return
    const id = rootSessionID()
    if (!id) return
    const previous = root().oversight.pins.sessions?.[id]
    if (selected.kind === "default") {
      await updateRoot((draft) => {
        const sessions = { ...draft.oversight.pins.sessions }
        delete sessions[id]
        draft.oversight.pins = { ...draft.oversight.pins, sessions }
      })
      void appendOversightEvent("oversight.pin.changed", {
        rootSessionID: id,
        sessionID: id,
        previous,
        next: null,
      }).catch(() => {})
      props.context.ui.toast.show({ message: "监管力度已恢复默认 L2。" })
      await notifySetting("主会话监管力度", "L2（默认）")
      return
    }
    await updateRoot((draft) => {
      draft.oversight.pins = {
        ...draft.oversight.pins,
        sessions: { ...draft.oversight.pins.sessions, [id]: selected.level },
      }
    })
    void appendOversightEvent("oversight.pin.changed", {
      rootSessionID: id,
      sessionID: id,
      previous,
      next: selected.level,
    }).catch(() => {})
    props.context.ui.toast.show({ message: `监管力度已固定为 L${selected.level}。` })
    await notifySetting("主会话监管力度", `L${selected.level}`)
  }

  /** The report protocol of one Subagent, independent of its siblings and the root. */
  async function openSubagentOversight(node: AgentNode) {
    const sessionID = node.sessionID
    if (!sessionID) return
    const contract = oversightFor(sessionID)
    const stored = root().oversight.pins.sessions?.[sessionID]
    const pinned = stored === undefined ? undefined : oversightLevelForPin(stored)
    const source = pinned === undefined ? `跟随默认 L${contract.level}` : `已固定 L${pinned}`
    const selected = await props.context.ui.dialog.select<OversightAction>({
      title: `设置 ${node.title} 的监管力度`,
      placeholder: `当前：${source}`,
      options: [
        { value: { kind: "default" }, title: "跟随默认", description: `跟随 root 默认 L${contract.level}` },
        ...([0, 1, 2, 3, 4] as OversightLevel[]).map((level) => ({
          value: { kind: "pin" as const, level },
          title: `L${level} ${OVERSIGHT_LEVEL_NAMES[level]}`,
          description: OVERSIGHT_LEVEL_DESCRIPTIONS[level],
        })),
      ],
      current: pinned === undefined ? { kind: "default" } : { kind: "pin", level: pinned },
    })
    if (!selected) return
    const previous = stored
    if (selected.kind === "default") {
      await updateRoot((draft) => {
        const sessions = { ...draft.oversight.pins.sessions }
        delete sessions[sessionID]
        draft.oversight.pins = { ...draft.oversight.pins, sessions }
      })
      void appendOversightEvent("oversight.pin.changed", {
        rootSessionID: rootSessionID(),
        sessionID,
        previous,
        next: null,
      }).catch(() => {})
      props.context.ui.toast.show({ message: `${node.title} 已恢复跟随默认 L${contract.level}。` })
      await notifyManual({
        action: "oversight",
        childID: sessionID,
        childTitle: node.title,
        detail: { value: `跟随默认 L${contract.level}` },
      })
      return
    }
    await updateRoot((draft) => {
      draft.oversight.pins = {
        ...draft.oversight.pins,
        sessions: { ...draft.oversight.pins.sessions, [sessionID]: selected.level },
      }
    })
    void appendOversightEvent("oversight.pin.changed", {
      rootSessionID: rootSessionID(),
      sessionID,
      previous,
      next: selected.level,
    }).catch(() => {})
    props.context.ui.toast.show({ message: `${node.title} 的监管力度已固定为 L${selected.level}。` })
    await notifyManual({
      action: "oversight",
      childID: sessionID,
      childTitle: node.title,
      detail: { value: `L${selected.level}` },
    })
  }

  async function openSettings() {
    await initializeInstructions().catch(() => {})
    const current = policy()
    const selected = await props.context.ui.dialog.select<SettingsAction>({
      title: "agents协作设置",
      options: [
        {
          value: { kind: "collabSwitch" },
          title: "协作模式总开关",
          description: collabOn()
            ? "已启用 · 仅当前会话；关闭后拦截、切换、复核、探针全部停止"
            : "已停用 · 仅当前会话；面板只留一行，左键可重新开启",
        },
        {
          value: { kind: "oversight" },
          title: "监管力度",
          description: `${oversightLabel(rootOversight())} · ${rootOversight().source === "pin" ? "已固定" : "默认"}`,
        },
        {
          value: { kind: "policy" },
          title: "当前会话策略",
          description: [
            `${reportStyleLabel(current.reportStyle)}${current.reportStyleCustom ? "" : "（默认）"}`,
            `${summarize(current.sessionPrompt)}${current.sessionPromptCustom ? "" : "（默认）"}`,
          ].join(" · "),
        },
        {
          value: { kind: "maxSubagents" },
          title: "最大子代理数量",
          description: `${current.maxSubagents}${current.maxSubagentsCustom ? "" : "（默认）"} · 超出后自动淘汰最旧的已完成子代理`,
        },
        {
          value: { kind: "maxFlagshipSubagents" },
          title: "旗舰子代理数量",
          description: `${current.maxFlagshipSubagents}${current.maxFlagshipSubagentsCustom ? "" : "（默认）"} · 与 Superagent 同模型；仍计入子代理总上限`,
        },
        {
          value: { kind: "assignmentPrompt" },
          title: "任务分配微调提示词",
          description: `${summarize(current.assignmentPrompt)}${current.assignmentPromptCustom ? "" : "（默认）"}`,
        },
        {
          value: { kind: "taskPrompt" },
          title: "当前任务补充提示词",
          description: current.taskPromptCustom ? summarize(current.taskPrompt) : "无补充，使用全局规则",
        },
        {
          value: { kind: "defaults" },
          title: "子代理默认模型",
          description: defaultModelName(),
        },
        {
          value: { kind: "fallbackModel" },
          title: "Superagent 备用模型",
          description: fallbackSummary(),
        },
        {
          value: { kind: "subagentFallbackModel" },
          title: "Subagent 备用模型",
          description: subagentFallbackSummary(),
        },
        {
          value: { kind: "fallbackEnabled" },
          title: "限额自动切换备用模型",
          description: fallbackEnabled() ? `已启用${SEPARATOR}60 秒窗口内累计失败达阈值即切换` : "已停用",
        },
        {
          value: { kind: "criticEnabled" },
          title: "critic 他监督复核",
          description: criticEnabled() ? "已启用" : "已停用",
        },
        {
          value: { kind: "statusWatch" },
          title: "子代理状态监测",
          description: statusWatch() ? "已启用" : "已停用",
        },
        {
          value: { kind: "auto" },
          title: "配置全局自动模型",
          description: autoModels().length > 0 ? `${autoModels().length} 个已选模型` : "未配置（禁用）",
        },
        {
          value: { kind: "restore" },
          title: "恢复默认编排策略",
          description: "写入默认值到当前 Session",
        },
      ],
    })
    if (!selected) return
    if (selected.kind === "collabSwitch") return setCollabEnabled(!collabOn())
    if (selected.kind === "oversight") return openOversight()
    if (selected.kind === "policy") return openPolicyEditor()
    if (selected.kind === "maxSubagents") return editMaxSubagents()
    if (selected.kind === "maxFlagshipSubagents") return editMaxFlagshipSubagents()
    if (selected.kind === "assignmentPrompt") return editAssignmentPrompt()
    if (selected.kind === "taskPrompt") return editTaskPrompt()
    if (selected.kind === "restore") {
      await restoreDefaults()
      await notifySetting("恢复默认编排策略", "默认值")
      return
    }
    if (selected.kind === "defaults") return openDefaults()
    if (selected.kind === "fallbackModel") return editFallbackModel("superagent")
    if (selected.kind === "subagentFallbackModel") return editFallbackModel("subagent")
    if (selected.kind === "fallbackEnabled") return editFallbackEnabled()
    if (selected.kind === "criticEnabled") return editCriticEnabled()
    if (selected.kind === "statusWatch") return editStatusWatch()
    return configureAutoModels()
  }

  /** Deletes the Subagent session and its context; nothing is recreated. */
  async function deleteSubagent(node: AgentNode) {
    if (!node.sessionID) return
    const sessionID = node.sessionID
    const title = node.title
    const confirmed = await props.context.ui.dialog.confirm({
      title: "删除 Subagent",
      message: `删除 ${node.title}？该子会话及其上下文会被永久删除，无法恢复。`,
      label: { confirm: "删除 Subagent", cancel: "取消" },
    })
    if (!confirmed) return
    try {
      await props.context.client.session.remove({ sessionID })
    } catch (error) {
      props.context.ui.toast.show({ message: `删除 ${node.title} 失败：${errorText(error)}` })
      return
    }
    props.context.ui.toast.show({ message: `${node.title} 已删除。` })
    await notifyManual({ action: "delete", childID: sessionID, childTitle: title, immediate: true })
  }

  async function compactSubagent(node: AgentNode) {
    if (!node.sessionID) return
    const sessionID = node.sessionID
    const title = node.title
    try {
      await props.context.client.session.compact({ sessionID })
    } catch (error) {
      props.context.ui.toast.show({ message: `压缩 ${node.title} 失败：${errorText(error)}` })
      return
    }
    props.context.ui.toast.show({ message: `已发起 ${node.title} 的原生上下文压缩。` })
    await notifyManual({ action: "compact", childID: sessionID, childTitle: title, immediate: true })
  }

  /** Protects a Subagent from automatic eviction and blocks manual model edits; default sync still applies. */
  async function toggleKeep(node: AgentNode) {
    const sessionID = node.sessionID
    if (!sessionID) return
    const title = node.title
    const kept = Boolean(root().keptSubagents?.[sessionID])
    const next = { ...root().keptSubagents }
    if (kept) delete next[sessionID]
    else next[sessionID] = true
    const previous = { ...root().keptSubagents }
    await updateRoot((draft) => {
      draft.keptSubagents = next
    })
    try {
      await writeKeptEntry(next)
    } catch (error) {
      // 服务端只认条目：写失败时回滚本地保护，明说未生效，不发成功通知。
      await updateRoot((draft) => {
        draft.keptSubagents = previous
      })
      props.context.ui.toast.show({ message: `${title} 的保护状态未生效：${errorText(error)}` })
      return
    }
    props.context.ui.toast.show({
      message: kept
        ? `${node.title} 已取消保护，可被自动淘汰，模型也可以被修改。`
        : `${node.title} 已保护，不会被自动淘汰；手动改模型需先取消保护，默认模型同步仍会生效。`,
    })
    await notifyManual({
      action: kept ? "unkeep" : "keep",
      childID: sessionID,
      childTitle: title,
    })
  }

  const { evictExcessSubagents } = createEvictionActions({
    context: props.context,
    sessionID: props.sessionID,
    rootSessionID,
    root,
    subagentLimit,
    directSubagents,
    tree,
    flagshipLimit,
  })
  createEffect(() => {
    if (!ready()) return
    if (!collabOn()) return
    directSubagents().length
    subagentLimit()
    flagshipCount()
    flagshipLimit()
    void evictExcessSubagents()
  })

  async function openOversightAudit() {
    const events = await recentOversightEvents(20)
    const message =
      events.length > 0
        ? events
            .slice()
            .reverse()
            .map((event) => `${String(event.ts ?? "")} ${String(event.type ?? "")} ${JSON.stringify(event.oversight ?? {})}`)
            .join("\n")
        : "暂无监管审计事件。"
    await props.context.ui.dialog.alert({ title: "监管审计（最近 20 条）", message })
  }

  async function openActions(node: AgentNode) {
    if (node.kind !== "subagent") return
    const kept = Boolean(node.sessionID && root().keptSubagents?.[node.sessionID])
    const selected = await props.context.ui.dialog.select<AgentAction>({
      title: node.title,
      options: [
        { value: { kind: "model" }, title: "修改模型", description: "修改这个子代理的模型策略" },
        { value: { kind: "open" }, title: "打开子会话", description: "切换到该子代理会话" },
        { value: { kind: "compact" }, title: "压缩上下文", description: "对该子代理发起原生上下文压缩" },
        {
          value: { kind: "keep" },
          title: kept ? "取消保护" : "保护此子代理",
          description: kept
            ? "允许自动淘汰这个子代理，模型也可以被修改"
            : "不会被自动淘汰；手动改模型需先取消保护，默认模型同步仍会生效",
        },
        { value: { kind: "delete" }, title: "删除 Subagent", description: "删除该子会话及其上下文，不可恢复" },
      ],
    })
    if (!selected) return
    if (selected.kind === "model") return openModel(node)
    if (selected.kind === "compact") return compactSubagent(node)
    if (selected.kind === "keep") return toggleKeep(node)
    if (selected.kind === "delete") return deleteSubagent(node)
    if (node.sessionID) props.context.ui.router.navigate({ type: "session", sessionID: node.sessionID })
  }

  return (
    <AgentPanelView
      collabOn={collabOn}
      setCollabEnabled={setCollabEnabled}
      theme={theme}
      tree={tree}
      openSettings={openSettings}
      openDefaults={openDefaults}
      setMeasuredWidth={setMeasuredWidth}
      headerText={headerText}
      defaultLabel={defaultLabel}
      subagentOverLimit={subagentOverLimit}
      openOversightAudit={openOversightAudit}
      subagentCountText={subagentCountText}
      openOversight={openOversight}
      oversightText={oversightText}
      rows={rows}
      setExpanded={setExpanded}
      rowPrefix={rowPrefix}
      titleColor={titleColor}
      rowTitle={rowTitle}
      openActions={openActions}
      rowInfo={rowInfo}
      warningColor={warningColor}
      openModel={openModel}
      badgeColor={badgeColor}
      openSubagentOversight={openSubagentOversight}
      criticRecord={criticRecord}
      criticColor={criticColor}
      openCritic={openCritic}
      criticIndent={criticIndent}
    />
  )
}

/** Plugin ids own the durable storage namespace; keep the pre-rename one here. */
export const PLUGIN_ID = "superagent.agents"
export const STORAGE_KEY = "superagent.agents"

export default PluginDef.define({
  id: PLUGIN_ID,
  setup(context) {
    migrateLegacyPluginStorage(storageDirectory(context.app.channel), STORAGE_KEY, PLUGIN_ID)
    context.ui.slot({
      append: "sidebar.content",
      render: (props) => <SidebarAgents context={context} sessionID={props.sessionID} />,
    })
  },
})
