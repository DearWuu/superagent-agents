/**
 * Superagent ↔ Subagent 的状态回传：派发台账、回执文案、后台任务识别、通知与提醒文案，
 * 以及子代理看护与周期对账。
 *
 * 本模块不直接依赖宿主 ctx：宿主能力（读会话、读消息、读条目、投递通知、写标记）
 * 全部由调用方注入，所以判定都能被单测直接驱动。宿主接线在 server.ts。
 */

import type { WatchSnapshot } from "./server-state"

/** 派发模式：新建子会话，还是续跑已有子会话。 */
export type DispatchMode = "new" | "steer"

/** 续跑前置中断的结果：无需中断、已中断、显式关闭、中断失败。 */
export type InterruptState = "not-needed" | "interrupted" | "off" | "failed"

/** 派发判定：放行还是被拒绝。 */
export type DispatchDecision = "allowed" | "denied"

/** 一次派发的登记信息：回执、告警与状态回传都以它为准。 */
export type DispatchRecord = {
  callID: string
  parentID: string
  /** 派发所在 root；开关与上限都按 root 生效。 */
  rootID?: string
  /** 子会话 ID：派发成功后才有。 */
  childID?: string
  description: string
  agent: string
  model?: string
  mode: DispatchMode
  decision: DispatchDecision
  background: boolean
  interrupt: InterruptState
  evicted: string[]
  warnings: string[]
  /** 拒绝原因（decision=denied 时有值）。 */
  reason?: string
  /** 子会话当前状态：running / completed / error / cancelled。 */
  state?: string
  elapsedMs?: number
  startedAt: number
  updatedAt: number
}

export type DispatchInit = {
  parentID: string
  rootID?: string
  description?: string
  agent?: string
  model?: string
  mode?: DispatchMode
  decision?: DispatchDecision
  background?: boolean
  interrupt?: InterruptState
  evicted?: string[]
  warnings?: string[]
  startedAt?: number
}

export type DispatchPatch = Partial<Omit<DispatchRecord, "callID" | "startedAt">>

export type DispatchLedger = {
  /** 登记一次派发；同一 callID 合并，不重置已记录的字段。 */
  begin: (callID: string, init: DispatchInit) => DispatchRecord
  /** 改写登记信息；没有该 callID 时什么都不做（协作关闭的调用不进台账）。 */
  update: (callID: string, patch: DispatchPatch) => DispatchRecord | undefined
  /** 追加一条告警（fail-open 等）。 */
  warn: (callID: string, text: string) => DispatchRecord | undefined
  peek: (callID: string) => DispatchRecord | undefined
  /** 取出并移除。 */
  take: (callID: string) => DispatchRecord | undefined
  /** 清掉过期登记，并维持上限。 */
  prune: (now?: number, maxAgeMs?: number) => void
  size: () => number
}

/** 台账默认上限：超出后淘汰最旧的一条。 */
export const DISPATCH_LEDGER_LIMIT = 200
/** 台账默认保留时长。 */
export const DISPATCH_LEDGER_TTL_MS = 6 * 60 * 60 * 1000
/** 回执最大长度（字符）。 */
export const MAX_RECEIPT_LENGTH = 500
/** 完成/后台通知整卡最大长度（字符，含标签与 description）。 */
export const MAX_NOTICE_TEXT_LENGTH = 4000

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function toArray(value: unknown): any[] {
  if (Array.isArray(value)) return value
  if (isRecord(value) && Array.isArray(value.data)) return value.data
  return []
}

function copyRecord(record: DispatchRecord): DispatchRecord {
  return { ...record, evicted: [...record.evicted], warnings: [...record.warnings] }
}

/**
 * 派发台账：按 callID 合并登记，回执与状态回传都从这里取。
 * 不含模块级可变状态：每个实例一份，测试可多实例并存。
 */
export function createDispatchLedger(limit = DISPATCH_LEDGER_LIMIT): DispatchLedger {
  const records = new Map<string, DispatchRecord>()
  const cap = Math.max(1, Math.floor(limit))
  const evictOldest = () => {
    while (records.size > cap) {
      let oldestKey: string | undefined
      let oldestAt = Number.POSITIVE_INFINITY
      for (const [key, record] of records) {
        if (record.startedAt < oldestAt) {
          oldestAt = record.startedAt
          oldestKey = key
        }
      }
      if (oldestKey === undefined) return
      records.delete(oldestKey)
    }
  }
  const begin = (callID: string, init: DispatchInit): DispatchRecord => {
    const now = Date.now()
    const existing = records.get(callID)
    const base: DispatchRecord = existing ?? {
      callID,
      parentID: init.parentID,
      description: "",
      agent: "",
      mode: "new",
      decision: "allowed",
      background: false,
      interrupt: "not-needed",
      evicted: [],
      warnings: [],
      startedAt: init.startedAt ?? now,
      updatedAt: now,
    }
    const record: DispatchRecord = {
      ...base,
      callID,
      parentID: init.parentID ?? base.parentID,
      rootID: init.rootID ?? base.rootID,
      description: init.description ?? base.description,
      agent: init.agent ?? base.agent,
      model: init.model ?? base.model,
      mode: init.mode ?? base.mode,
      decision: init.decision ?? base.decision,
      background: init.background ?? base.background,
      interrupt: init.interrupt ?? base.interrupt,
      evicted: init.evicted ? [...init.evicted] : [...base.evicted],
      warnings: init.warnings ? [...init.warnings] : [...base.warnings],
      startedAt: base.startedAt,
      updatedAt: now,
    }
    records.set(callID, record)
    evictOldest()
    return copyRecord(record)
  }
  const update = (callID: string, patch: DispatchPatch): DispatchRecord | undefined => {
    const existing = records.get(callID)
    if (!existing) return undefined
    const next: DispatchRecord = {
      ...existing,
      ...patch,
      evicted: patch.evicted ? [...patch.evicted] : existing.evicted,
      warnings: patch.warnings ? [...patch.warnings] : existing.warnings,
      updatedAt: Date.now(),
    }
    records.set(callID, next)
    return copyRecord(next)
  }
  const warn = (callID: string, text: string): DispatchRecord | undefined => {
    const existing = records.get(callID)
    if (!existing) return undefined
    return update(callID, { warnings: [...existing.warnings, text] })
  }
  const peek = (callID: string): DispatchRecord | undefined => {
    const found = records.get(callID)
    return found ? copyRecord(found) : undefined
  }
  const take = (callID: string): DispatchRecord | undefined => {
    const found = peek(callID)
    if (found) records.delete(callID)
    return found
  }
  const prune = (now = Date.now(), maxAgeMs = DISPATCH_LEDGER_TTL_MS) => {
    for (const [key, record] of records) {
      if (now - record.updatedAt > maxAgeMs) records.delete(key)
    }
    evictOldest()
  }
  return { begin, update, warn, peek, take, prune, size: () => records.size }
}

/** 派发结果：决定回执里的 dispatch 与 state。 */
export type DispatchOutcome = {
  ok?: boolean
  state?: string
  warning?: string
}

/**
 * 派发回执：一行键值，模型一眼能看懂这次派发发生了什么。
 * 失败或告警追加 `warning=`；总长不超过 500 字。
 */
export function formatDispatchReceipt(record: DispatchRecord, outcome: DispatchOutcome = {}): string {
  const ok = outcome.ok !== false && record.decision !== "denied"
  const parts: string[] = [`[superagent] dispatch=${ok ? "ok" : "failed"}`, `mode=${record.mode}`]
  if (record.childID) parts.push(`child=${record.childID}`)
  // state 只算一次：展示与“是否承诺后续通知”必须同一口径。
  const state = outcome.state ?? record.state ?? (record.background ? "running" : "completed")
  parts.push(`state=${state}`)
  if (record.model) parts.push(`model=${record.model}`)
  parts.push(`interrupt=${record.interrupt}`)
  if (record.evicted.length > 0) parts.push(`evicted=${record.evicted.join(",")}`)
  // 只有仍在运行/等待后台收尾的派发才需要承诺后续通知；前台已完成的调用
  // 工具结果本身就是最终输出，再写“完成后自动通知”会误导模型。
  // background 且回执没写 state 时按 running 算，同样要承诺后续通知。
  if (ok && state === "running") parts.push("完成后自动通知")
  const warnings = [...record.warnings, ...(outcome.warning ? [outcome.warning] : [])]
  for (const warning of warnings) parts.push(`warning=${warning}`)
  const text = parts.join(" · ")
  return text.length > MAX_RECEIPT_LENGTH ? `${text.slice(0, MAX_RECEIPT_LENGTH - 1)}…` : text
}

/**
 * 把回执挂到工具结果上：优先 content，其次 output，最后 metadata.superagent。
 * 不改变 result 的类型；任何异常都吞掉并原样返回。
 */
export function attachDispatchReceipt(result: any, text: string): any {
  try {
    if (!isRecord(result)) return result
    if (typeof result.content === "string") {
      result.content = result.content ? `${result.content}\n${text}` : text
      return result
    }
    if (Array.isArray(result.content)) {
      result.content = [...result.content, { type: "text", text }]
      return result
    }
    if (typeof result.output === "string") {
      result.output = result.output ? `${result.output}\n${text}` : text
      return result
    }
    const metadata = isRecord(result.metadata) ? result.metadata : {}
    result.metadata = { ...metadata, superagent: text }
    return result
  } catch {
    return result
  }
}

/** 一个还在跑的后台任务。 */
export type BackgroundJob = {
  kind: "shell" | "subagent"
  id: string
  command: string
}

/** 后台 shell 消息：后台启动且仍在运行。 */
export function isRunningBackgroundShell(message: unknown): BackgroundJob | undefined {
  const record = isRecord(message) ? message : undefined
  if (!record || record.type !== "shell") return undefined
  const metadata = isRecord(record.metadata) ? record.metadata : undefined
  if (!metadata || metadata.background !== true) return undefined
  if (record.status !== "running") return undefined
  const id = typeof record.shellID === "string" && record.shellID ? record.shellID : typeof record.id === "string" ? record.id : ""
  return { kind: "shell", id, command: typeof record.command === "string" ? record.command : "" }
}

function partsOf(message: Record<string, any>): any[] {
  if (Array.isArray(message.content)) return message.content
  if (Array.isArray(message.parts)) return message.parts
  return []
}

/** 子代理工具结果里仍在跑的子会话。 */
function runningSubagentJob(part: unknown): BackgroundJob | undefined {
  if (!isRecord(part) || part.type !== "tool") return undefined
  const state = isRecord(part.state) ? part.state : undefined
  if (!state) return undefined
  const metadata = isRecord(state.metadata) ? state.metadata : undefined
  if (!metadata || metadata.status !== "running") return undefined
  const sessionID = typeof metadata.sessionID === "string" ? metadata.sessionID : undefined
  if (!sessionID) return undefined
  const input = isRecord(state.input) ? state.input : {}
  const description = typeof input.description === "string" ? input.description : ""
  const agent = typeof input.agent === "string" ? input.agent : ""
  return { kind: "subagent", id: sessionID, command: description || agent || "subagent" }
}

/** 会话消息里所有还在跑的后台任务。 */
export function collectBackgroundJobs(messages: unknown): BackgroundJob[] {
  const jobs: BackgroundJob[] = []
  for (const message of toArray(messages)) {
    const shell = isRunningBackgroundShell(message)
    if (shell) jobs.push(shell)
    if (!isRecord(message)) continue
    for (const part of partsOf(message)) {
      const job = runningSubagentJob(part)
      if (job) jobs.push(job)
    }
  }
  return jobs
}

/** 后台任务集合的签名：任务换了一批就要重新通知。 */
export function jobSignature(jobs: BackgroundJob[]): string {
  return jobs
    .map((job) => `${job.kind}:${job.id}`)
    .sort()
    .join("|")
}

/** 子会话结束态：完成、失败还是中断。 */
export type CompletionState = "completed" | "error" | "cancelled"

/** 会话 outcome 到结束态的映射；认不出就返回 undefined。 */
export function completionState(outcome: unknown): CompletionState | undefined {
  if (outcome === "succeeded") return "completed"
  if (outcome === "failed" || outcome === "error") return "error"
  if (outcome === "interrupted" || outcome === "cancelled") return "cancelled"
  return undefined
}

/** 判重时可接受的结束态写法（宿主与插件的措辞可能不同）。 */
export function noticeStates(state: CompletionState): string[] {
  if (state === "error") return ["error", "failed"]
  if (state === "cancelled") return ["cancelled", "interrupted"]
  return ["completed", "succeeded"]
}

/** 完成/后台通知正文。 */
export function formatBackgroundNotice(input: {
  childID: string
  description?: string
  jobs: BackgroundJob[]
}): string {
  const lines: string[] = [`子代理回合已结束，但仍有 ${input.jobs.length} 个后台任务在运行：`]
  // 后台命令可能很长，通知只保留可识别的开头，避免把主会话上下文撑爆。
  for (const job of input.jobs) {
    const command = job.command.length > 200 ? `${job.command.slice(0, 199)}…` : job.command
    lines.push(`- ${job.kind}: ${command}`)
  }
  lines.push("结束后会再次通知。")
  return formatSubagentCard({
    childID: input.childID,
    description: input.description,
    state: RUNTIME_STATE_BACKGROUND,
    text: lines.join("\n"),
  })
}

/**
 * 卡片属性值转义：引号会截断属性值，换行会把标签拆成两行。
 * 只转义这两类，其余字符原样保留。
 */
function escapeCardAttribute(value: string): string {
  return value.replace(/"/g, "&quot;").replace(/[\r\n]+/g, " ")
}

/** 卡片属性值里唯一的实体：截断时不能留下半截。 */
const CARD_ENTITY = "&quot;"

/** 按预算截断转义后的属性值：结尾不切半截实体。 */
function clipCardAttribute(value: string, max: number): string {
  if (value.length <= max) return value
  const clipped = value.slice(0, max)
  const amp = clipped.lastIndexOf("&")
  if (amp < 0) return clipped
  const tail = clipped.slice(amp)
  if (tail.length < CARD_ENTITY.length && CARD_ENTITY.startsWith(tail)) return clipped.slice(0, amp)
  return clipped
}

/**
 * 生成完整闭合的 subagent 卡：description 与正文共用 4000 字预算。
 * 标签结构优先保留，description 与正文按顺序占用预算，绝不截断闭合标签。
 */
function formatSubagentCard(input: {
  childID: string
  description?: string
  state: string
  text: string
}): string {
  const hasDescription = Boolean(input.description)
  const opening = (description: string) => {
    const attributes = [`sessionID="${input.childID}"`, `state="${input.state}"`]
    if (hasDescription) attributes.push(`description="${description}"`)
    return `<subagent ${attributes.join(" ")}>`
  }
  const closing = "\n</subagent>"
  const fixedLength = opening("").length + 1 + closing.length
  const variableBudget = Math.max(0, MAX_NOTICE_TEXT_LENGTH - fixedLength)
  // 先转义再按预算截断：属性值里的引号与换行不能破坏标签结构。
  const description = clipCardAttribute(escapeCardAttribute(input.description ?? ""), variableBudget)
  const body = input.text.slice(0, Math.max(0, variableBudget - description.length))
  return `${opening(description)}\n${body}${closing}`
}

/** 完成/失败/中断的通知正文：格式与原生 `<subagent ...>` 一致。 */
export function formatCompletionNotice(input: {
  childID: string
  description?: string
  state: CompletionState
  text?: string
}): string {
  return formatSubagentCard({ ...input, text: input.text ?? "" })
}

/** 对账兜底的提醒正文。 */
export function formatWatchReminder(input: { childID: string; state: CompletionState }): string {
  return `[superagent] 监测到子代理 ${input.childID} 已停止（${input.state}），此前没有收到完成确认；如已知晓可忽略。`
}

/**
 * 停滞上报正文：连续两次探针之间都没有新进展，请 root 收口，
 * 交进度与未完成项，再决定续跑、拆分或升级模型。
 */
export function formatStallNotice(input: { childID: string; stallCount: number }): string {
  return `[superagent] 子代理 ${input.childID} 已两次无进展，请收口：交进度与未完成项，再决定续跑、拆分或升级模型。连续无进展 ${input.stallCount} 次。`
}

function noticeMetadata(message: Record<string, any>): Record<string, any> | undefined {
  if (isRecord(message.metadata)) return message.metadata
  if (isRecord(message.payload) && isRecord(message.payload.metadata)) return message.payload.metadata
  return undefined
}

/** 消息正文：文本、parts 文本与工具结果文本都算。 */
export function messageText(message: unknown): string {
  const record = isRecord(message) ? message : undefined
  if (!record) return ""
  const chunks: string[] = []
  const push = (value: unknown) => {
    if (typeof value === "string" && value.trim()) chunks.push(value)
  }
  push(record.text)
  if (isRecord(record.payload)) push(record.payload.text)
  for (const part of partsOf(record)) {
    if (!isRecord(part)) continue
    if (part.type === "text" || part.type === undefined) push(part.text)
    if (part.type === "tool" && isRecord(part.state) && Array.isArray(part.state.content)) {
      for (const item of part.state.content) {
        if (isRecord(item) && item.type === "text") push(item.text)
      }
    }
  }
  return chunks.join("\n").trim()
}

/** 最后一条 assistant 消息的正文：只取文本片段，不混入推理与工具输出。 */
export function finalAssistantText(messages: unknown): string {
  const list = toArray(messages)
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const record = isRecord(list[index]) ? list[index] : undefined
    if (!record) continue
    if (record.type !== "assistant" && record.role !== "assistant") continue
    const chunks: string[] = []
    if (typeof record.text === "string" && record.text.trim()) chunks.push(record.text)
    for (const part of partsOf(record)) {
      if (!isRecord(part) || part.type !== "text") continue
      if (typeof part.text === "string" && part.text.trim()) chunks.push(part.text)
    }
    const text = chunks.join("\n").trim()
    if (text) return text
  }
  return ""
}

/** 消息时间：兼容毫秒时间戳、ISO 字符串与 Date。 */
export function messageTime(message: unknown): number {
  const record = isRecord(message) ? message : undefined
  const time = record && isRecord(record.time) ? record.time : undefined
  const created = time?.created
  if (typeof created === "number") return created
  if (typeof created === "string") {
    const parsed = Date.parse(created)
    return Number.isNaN(parsed) ? 0 : parsed
  }
  if (created instanceof Date) return created.getTime()
  return 0
}

/**
 * parent 在某个时刻之后有没有自己产出的消息：通知消息本身不算。
 * 只看时间与来源，不解析正文语义。
 */
export function hasParentActivityAfter(messages: unknown, since: number, childID: string): boolean {
  for (const message of toArray(messages)) {
    const record = isRecord(message) ? message : undefined
    if (!record) continue
    if (messageTime(record) <= since) continue
    const metadata = noticeMetadata(record)
    const source = metadata && typeof metadata.source === "string" ? metadata.source : undefined
    if (source === "superagent-agents" || source === "subagent") continue
    const noticeChild = metadata && typeof metadata.childID === "string" ? metadata.childID : undefined
    if (noticeChild === childID) continue
    return true
  }
  return false
}

/**
 * 这张卡是不是「回合结束但后台任务仍在跑」：core 会把这种卡标成
 * `metadata.state="completed"`，正文标签却还是 `state="running"`、并写明
 * `Background work still running`。它不是终态通知——后台任务真正结束后
 * 还要再发一条，判重不能把它当成「parent 已经知道了」。
 */
export function noticeSaysStillRunning(message: unknown, childID: string): boolean {
  const record = isRecord(message) ? message : undefined
  if (!record) return false
  const text = messageText(record)
  if (!text) return false
  if (text.includes("Background work still running")) return true
  const marker = `<subagent sessionID="${childID}"`
  const index = text.indexOf(marker)
  if (index < 0) return false
  const end = text.indexOf(">", index)
  const tag = end < 0 ? text.slice(index) : text.slice(index, end)
  return tag.includes('state="running"')
}

/**
 * 判重：这个子会话是否已经收到过完成通知。
 * 认 metadata 的 source + childID，也认正文里的 `<subagent sessionID="...">`。
 * metadata 命中后仍要排除「后台仍在跑」的卡，否则真正的完成通知会被它吞掉。
 */
export function hasNotice(
  messages: unknown,
  options: { childID: string; state?: string | string[]; sources: string[]; since?: number },
): boolean {
  const states = options.state === undefined ? undefined : Array.isArray(options.state) ? options.state : [options.state]
  const sources = new Set(options.sources)
  for (const message of toArray(messages)) {
    const record = isRecord(message) ? message : undefined
    if (!record) continue
    // 旧格式消息没有可信时间，保留原判重语义；有时间的卡必须属于当前轮。
    const createdAt = messageTime(record)
    if (options.since !== undefined && createdAt > 0 && createdAt < options.since) continue
    const metadata = noticeMetadata(record)
    if (metadata) {
      const source = typeof metadata.source === "string" ? metadata.source : undefined
      const childID = typeof metadata.childID === "string" ? metadata.childID : undefined
      const state = typeof metadata.state === "string" ? metadata.state : undefined
      if (source && sources.has(source) && childID === options.childID) {
        if (!states || (state !== undefined && states.includes(state))) {
          if (!noticeSaysStillRunning(record, options.childID)) return true
        }
      }
    }
    const text = messageText(record)
    if (!text) continue
    const marker = `<subagent sessionID="${options.childID}"`
    const index = text.indexOf(marker)
    if (index < 0) continue
    const end = text.indexOf(">", index)
    const tag = end < 0 ? text.slice(index) : text.slice(index, end)
    if (states) {
      const matched = states.some((state) => tag.includes(`state="${state}"`))
      if (!matched) continue
    }
    return true
  }
  return false
}

/**
 * 终态通知判重：原生通知、插件自己的通知、前台工具结果正文里的 `<subagent ...>` 都算。
 */
export function terminalNoticeSeen(
  messages: unknown,
  childID: string,
  state: CompletionState,
  since?: number,
): boolean {
  return hasNotice(messages, {
    childID,
    state: noticeStates(state),
    sources: ["subagent", "superagent-agents"],
    since,
  })
}

/** 运行状态标记的元数据键：子代理回合已结束但后台任务还在跑。 */
export const RUNTIME_METADATA_KEY = "superagent.runtime"
/** 运行状态标记的取值：回合已结束、后台任务仍在跑。 */
export const RUNTIME_STATE_BACKGROUND = "idle-background"

/** 子代理状态监测开关的指令条目键（root 级）。 */
export const STATUS_WATCH_KEY = "superagent.status-watch"

/**
 * 状态监测开关：缺省、非法值一律按启用处理。
 * 只有明确的 false 才停用。
 */
export function statusWatchEnabled(entries: unknown): boolean {
  const entry = toArray(entries).find((item) => isRecord(item) && item.key === STATUS_WATCH_KEY)
  if (!entry) return true
  const value = (entry as Record<string, unknown>).value
  if (typeof value === "boolean") return value
  if (typeof value !== "string") return true
  const text = value.trim().toLowerCase()
  if (text === "false") return false
  return true
}

/* ---------------- 看护、通知与对账 ---------------- */

/** 等原生完成通知落地的等待：原生先到就不重复发。 */
export const NATIVE_NOTICE_WAIT_MS = 1200
/** 原生通知与 register 的时钟可能存在少量偏差；只放宽本轮开始前 1 秒。 */
const NOTICE_TIME_SKEW_MS = 1000
/** shell 结束事件后再等一会儿，等消息状态落盘。 */
export const SHELL_SETTLE_DELAY_MS = 300
/**
 * busy 竞态的快速重试：结束事件可能早于 idle 落库，稍后再看一次；
 * 有界重试，超限后交给周期对账兜底。
 */
export const STATUS_BUSY_RETRY_MS = 800
export const STATUS_BUSY_RETRY_LIMIT = 2
/** 看护项上限与存活时长。 */
const WATCH_LIMIT = 200
const WATCH_TTL_MS = 6 * 60 * 60 * 1000
/** 对账兜底的总提醒上限。 */
const MAX_REMINDERS = 2
/** 对账周期：默认 60s。 */
export const STATUS_RECONCILE_INTERVAL_MS = 60_000
/** 后台任务全部结束后的收尾文案。 */
const BACKGROUND_DONE_TEXT = "子代理的后台任务已全部结束。"

/** 会话是否仍在执行：有 busy 且没有更新的 idle。 */
export function isSessionBusy(session: unknown): boolean {
  const info = isRecord(session) ? session : undefined
  const time = info && isRecord(info.time) ? info.time : undefined
  const busy = typeof time?.busy === "number" ? time.busy : undefined
  if (busy === undefined) return false
  const idle = typeof time?.idle === "number" ? time.idle : undefined
  return idle === undefined || busy > idle
}

/** 终态通知至少需要会话侧 outcome 或 idle 证据，不能只信一次事件类型。 */
function hasSessionTerminalEvidence(session: unknown, since?: number): boolean {
  const info = isRecord(session) ? session : undefined
  const time = info && isRecord(info.time) ? info.time : undefined
  const idle = typeof time?.idle === "number" ? time.idle : undefined
  if (since !== undefined) return idle !== undefined && idle >= since
  return completionState(info?.outcome) !== undefined || idle !== undefined
}

function errorText(cause: unknown) {
  if (cause instanceof Error) return cause.message
  return String(cause)
}

function nativeNoticeTime(value: NativeNoticeInput["time"]): number | undefined {
  if (value instanceof Date) return value.getTime()
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? undefined : parsed
  }
  return undefined
}

function nativeNoticeKind(state: string, text: string): Pick<NativeNoticeObservation, "kind" | "state"> | undefined {
  const textState = /<subagent\b[^>]*\bstate=["']([^"']+)["']/i.exec(text)?.[1]
  // core 的 background 卡 metadata 可能是 completed，必须以正文的 running 标记为准。
  if (
    text.includes("Background work still running") ||
    state === "running" ||
    state === RUNTIME_STATE_BACKGROUND ||
    state === "background-running" ||
    textState === "running"
  ) {
    return { kind: "background" }
  }
  const terminal = state === "completed" ? "completed" : completionState(state) ?? completionState(textState)
  return terminal ? { kind: "terminal", state: terminal } : undefined
}

function sessionInfo(raw: unknown): Record<string, any> | undefined {
  if (!isRecord(raw)) return undefined
  if (isRecord(raw.data)) return raw.data
  return raw
}

/** 原生 inbox.enqueued 通知观察；time 缺省时按观察时刻计入当前轮。 */
export type NativeNoticeInput = {
  childID: string
  state: string
  text?: string
  time?: number | string | Date
  /** 入队消息 ID：delivered/cancelled 事件按它回标；缺失则永远无法确认投递。 */
  inboxID?: string
}

/** 原生 inbox.delivered / cancelled 事件回标；time 取事件 created。 */
export type NativeDeliveryInput = {
  inboxID: string
  time?: number | string | Date
}

type NativeNoticeObservation = {
  kind: "terminal" | "background"
  state?: CompletionState
  text: string
  observedAt: number
  enqueuedAt: number
  inboxID?: string
  /** enqueued ≠ 已通知：只有 delivered 回标后才算 parent 真的能看见。 */
  delivered?: boolean
  deliveredAt?: number
  cancelled?: boolean
}

type PendingCompletion = {
  state: CompletionState
  text: string
  pendingAt: number
}

/** 一个子代理的看护项。 */
export type StatusWatch = {
  parentID: string
  rootID?: string
  description: string
  agent: string
  mode: "foreground" | "background"
  /** watch 期望子会话继续跑（后台派发）还是已经收尾。 */
  expected: "running" | "stopped"
  backgroundNotified: boolean
  backgroundSignature?: string
  startedAt: number
  /** 当前轮观察到的原生通知；换轮随 watch 一起替换。 */
  nativeNotices?: NativeNoticeObservation[]
  /** 后台终态已确认但原生通知尚未可见，等待既有 reconcile 发完整完成卡。 */
  pendingCompletion?: PendingCompletion
  /** 首次看到完成通知的时间；parent 之后一直没动作才补发提醒。 */
  noticeSeenAt?: number
  /** 首次发现子代理停掉的时间：只 arm，提醒要等下一个对账周期。 */
  reminderArmedAt?: number
  remindedStates: string[]
  /** 对账补发被父会话忙阻塞时，每 state 只记一次 blocked 日志。 */
  completionBlockedLogged?: string[]
  /** busy 竞态已经快速重试过几次；收尾成功或换一轮后归零。 */
  busyRetries?: number
  /** 是否已经挂着一个待触发的 busy 快速重试：同一看护项同时只留一个。 */
  busyRetryPending?: boolean
}

/** 看护项登记信息。 */
export type StatusWatchInput = {
  childID: string
  parentID: string
  rootID?: string
  description: string
  agent: string
  background: boolean
}

/** 看护器需要的宿主能力：全部由调用方注入，模块本身不碰 ctx。 */
export type StatusWatcherDeps = {
  readSession: (sessionID: string) => Promise<any>
  readMessages: (sessionID: string) => Promise<any[]>
  readEntries: (sessionID: string) => Promise<any[]>
  notifyParent: (input: {
    sessionID: string
    text: string
    description: string
    metadata: Record<string, unknown>
  }) => Promise<void>
  markRuntime: (sessionID: string, background: unknown) => Promise<void>
  clearRuntime: (sessionID: string) => Promise<void>
  write: (record: Record<string, unknown>) => void
  /** 收尾后按上限淘汰超额子代理；失败只记日志，不影响收尾。 */
  evictExcess?: (input: { childID: string; parentID: string; rootID?: string }) => Promise<void>
  /** busy 竞态的快速重试间隔（毫秒），默认 800。 */
  settleRetryMs?: number
  /** 快速重试次数上限，默认 2；超限后交给周期对账。 */
  settleRetryLimit?: number
  /** 原生通知落地等待（毫秒），默认 1200；测试可缩短。 */
  nativeNoticeWaitMs?: number
  /** 对账周期（毫秒）。 */
  reconcileIntervalMs?: number
  /** 看护项落盘：插件 reload 后据此恢复；不注入则不落盘。 */
  persistWatches?: (watches: WatchSnapshot[]) => void
  /** 读回落盘的在看护项；不注入则不恢复。 */
  restoreWatches?: () => WatchSnapshot[]
}

/** 一次收尾的请求参数。 */
export type SettleOptions = {
  state?: CompletionState
  delayMs?: number
  force?: boolean
}

/** 收尾请求的内部形态：retry 标记快速重试，watch 固定请求所属轮次。 */
type SettleRequest = SettleOptions & { retry?: boolean; watch?: StatusWatch }

export type StatusWatcher = {
  /** 派发成功后登记看护项：同一 childID 的 steer 更新而不是重复登记。 */
  register: (input: StatusWatchInput) => Promise<void>
  /** 恢复落盘的在看护项（插件 reload 后继续对账）；返回恢复条数。 */
  restore: () => Promise<number>
  /** 排队一次收尾：同一 child 串行，永不阻塞事件消费。 */
  settle: (childID: string, options?: SettleOptions) => void
  /** 观察当前轮原生 inbox.enqueued；返回 false 表示无 watch、旧轮或状态不可识别。 */
  observeNativeNotice: (input: NativeNoticeInput) => boolean
  /** inbox.delivered 回标：按 inboxID 命中观察记录并标记 delivered。 */
  observeNativeDelivery: (input: NativeDeliveryInput) => boolean
  /** inbox.cancelled 回标：按 inboxID 命中观察记录并标记 cancelled。 */
  observeNativeCancel: (input: NativeDeliveryInput) => boolean
  /** 周期对账：兜底检查「子代理停了但没人收到完成确认」。 */
  reconcile: () => Promise<void>
  /** 停表并清空看护项。 */
  stop: () => void
  size: () => number
}

/**
 * 子代理状态看护器：登记看护项、按事件收尾、必要时通知 parent，
 * 并用周期对账兜底「子代理停了但没人收到完成确认」。
 */
export function createStatusWatcher(deps: StatusWatcherDeps): StatusWatcher {
  const write = deps.write
  const watches = new Map<string, StatusWatch>()
  /** 同一 child 的 settle 串行执行，避免并发重复通知。 */
  const settleChains = new Map<string, Promise<void>>()
  /** parent → 上次提醒时的活动时间：parent 之后动过就不再打扰。 */
  const parentReminderBaseline = new Map<string, number>()
  let reminderTotal = 0
  let reconcileTimer: ReturnType<typeof setInterval> | undefined
  /** dispose 后不再投递迟到通知；旧实例的异步收尾不能打扰新实例。 */
  let stopped = false
  /** busy 竞态的快速重试定时器：按 child 替换，stop() 时统一清掉。 */
  const busyRetryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** 定时器要重放的收尾请求：后续更强的显式终态可以升级已挂起的初探。 */
  const busyRetryRequests = new Map<string, SettleRequest>()

  const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

  /* ---------------- 看护项落盘与恢复（插件 reload 后继续对账） ---------------- */

  /** 看护项快照：只留恢复对账必需的关键字段。 */
  const snapshot = (childID: string, watch: StatusWatch): WatchSnapshot => ({
    childID,
    parentID: watch.parentID,
    rootID: watch.rootID,
    description: watch.description,
    agent: watch.agent,
    mode: watch.mode,
    expected: watch.expected,
    startedAt: watch.startedAt,
    backgroundNotified: watch.backgroundNotified,
    backgroundSignature: watch.backgroundSignature,
    noticeSeenAt: watch.noticeSeenAt,
    reminderArmedAt: watch.reminderArmedAt,
    remindedStates: [...watch.remindedStates],
    completionBlockedLogged: [...(watch.completionBlockedLogged ?? [])],
    busyRetries: watch.busyRetries ?? 0,
  })

  /** 落盘当前看护项；写失败只记日志，不影响看护。 */
  const persist = () => {
    if (!deps.persistWatches) return
    try {
      deps.persistWatches([...watches.entries()].map(([childID, watch]) => snapshot(childID, watch)))
    } catch (cause) {
      write({
        event: "watch-store-write-failed",
        decision: "error",
        phase: "persist",
        cause: errorText(cause),
      })
    }
  }

  /** 对账周期：提醒要等 arm 之后至少再过一个周期。 */
  const reconcileIntervalMs = deps.reconcileIntervalMs ?? STATUS_RECONCILE_INTERVAL_MS
  const nativeNoticeWaitMs = deps.nativeNoticeWaitMs ?? NATIVE_NOTICE_WAIT_MS
  const settleRetryMs = deps.settleRetryMs ?? STATUS_BUSY_RETRY_MS
  const settleRetryLimit = deps.settleRetryLimit ?? STATUS_BUSY_RETRY_LIMIT

  /** 停止或换轮后，旧异步收尾不得再操作当前 watch。 */
  const isCurrent = (childID: string, watch: StatusWatch) => !stopped && watches.get(childID) === watch

  /**
   * 后台类判重：观察到原生后台卡入队即算 seen。
   * 后台卡是信息性通知、不承担唤醒职责，只入队未投递（父忙时很常见）也不该再发同代插件卡。
   */
  const hasNativeEnqueued = (watch: StatusWatch) =>
    (watch.nativeNotices ?? []).some((notice) => notice.kind === "background")

  /** 终态类判重：只有 delivered 回标过才算 seen；仅 enqueued 或已取消不算。 */
  const hasNativeDelivered = (watch: StatusWatch, state: CompletionState) =>
    (watch.nativeNotices ?? []).some(
      (notice) =>
        notice.delivered === true &&
        notice.kind === "terminal" &&
        notice.state === state,
    )

  /**
   * server 在 inbox.enqueued 接线后调用这里；watcher 不自行解析宿主事件。
   * 观察记录存放在当前 watch 内，并以 enqueued 时间拒绝旧轮迟到事件。
   */
  const observeNativeNotice = (input: NativeNoticeInput): boolean => {
    if (stopped) return false
    const watch = watches.get(input.childID)
    if (!watch) return false
    const text = input.text ?? ""
    const classified = nativeNoticeKind(input.state, text)
    if (!classified) return false
    const observedAt = Date.now()
    const enqueuedAt = nativeNoticeTime(input.time) ?? observedAt
    // 与其他判重同口径：容忍本轮开始前 1 秒的时钟偏差，更早的才算旧轮事件。
    if (enqueuedAt < watch.startedAt - NOTICE_TIME_SKEW_MS) return false
    const observation: NativeNoticeObservation = { ...classified, text, observedAt, enqueuedAt, inboxID: input.inboxID }
    const notices = [...(watch.nativeNotices ?? [])]
    const duplicate = notices.findIndex(
      (notice) => notice.kind === observation.kind && notice.state === observation.state,
    )
    if (duplicate >= 0) notices[duplicate] = observation
    else notices.push(observation)
    watch.nativeNotices = notices
    write({
      event: "status-native-notice",
      decision: "allow",
      childSessionID: input.childID,
      parentID: watch.parentID,
      state: observation.state ?? RUNTIME_STATE_BACKGROUND,
      enqueuedAt: observation.enqueuedAt,
    })
    return true
  }

  /**
   * inbox.delivered / cancelled 的回标：按 inboxID 扫描各 watch 的观察记录。
   * 字段缺失或无命中只返回 false，不影响其他事件。
   */
  const markNativeDelivery = (input: NativeDeliveryInput, cancelled: boolean) => {
    const matched: Array<{ childID: string; watch: StatusWatch }> = []
    if (stopped) return matched
    const inboxID = input.inboxID
    if (!inboxID) return matched
    const at = nativeNoticeTime(input.time) ?? Date.now()
    for (const [childID, watch] of watches.entries()) {
      let touched = false
      for (const notice of watch.nativeNotices ?? []) {
        if (notice.inboxID !== inboxID) continue
        if (cancelled) notice.cancelled = true
        else {
          notice.delivered = true
          notice.deliveredAt = at
        }
        touched = true
      }
      if (touched) matched.push({ childID, watch })
    }
    return matched
  }

  const observeNativeDelivery = (input: NativeDeliveryInput): boolean => markNativeDelivery(input, false).length > 0

  const observeNativeCancel = (input: NativeDeliveryInput): boolean => {
    const matched = markNativeDelivery(input, true)
    if (matched.length === 0) return false
    const at = nativeNoticeTime(input.time) ?? Date.now()
    for (const { childID, watch } of matched) {
      write({
        event: "status-native-cancelled",
        decision: "allow",
        inboxID: input.inboxID,
        childSessionID: childID,
        parentID: watch.parentID,
        cancelledAt: at,
      })
    }
    return true
  }

  const cancelBusyRetry = (childID: string) => {
    const timer = busyRetryTimers.get(childID)
    if (timer) clearTimeout(timer)
    busyRetryTimers.delete(childID)
    busyRetryRequests.delete(childID)
    const watch = watches.get(childID)
    if (watch) watch.busyRetryPending = false
  }

  /**
   * 收尾撞上忙碌读时的快速重试：结束事件可能早于 idle 落库，稍后再看一次。
   * 重试走 settle 的串行链（不是在 settleStatus 里递归 await），同一 child 不会并发收尾；
   * 同一看护项同时只留一个待重试，次数有上限，超限后交给周期对账兜底。
   */
  const scheduleBusyRetry = (childID: string, watch: StatusWatch, options: SettleRequest) => {
    if (!isCurrent(childID, watch)) return
    if (watch.busyRetryPending) {
      // 无状态初探先挂起、随后才收到 execution 终态时，重放请求要升级成显式终态，
      // 否则旧初探会把本轮唯一一次收尾机会消费掉。
      const previous = busyRetryRequests.get(childID)
      if (previous) {
        busyRetryRequests.set(childID, {
          ...options,
          state: options.state ?? previous.state,
          force: options.force || previous.force,
          retry: true,
        })
      }
      return
    }
    const used = watch.busyRetries ?? 0
    if (used >= settleRetryLimit) return
    watch.busyRetries = used + 1
    watch.busyRetryPending = true
    const request: SettleRequest = { ...options, retry: true }
    busyRetryRequests.set(childID, request)
    const timer = setTimeout(() => {
      if (busyRetryTimers.get(childID) !== timer) return
      const replay = busyRetryRequests.get(childID) ?? request
      busyRetryTimers.delete(childID)
      busyRetryRequests.delete(childID)
      watch.busyRetryPending = false
      if (!isCurrent(childID, watch)) return
      settle(childID, { ...replay })
    }, settleRetryMs)
    ;(timer as any)?.unref?.()
    busyRetryTimers.set(childID, timer)
  }

  /** 状态监测开关（root 级）：缺省与非法值一律按启用处理。 */
  const watchEnabledFor = async (rootID: string | undefined, fallbackID: string) => {
    const id = rootID ?? fallbackID
    if (!id) return true
    try {
      return statusWatchEnabled(await deps.readEntries(id))
    } catch (cause) {
      write({
        event: "status-watch-read-failed",
        decision: "allow",
        sessionID: id,
        note: "开关读取失败，按启用处理",
        cause: errorText(cause),
      })
      return true
    }
  }

  /** parent 的最近活动时间：消息时间与最近一次执行开始时间取大者。 */
  const parentActivity = async (parentID: string) => {
    try {
      const messages = await deps.readMessages(parentID)
      let latest = 0
      for (const message of messages) {
        const at = messageTime(message)
        if (at > latest) latest = at
      }
      const info = sessionInfo(await deps.readSession(parentID))
      const busy = isRecord(info) && isRecord(info.time) && typeof info.time.busy === "number" ? info.time.busy : 0
      return Math.max(latest, busy)
    } catch {
      return 0
    }
  }

  const stopReconcileTimer = () => {
    if (!reconcileTimer) return
    clearInterval(reconcileTimer)
    reconcileTimer = undefined
  }

  /** 提醒预算只约束当前批 watch；parent 基线随最后一个对应 watch 回收。 */
  const cleanupReminderState = () => {
    if (watches.size === 0) {
      reminderTotal = 0
      parentReminderBaseline.clear()
      stopReconcileTimer()
      return
    }
    for (const parentID of [...parentReminderBaseline.keys()]) {
      if (![...watches.values()].some((watch) => watch.parentID === parentID)) parentReminderBaseline.delete(parentID)
    }
  }

  /** 删除指定轮次；返回 false 表示它已被新轮替换，不能误删新 watch。 */
  const deleteWatch = (childID: string, expected?: StatusWatch) => {
    const current = watches.get(childID)
    if (!current || (expected && current !== expected)) return false
    cancelBusyRetry(childID)
    watches.delete(childID)
    cleanupReminderState()
    // 看护项没了，落盘也要跟着去掉（完成或清理即移除）。
    persist()
    return true
  }

  /** 只有还有 watch 时才走表；watch 清空立即停表。 */
  const ensureReconcileTimer = () => {
    if (watches.size === 0) {
      stopReconcileTimer()
      return
    }
    if (reconcileTimer) return
    reconcileTimer = setInterval(() => {
      void reconcile().catch((cause) =>
        write({ event: "status-notify-failed", decision: "error", phase: "reconcile", cause: errorText(cause) }),
      )
    }, reconcileIntervalMs)
    ;(reconcileTimer as any)?.unref?.()
  }

  /** 只更新运行状态标记：后台任务集合变了但不再重复通知时用。 */
  const markRuntimeOnly = async (childID: string, watch: StatusWatch, jobs: BackgroundJob[]) => {
    if (!isCurrent(childID, watch)) return
    try {
      await deps.markRuntime(childID, jobs)
    } catch (cause) {
      write({
        event: "status-notify-failed",
        decision: "error",
        phase: "runtime-mark",
        childSessionID: childID,
        cause: errorText(cause),
      })
    }
  }

  /** runtime 清理永不影响淘汰或收尾；reason 标明是普通收尾还是 watch 被清。 */
  const clearRuntimeBestEffort = async (
    childID: string,
    reason: "completion" | "watch-ttl" | "watch-limit" | "watch-disabled",
  ) => {
    try {
      await deps.clearRuntime(childID)
    } catch (cause) {
      write({
        event: "status-notify-failed",
        decision: "error",
        phase: "runtime-clear",
        reason,
        childSessionID: childID,
        cause: errorText(cause),
      })
    }
  }

  /** 完成收尾：清运行标记、执行既有淘汰，再删除当前轮 watch。 */
  const finishWatch = async (childID: string, watch: StatusWatch) => {
    if (!isCurrent(childID, watch)) return
    await clearRuntimeBestEffort(childID, "completion")
    if (!isCurrent(childID, watch)) return
    // 收尾即淘汰：子代理一结束就按上限腾位，不必等下一次派发。
    if (deps.evictExcess) {
      try {
        await deps.evictExcess({ childID, parentID: watch.parentID, rootID: watch.rootID })
      } catch (cause) {
        write({
          event: "evict-error",
          decision: "error",
          trigger: "completion",
          root: watch.rootID,
          childSessionID: childID,
          cause: errorText(cause),
        })
      }
    }
    if (!isCurrent(childID, watch)) return
    deleteWatch(childID, watch)
  }

  /** 通知 parent：子代理回合已结束但后台任务还在跑。 */
  const notifyBackground = async (childID: string, watch: StatusWatch, jobs: BackgroundJob[]) => {
    if (!isCurrent(childID, watch)) return false
    const text = formatBackgroundNotice({ childID, description: watch.description, jobs })
    try {
      await deps.notifyParent({
        sessionID: watch.parentID,
        text,
        description: "子代理后台任务",
        metadata: { source: "superagent-agents", childID, state: RUNTIME_STATE_BACKGROUND },
      })
    } catch (cause) {
      write({
        event: "status-notify-failed",
        decision: "error",
        phase: "background",
        childSessionID: childID,
        cause: errorText(cause),
      })
      return false
    }
    if (!isCurrent(childID, watch)) return false
    await markRuntimeOnly(childID, watch, jobs)
    if (!isCurrent(childID, watch)) return false
    write({
      event: "status-background",
      decision: "allow",
      childSessionID: childID,
      parentID: watch.parentID,
      jobs: jobs.length,
    })
    return true
  }

  /** 通知 parent：子代理完成、失败或中断。 */
  const notifyCompletion = async (
    childID: string,
    watch: StatusWatch,
    state: CompletionState,
    text: string,
  ) => {
    if (!isCurrent(childID, watch)) return false
    const body = formatCompletionNotice({ childID, description: watch.description, state, text })
    try {
      await deps.notifyParent({
        sessionID: watch.parentID,
        text: body,
        description: "子代理完成通知",
        metadata: { source: "superagent-agents", childID, state },
      })
    } catch (cause) {
      write({
        event: "status-notify-failed",
        decision: "error",
        phase: "completion",
        childSessionID: childID,
        cause: errorText(cause),
      })
      return false
    }
    if (!isCurrent(childID, watch)) return false
    write({
      event: "status-completed",
      decision: "allow",
      childSessionID: childID,
      parentID: watch.parentID,
      state,
    })
    return true
  }

  /**
   * 提醒判重：pending 补发与兜底提醒共用同一份 `remindedStates`。
   *
   * 写入时机统一为「先占权再发送」：两条路径不会对同一 state 各发一次；
   * 发送失败要归还提醒权，下一拍还能重试。
   */
  const reminderClaimed = (watch: StatusWatch, state: CompletionState) => watch.remindedStates.includes(state)

  const claimReminder = (watch: StatusWatch, state: CompletionState): boolean => {
    if (reminderClaimed(watch, state)) return false
    watch.remindedStates.push(state)
    return true
  }

  const releaseReminder = (watch: StatusWatch, state: CompletionState) => {
    const index = watch.remindedStates.indexOf(state)
    if (index >= 0) watch.remindedStates.splice(index, 1)
  }

  /** 对账兜底的提醒：子代理停了但一直没收到完成确认。 */
  const notifyReminder = async (childID: string, watch: StatusWatch, state: CompletionState) => {
    if (!isCurrent(childID, watch)) return false
    const text = formatWatchReminder({ childID, state })
    try {
      await deps.notifyParent({
        sessionID: watch.parentID,
        text,
        description: "子代理状态监测",
        metadata: { source: "superagent-agents", childID, state: "watch-reminder" },
      })
    } catch (cause) {
      write({
        event: "status-notify-failed",
        decision: "error",
        phase: "reminder",
        childSessionID: childID,
        cause: errorText(cause),
      })
      return false
    }
    if (!isCurrent(childID, watch)) return false
    write({
      event: "status-reminder",
      decision: "allow",
      childSessionID: childID,
      parentID: watch.parentID,
      state,
    })
    return true
  }

  const defaultCompletionText = (state: CompletionState) =>
    state === "error"
      ? "子代理执行失败，未取到最终输出。"
      : state === "cancelled"
        ? "子代理被中断，未取到最终输出。"
        : "子代理已结束，未取到最终输出。"

  /** 收尾一次看护项：判断后台任务、决定通知、清理标记。 */
  const settleStatus = async (childID: string, options: SettleRequest = {}) => {
    const watch = options.watch ?? watches.get(childID)
    if (!watch || !isCurrent(childID, watch)) return
    if (options.delayMs) await delay(options.delayMs)
    if (!isCurrent(childID, watch)) return
    const info = sessionInfo(await deps.readSession(childID))
    if (!isCurrent(childID, watch) || !info) return
    // 还在跑就等下一个事件；前台派发时工具已经返回，回合一定结束了。
    // force 也不能越过「busy 且无终态证据」：没有终态证据就不能判完成，
    // 改走 busy 重试，等证据落库再收尾；有终态证据或本来就不忙才允许 force。
    if (isSessionBusy(info) && !(options.force && hasSessionTerminalEvidence(info))) {
      watch.expected = "running"
      // 结束事件可能早于 idle 落库：稍后重看一次，别把这次收尾丢掉。
      // 新的一次外部收尾算新一轮（重试预算重置）；重试自身不重置，否则永远试不满。
      if (!options.retry && !watch.busyRetryPending) watch.busyRetries = 0
      scheduleBusyRetry(childID, watch, options)
      return
    }
    watch.busyRetries = 0
    const messages = await deps.readMessages(childID)
    if (!isCurrent(childID, watch)) return
    const outcomeState = completionState(info.outcome)
    // 终态证据门槛：outcome 与 idle 都缺就不是终态。
    // 后台路径本来就有这道门槛，前台/steer 现在同口径：缺 busy/outcome 字段时
    // 不能把状态猜成 completed 直接收尾（含淘汰），改走 busy 重试等证据落库。
    // 显式终态（options.state，来自 execution 事件）也不越过这道门槛：
    // 没有会话侧证据就不算收尾依据。
    if (!hasSessionTerminalEvidence(info)) {
      watch.expected = "running"
      if (!options.retry && !watch.busyRetryPending) watch.busyRetries = 0
      scheduleBusyRetry(childID, watch, options)
      return
    }
    const jobs = collectBackgroundJobs(messages)
    if (jobs.length > 0) {
      const signature = jobSignature(jobs)
      if (hasNativeEnqueued(watch) && !watch.backgroundNotified) {
        // 原生 background-running 已入队：只跟踪任务与运行标记，不再发同代插件卡。
        watch.backgroundNotified = true
        watch.backgroundSignature = signature
        watch.noticeSeenAt = Date.now()
        await markRuntimeOnly(childID, watch, jobs)
        return
      }
      if (watch.backgroundNotified) {
        // 这一代已经提醒过：任务集合变了只更新运行标记（面板计数跟着变），不再重复通知。
        if (watch.backgroundSignature !== signature) {
          watch.backgroundSignature = signature
          await markRuntimeOnly(childID, watch, jobs)
        }
        return
      }
      if (watch.backgroundSignature !== signature) {
        const sent = await notifyBackground(childID, watch, jobs)
        if (sent && isCurrent(childID, watch)) {
          watch.backgroundNotified = true
          watch.backgroundSignature = signature
          watch.noticeSeenAt = Date.now()
        }
      }
      return
    }
    // background 首次登记只做探测：旧轮残留的 outcome/idle 不能直接当成新轮完成；
    // 本轮开始后落盘的 idle 说明派发返回前子代理已经结束，进入正常终态判重。
    if (watch.mode === "background" && options.state === undefined && !watch.backgroundNotified) {
      if (!hasSessionTerminalEvidence(info, watch.startedAt - NOTICE_TIME_SKEW_MS)) {
        watch.expected = "running"
        return
      }
    }
    const state = options.state ?? outcomeState ?? "completed"
    const noticeSince = watch.startedAt - NOTICE_TIME_SKEW_MS
    if (watch.mode === "background") {
      // 已进入终态收尾，等待期间不能又被旧 reminder 路径 arm。
      watch.expected = "stopped"
      // 等原生通知落地；observeNativeNotice 与 parent context 任一命中都不重复发。
      await delay(nativeNoticeWaitMs)
      if (!isCurrent(childID, watch)) return
      let parentMessages: any[] = []
      try {
        parentMessages = await deps.readMessages(watch.parentID)
      } catch {
        parentMessages = []
      }
      if (!isCurrent(childID, watch)) return
      const seen = hasNativeDelivered(watch, state) ||
        terminalNoticeSeen(parentMessages, childID, state, noticeSince)
      if (!seen) {
        // 原生通知可能仍在 pending，也可能异常未入队。这里只挂起，不立即补发；
        // 下一个既有 reconcile tick 再检查一次，仍无原生才发完整完成卡。
        watch.expected = "stopped"
        watch.pendingCompletion = {
          state,
          text: finalAssistantText(messages) || defaultCompletionText(state),
          pendingAt: Date.now(),
        }
        write({
          event: "status-completion-pending",
          decision: "allow",
          childSessionID: childID,
          parentID: watch.parentID,
          state,
        })
        return
      }
      watch.noticeSeenAt = Date.now()
    } else if (watch.backgroundNotified) {
      // 前台派发：工具结果已经回传；仅后台全部结束时需要 BACKGROUND_DONE_TEXT。
      let parentMessages: any[] = []
      try {
        parentMessages = await deps.readMessages(watch.parentID)
      } catch {
        parentMessages = []
      }
      if (!isCurrent(childID, watch)) return
      const seen = hasNativeDelivered(watch, state) ||
        terminalNoticeSeen(parentMessages, childID, state, noticeSince)
      if (!seen) {
        const sent = await notifyCompletion(childID, watch, state, BACKGROUND_DONE_TEXT)
        if (!sent) return
        watch.noticeSeenAt = Date.now()
      }
    }
    await finishWatch(childID, watch)
  }

  /** 排队一次收尾：同一 child 串行，永不阻塞事件消费。 */
  const settle = (childID: string, options: SettleRequest = {}) => {
    if (stopped) return
    const watch = watches.get(childID)
    if (!watch) return
    const request: SettleRequest = { ...options, watch }
    const previous = settleChains.get(childID) ?? Promise.resolve()
    const next = previous
      .then(() => settleStatus(childID, request))
      .then(() => {
        // 收尾会改写 expected/remindedStates 等字段，收完落盘一次。
        persist()
      })
      .catch((cause) =>
        write({
          event: "status-notify-failed",
          decision: "error",
          phase: "settle",
          childSessionID: childID,
          cause: errorText(cause),
        }),
      )
    settleChains.set(childID, next)
    void next.finally(() => {
      if (settleChains.get(childID) === next) settleChains.delete(childID)
    })
  }

  /** 周期对账：兜底检查「子代理停了但没人收到完成确认」。 */
  const reconcile = async () => {
    if (stopped || watches.size === 0) {
      cleanupReminderState()
      return
    }
    const now = Date.now()
    for (const [childID, watch] of [...watches.entries()]) {
      if (!isCurrent(childID, watch)) continue
      if (now - watch.startedAt > WATCH_TTL_MS) {
        if (deleteWatch(childID, watch)) await clearRuntimeBestEffort(childID, "watch-ttl")
        continue
      }
      if (!(await watchEnabledFor(watch.rootID, watch.parentID))) {
        // 开关关掉：删 watch 前先清运行标记，别把后台任务的标记留在子会话上。
        if (isCurrent(childID, watch)) {
          await clearRuntimeBestEffort(childID, "watch-disabled")
          deleteWatch(childID, watch)
        }
        continue
      }
      if (!isCurrent(childID, watch)) continue
      if (watch.pendingCompletion) {
        const pending = watch.pendingCompletion
        let parentMessages: any[]
        try {
          parentMessages = await deps.readMessages(watch.parentID)
        } catch {
          // 对账读失败不能把“不可见”当成“不存在”；保留 pending 等下一拍。
          continue
        }
        if (!isCurrent(childID, watch)) continue
        const noticed = hasNativeDelivered(watch, pending.state) ||
          terminalNoticeSeen(parentMessages, childID, pending.state, watch.startedAt - NOTICE_TIME_SKEW_MS)
        if (noticed) {
          watch.noticeSeenAt = now
          await finishWatch(childID, watch)
          continue
        }
        if (reminderClaimed(watch, pending.state)) continue
        // 原生通知仅入队未投递：父会话忙时不补发（宁可不发也不与排队卡重复），
        // 保留 pending 下拍再查；读取失败同样按忙处理。每 child 每 state 只记一次 blocked。
        let parentInfo: Record<string, any> | undefined
        try {
          parentInfo = sessionInfo(await deps.readSession(watch.parentID))
        } catch {
          parentInfo = undefined
        }
        if (!isCurrent(childID, watch)) continue
        if (!parentInfo || isSessionBusy(parentInfo)) {
          if (!(watch.completionBlockedLogged ?? []).includes(pending.state)) {
            watch.completionBlockedLogged = [...(watch.completionBlockedLogged ?? []), pending.state]
            write({
              event: "status-completion-blocked",
              decision: "allow",
              childSessionID: childID,
              parentID: watch.parentID,
              state: pending.state,
            })
          }
          continue
        }
        // 提醒预算用尽只跳过这条提醒本身，不能中止整轮对账：
        // 其他 watch 的收尾、后台任务识别与淘汰仍要推进。
        if (reminderTotal >= MAX_REMINDERS) continue
        // 先占提醒权再发：与兜底提醒路径共用同一份判重，同一 state 不会被两条路径各发一次。
        if (!claimReminder(watch, pending.state)) continue
        // 首个兜底 tick 直接发完整完成卡；发送失败归还提醒权，下一拍重试。
        const sent = await notifyCompletion(childID, watch, pending.state, pending.text)
        if (!sent || !isCurrent(childID, watch)) {
          releaseReminder(watch, pending.state)
          continue
        }
        watch.noticeSeenAt = now
        reminderTotal += 1
        write({
          event: "status-completion-fallback",
          decision: "allow",
          childSessionID: childID,
          parentID: watch.parentID,
          state: pending.state,
          pendingAt: pending.pendingAt,
        })
        await finishWatch(childID, watch)
        continue
      }
      // 兜底两类看护项：后台派发（回合结束还要等通知），以及收尾事件撞上
      // 忙碌读、快速重试也没赶上的前台/steer（expected 仍是 running）。
      if (watch.expected !== "running") continue
      let info: Record<string, any> | undefined
      try {
        info = sessionInfo(await deps.readSession(childID))
      } catch {
        continue
      }
      if (!isCurrent(childID, watch) || !info) continue
      if (isSessionBusy(info)) continue
      // 回合停了但后台任务还在跑：这不是“没人收到完成确认”，先补后台通知，
      // 不能发“已停止，请验收”的提醒去误导主会话。
      let childMessages: any[] = []
      try {
        childMessages = await deps.readMessages(childID)
      } catch {
        childMessages = []
      }
      if (!isCurrent(childID, watch)) continue
      if (collectBackgroundJobs(childMessages).length > 0) {
        settle(childID, { force: true })
        continue
      }
      // busy 消失但 idle/outcome 都未落库不是终态；留给后续事件与下一拍对账。
      if (!hasSessionTerminalEvidence(info)) continue
      const state = completionState(info.outcome) ?? "completed"
      // 前台/steer 的看护项只是错过了收尾：强制收尾一次，走正常判重与通知链路。
      if (watch.mode !== "background") {
        settle(childID, { force: true, state })
        continue
      }
      if (reminderClaimed(watch, state)) continue
      // 提醒预算用尽只跳过这条提醒本身，不能中止整轮对账：
      // 其他 watch 的收尾、后台任务识别与淘汰仍要推进。
      if (reminderTotal >= MAX_REMINDERS) continue
      let parentMessages: any[] = []
      try {
        parentMessages = await deps.readMessages(watch.parentID)
      } catch {
        continue
      }
      if (!isCurrent(childID, watch)) continue
      const activity = await parentActivity(watch.parentID)
      if (!isCurrent(childID, watch)) continue
      // parent 自上次提醒之后动过：它已经在处理，不再打扰。
      const baseline = parentReminderBaseline.get(watch.parentID)
      if (baseline !== undefined && activity > baseline) continue
      const noticed = terminalNoticeSeen(parentMessages, childID, state, watch.startedAt - NOTICE_TIME_SKEW_MS)
      if (noticed && watch.noticeSeenAt === undefined) watch.noticeSeenAt = now
      // 第一次发现子代理停了：只 arm 不提醒，给 parent 一个反应窗口，下一拍再决定。
      if (watch.reminderArmedAt === undefined) {
        watch.reminderArmedAt = now
        write({
          event: "status-reminder-armed",
          decision: "allow",
          childSessionID: childID,
          parentID: watch.parentID,
          state,
        })
        continue
      }
      // arm 之后至少再过一个对账周期才提醒。
      if (now - watch.reminderArmedAt < reconcileIntervalMs) continue
      if (noticed && hasParentActivityAfter(parentMessages, watch.noticeSeenAt ?? watch.reminderArmedAt, childID)) continue
      // parent 正在跑就等它空闲。
      let parentInfo: Record<string, any> | undefined
      try {
        parentInfo = sessionInfo(await deps.readSession(watch.parentID))
      } catch {
        continue
      }
      if (!isCurrent(childID, watch)) continue
      if (parentInfo && isSessionBusy(parentInfo)) continue
      // 先占提醒权再发：与 pending 补发路径共用同一份判重，同一 state 只提醒一次。
      if (!claimReminder(watch, state)) continue
      const sent = await notifyReminder(childID, watch, state)
      if (!sent || !isCurrent(childID, watch)) {
        releaseReminder(watch, state)
        continue
      }
      watch.noticeSeenAt = watch.noticeSeenAt ?? now
      reminderTotal += 1
      const baselineAfter = await parentActivity(watch.parentID)
      if (isCurrent(childID, watch)) parentReminderBaseline.set(watch.parentID, baselineAfter)
    }
    if (watches.size === 0) cleanupReminderState()
    // 对账会改写提醒状态，收完落盘一次。
    persist()
  }

  /** 每次登记都是新轮（含 steer）：只继承描述字段，所有通知与重试状态重新计数。 */
  const register = async (input: StatusWatchInput) => {
    if (stopped) return
    if (!(await watchEnabledFor(input.rootID, input.parentID))) {
      write({
        event: "status-watch-disabled",
        decision: "allow",
        childSessionID: input.childID,
        parentID: input.parentID,
      })
      return
    }
    if (stopped) return
    const existing = watches.get(input.childID)
    cancelBusyRetry(input.childID)
    const watch: StatusWatch = {
      parentID: input.parentID,
      rootID: input.rootID ?? existing?.rootID,
      description: input.description || existing?.description || "",
      agent: input.agent || existing?.agent || "",
      mode: input.background ? "background" : "foreground",
      expected: input.background ? "running" : "stopped",
      backgroundNotified: false,
      nativeNotices: [],
      startedAt: Date.now(),
      remindedStates: [],
      busyRetries: 0,
      busyRetryPending: false,
    }
    watches.set(input.childID, watch)
    // 新轮不能沿用旧轮提醒基线，否则 parent 的正常活动会永久压制本轮提醒。
    parentReminderBaseline.delete(input.parentID)
    cleanupReminderState()
    // 看护项变化即落盘：插件 reload 后能恢复。
    persist()
    // 看护项上限：超出后淘汰最旧的一条，并清掉它遗留的运行标记。
    while (watches.size > WATCH_LIMIT) {
      let oldestKey: string | undefined
      let oldestAt = Number.POSITIVE_INFINITY
      for (const [key, item] of watches) {
        if (item.startedAt < oldestAt) {
          oldestAt = item.startedAt
          oldestKey = key
        }
      }
      if (oldestKey === undefined) break
      const oldest = watches.get(oldestKey)
      if (deleteWatch(oldestKey, oldest)) await clearRuntimeBestEffort(oldestKey, "watch-limit")
    }
    if (!isCurrent(input.childID, watch)) return
    ensureReconcileTimer()
    // 前台派发时工具已经返回，回合已结束；后台派发等子会话自己的结束事件。
    settle(input.childID, { force: !input.background })
  }

  /**
   * 恢复落盘的在看护项：插件 reload 后后台子代理的完成通知仍能发出去。
   *
   * 失效项丢弃并记日志：子会话读不到、或子会话已经结束（终态证据已落库）都不恢复，
   * 避免重复打扰 parent；恢复成功的看护项继续走周期对账。
   */
  const restore = async (): Promise<number> => {
    if (stopped) return 0
    if (!deps.restoreWatches) return 0
    let snapshots: WatchSnapshot[] = []
    try {
      snapshots = deps.restoreWatches()
    } catch (cause) {
      write({
        event: "watch-restore-failed",
        decision: "error",
        phase: "restore",
        cause: errorText(cause),
      })
      return 0
    }
    let restored = 0
    for (const item of snapshots) {
      if (stopped) break
      const childID = item.childID
      if (!childID || watches.has(childID)) continue
      let info: Record<string, any> | undefined
      try {
        info = sessionInfo(await deps.readSession(childID))
      } catch (cause) {
        write({
          event: "watch-restore-dropped",
          decision: "allow",
          childSessionID: childID,
          reason: "session-unavailable",
          cause: errorText(cause),
        })
        continue
      }
      if (!info) {
        write({
          event: "watch-restore-dropped",
          decision: "allow",
          childSessionID: childID,
          reason: "session-missing",
        })
        continue
      }
      if (hasSessionTerminalEvidence(info)) {
        write({
          event: "watch-restore-dropped",
          decision: "allow",
          childSessionID: childID,
          reason: "already-finished",
        })
        continue
      }
      const watch: StatusWatch = {
        parentID: item.parentID,
        rootID: item.rootID,
        description: item.description ?? "",
        agent: item.agent ?? "",
        mode: item.mode === "background" ? "background" : "foreground",
        expected: item.expected ?? "running",
        backgroundNotified: item.backgroundNotified === true,
        backgroundSignature: item.backgroundSignature,
        noticeSeenAt: item.noticeSeenAt,
        reminderArmedAt: item.reminderArmedAt,
        remindedStates: Array.isArray(item.remindedStates) ? [...item.remindedStates] : [],
        completionBlockedLogged: Array.isArray(item.completionBlockedLogged)
          ? [...item.completionBlockedLogged]
          : [],
        busyRetries: typeof item.busyRetries === "number" ? item.busyRetries : 0,
        startedAt: typeof item.startedAt === "number" ? item.startedAt : Date.now(),
        nativeNotices: [],
      }
      watches.set(childID, watch)
      restored += 1
      write({
        event: "watch-restored",
        decision: "allow",
        childSessionID: childID,
        parentID: watch.parentID,
        mode: watch.mode,
        expected: watch.expected,
      })
    }
    if (restored > 0) {
      ensureReconcileTimer()
      // 恢复的看护项继续对账：子代理随后结束时仍能通知 parent。
      for (const childID of [...watches.keys()]) {
        if (!snapshots.some((item) => item.childID === childID)) continue
        settle(childID, { force: true })
      }
    }
    // 落盘只留恢复成功的看护项：失效项不再占位。
    persist()
    return restored
  }

  const stop = () => {
    stopped = true
    stopReconcileTimer()
    for (const timer of busyRetryTimers.values()) clearTimeout(timer)
    busyRetryTimers.clear()
    busyRetryRequests.clear()
    // stop 是 dispose 路径：内存里的看护项清掉，但落盘文件保留，
    // 下一次 setup 才能据此恢复（完成或清理时才会从文件里移除）。
    watches.clear()
    settleChains.clear()
    parentReminderBaseline.clear()
    reminderTotal = 0
  }

  return {
    register,
    restore,
    settle,
    observeNativeNotice,
    observeNativeDelivery,
    observeNativeCancel,
    reconcile,
    stop,
    size: () => watches.size,
  }
}
