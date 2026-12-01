/**
 * TUI 面板的设置类动作：报告风格与提示词、子代理与旗舰上限、备用模型与各开关、
 * 监管力度（root 与单个子代理）。
 *
 * 依赖由 SidebarAgents 以访问器注入；本模块不持有状态，也不创建 effect。
 * 调用链：index.tsx 的 createSettingsActions → openSettings 与 AgentPanelView
 * 的同名回调。
 */

import type { Plugin } from "@opencode/plugin/tui"
import type { AgentNode } from "./agent-tree"
import { DEFAULT_MAX_FLAGSHIP_SUBAGENTS, effectiveFlagshipLimit } from "./flagship"
import type { ModelRef } from "./model-policy"
import { modelLabel } from "./model-variant"
import {
  OVERSIGHT_LEVEL_NAMES,
  oversightLevelForPin,
  type OversightContract,
  type OversightLevel,
} from "./oversight"
import { appendOversightEvent } from "./panel-critic"
import {
  INSTRUCTION_KEYS,
  OVERSIGHT_LEVEL_DESCRIPTIONS,
  SUPERAGENT_DEFAULTS,
  reportStyleLabel,
  summarize,
} from "./panel-defaults"
import type { ManualOpAction, ManualOpDetail } from "./panel-notify"
import type { FallbackAction, ModelInfo, OversightAction, PolicyAction } from "./panel-types"
import type { RootSettings } from "./session-scope"

/** 当前 root 的会话策略视图：指令条目与 root 设置合并后的结果。 */
type SettingsPolicy = {
  reportStyle: string
  reportStyleCustom: boolean
  sessionPrompt: string
  sessionPromptCustom: boolean
  taskPrompt: string
  taskPromptCustom: boolean
  maxSubagents: string
  maxSubagentsCustom: boolean
  maxFlagshipSubagents: string
  maxFlagshipSubagentsCustom: boolean
  assignmentPrompt: string
  assignmentPromptCustom: boolean
}

/** 调小旗舰上限后的收敛结果：切了几个、跳过几个、为什么。 */
type FlagshipConvergeResult = {
  target?: ModelRef
  reason?: "auto" | "missing-target" | "unavailable-target"
  switched: number
  skipped: number
  failures: string[]
}

export function createSettingsActions(deps: {
  context: Plugin.Context
  policy: () => SettingsPolicy
  putInstruction: (key: string, value: string | number) => Promise<unknown>
  removeInstruction: (key: string) => Promise<unknown>
  saveInstructionText: (key: string, value: string) => Promise<unknown>
  updateRoot: (mutation: (draft: RootSettings) => void) => unknown
  notifySetting: (label: string, value: string) => void
  notifyManual: (input: {
    action: ManualOpAction
    childID?: string
    childTitle?: string
    detail?: ManualOpDetail
    immediate?: boolean
  }) => void
  subagentLimit: () => number
  flagshipLimit: () => number
  convergeFlagships: (keep: number) => Promise<FlagshipConvergeResult>
  names: () => Map<string, string>
  root: () => RootSettings
  instructionText: (key: string) => string
  pickModel: (
    title: string,
    current?: { providerID: string; id: string },
  ) => Promise<{ model: ModelInfo; providerID: string; id: string; variant?: string } | undefined>
  ensureFallbackQuotaDefaults: () => Promise<unknown>
  fallbackEnabled: () => boolean
  criticEnabled: () => boolean
  statusWatch: () => boolean
  loadInstructions: () => Promise<unknown>
  rootOversight: () => OversightContract
  rootSessionID: () => string | undefined
  oversightFor: (sessionID?: string) => OversightContract
}) {
  const {
    context,
    policy,
    putInstruction,
    removeInstruction,
    saveInstructionText,
    updateRoot,
    notifySetting,
    notifyManual,
    subagentLimit,
    flagshipLimit,
    convergeFlagships,
    names,
    root,
    instructionText,
    pickModel,
    ensureFallbackQuotaDefaults,
    fallbackEnabled,
    criticEnabled,
    statusWatch,
    loadInstructions,
    rootOversight,
    rootSessionID,
    oversightFor,
  } = deps

  async function editReportStyle() {
    const selected = await context.ui.dialog.select<string>({
      title: "报告风格",
      options: [
        { value: "concise", title: "简洁", description: "只汇报结论与关键改动" },
        { value: "detailed", title: "详细", description: "汇报过程、依据与验证结果" },
      ],
      current: policy().reportStyle,
    })
    if (selected === undefined) return
    await putInstruction(INSTRUCTION_KEYS.reportStyle, selected)
    context.ui.toast.show({ message: `报告风格已设为${reportStyleLabel(selected)}。` })
    await notifySetting("报告风格", reportStyleLabel(selected))
  }

  async function editSessionPrompt() {
    const value = await context.ui.dialog.prompt({
      title: "会话补充提示词",
      description: "写入当前主会话的模型指令；留空清除。子代理模型不受影响。",
      placeholder: "例如：优先复用现有组件，不新增依赖",
      value: policy().sessionPrompt,
    })
    if (value === undefined) return
    await saveInstructionText(INSTRUCTION_KEYS.sessionPrompt, value)
    context.ui.toast.show({ message: value.trim() ? "会话补充提示词已保存。" : "会话补充提示词已清除。" })
    await notifySetting("会话补充提示词", value.trim() ? summarize(value.trim()) : "已清除")
  }

  async function editTaskPrompt() {
    const value = await context.ui.dialog.prompt({
      title: "当前任务补充提示词",
      description: "写入当前主会话的模型指令；留空清除。",
      placeholder: "例如：本次只改右栏插件，不动其他模块",
      value: policy().taskPrompt,
    })
    if (value === undefined) return
    await saveInstructionText(INSTRUCTION_KEYS.taskPrompt, value)
    context.ui.toast.show({ message: value.trim() ? "当前任务补充提示词已保存。" : "当前任务补充提示词已清除。" })
    await notifySetting("当前任务补充提示词", value.trim() ? summarize(value.trim()) : "已清除")
  }

  async function editMaxSubagents() {
    const value = await context.ui.dialog.prompt({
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
      context.ui.toast.show({ message: "最大子代理数量已清除。" })
      await notifyManual({
        action: "max-subagents",
        detail: { value: String(SUPERAGENT_DEFAULTS.maxSubagents) },
      })
      return
    }
    const parsed = Number(text)
    if (!/^\d+$/.test(text) || !Number.isInteger(parsed) || parsed < 1 || parsed > 20) {
      context.ui.toast.show({ message: "最大子代理数量必须是 1–20 的整数。" })
      return
    }
    await putInstruction(INSTRUCTION_KEYS.maxSubagents, parsed)
    await updateRoot((draft) => {
      draft.maxSubagents = parsed
    })
    context.ui.toast.show({ message: `最大子代理数量已设为 ${parsed}。` })
    await notifyManual({ action: "max-subagents", detail: { value: String(parsed) } })
  }

  /**
   * 调小旗舰上限后的收敛结果：一句话说明切换/跳过；无唯一目标时明确未切换。
   * 失败原因只带首个，避免 toast 过长。
   */
  function convergeSummary(result?: FlagshipConvergeResult) {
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
    const value = await context.ui.dialog.prompt({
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
      context.ui.toast.show({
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
      context.ui.toast.show({ message: "旗舰子代理数量必须是 0–20 的整数。" })
      return
    }
    const nextLimit = effectiveFlagshipLimit(parsed, subagentLimit())
    const converged = nextLimit < flagshipLimit() ? await convergeFlagships(nextLimit) : undefined
    await putInstruction(INSTRUCTION_KEYS.maxFlagshipSubagents, parsed)
    const summary = convergeSummary(converged)
    context.ui.toast.show({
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
    const value = await context.ui.dialog.prompt({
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
    context.ui.toast.show({ message: text ? "任务分配微调提示词已保存。" : "任务分配微调提示词已清除。" })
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
    context.ui.toast.show({ message: `${title}已设为 ${label}。` })
    await notifySetting(title, label)
  }

  async function editFallbackEnabled() {
    const selected = await context.ui.dialog.select<FallbackAction>({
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
    context.ui.toast.show({
      message: selected.kind === "on" ? "已启用限额自动切换备用模型。" : "已停用限额自动切换备用模型。",
    })
    await notifySetting("限额自动切换备用模型", value)
  }

  async function editCriticEnabled() {
    const selected = await context.ui.dialog.select<{ kind: "on" | "off" }>({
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
    context.ui.toast.show({
      message: selected.kind === "on" ? "已启用 critic 他监督复核。" : "已停用 critic 他监督复核。",
    })
    await notifySetting("critic 他监督复核", value)
  }

  async function editStatusWatch() {
    const selected = await context.ui.dialog.select<{ kind: "on" | "off" }>({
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
    context.ui.toast.show({
      message: selected.kind === "on" ? "已启用子代理状态监测。" : "已停用子代理状态监测。",
    })
    // 关闭监测本身也要回传：手动操作记录不依赖这个开关。
    await notifySetting("子代理状态监测", value)
  }

  async function openPolicyEditor() {
    await loadInstructions()
    while (true) {
      const current = policy()
      const selected = await context.ui.dialog.select<PolicyAction>({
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
    const selected = await context.ui.dialog.select<OversightAction>({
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
      context.ui.toast.show({ message: "监管力度已恢复默认 L2。" })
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
    context.ui.toast.show({ message: `监管力度已固定为 L${selected.level}。` })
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
    const selected = await context.ui.dialog.select<OversightAction>({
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
      context.ui.toast.show({ message: `${node.title} 已恢复跟随默认 L${contract.level}。` })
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
    context.ui.toast.show({ message: `${node.title} 的监管力度已固定为 L${selected.level}。` })
    await notifyManual({
      action: "oversight",
      childID: sessionID,
      childTitle: node.title,
      detail: { value: `L${selected.level}` },
    })
  }

  return {
    editReportStyle,
    editSessionPrompt,
    editTaskPrompt,
    editMaxSubagents,
    editMaxFlagshipSubagents,
    editAssignmentPrompt,
    editFallbackModel,
    editFallbackEnabled,
    editCriticEnabled,
    editStatusWatch,
    openPolicyEditor,
    openOversight,
    openSubagentOversight,
  }
}
