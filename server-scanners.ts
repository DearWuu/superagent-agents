/**
 * Server 的定时扫描器：超时状态探针、停滞升级、超长上下文自动压缩与收件箱读取。
 *
 * 扫描器只依赖注入的会话查询/compact 回调与状态层声明，入口文件只负责
 * 把它们接到真实 ctx 并启动定时器。
 */

import { readFileSync, readdirSync } from "node:fs"

import { isCriticSession } from "./critic"
import { contextWarnThreshold, modelContextWindow } from "./context-policy"
import { parseModelRef } from "./server-models"
import { findRoot, readRootCollabEnabled } from "./server-session"
import { formatStallNotice, messageTime } from "./subagent-status"
import {
  CONTEXT_WARN_TOKENS,
  INBOX_RATE_LIMIT,
  INBOX_RATE_WINDOW_MS,
  INBOX_SCAN_INTERVAL_MS,
  INBOX_TEXT_LIMIT,
  PROBE_AFTER_MS,
  PROBE_INTERVAL_MS,
  PROBE_TEXT,
  asArray,
  claimContextCompaction,
  claimProbe,
  errorText,
  inboxDir,
  inboxFile,
  isObject,
  log,
  readInboxOffsets,
  writeInboxOffsets,
} from "./server-state"

export type ProbeCandidate = {
  id: string
  outcome?: string | null
  busy?: number
  idle?: number
  title?: string
  metadata?: Record<string, unknown>
  /** 当前模型，用于按模型上下文窗口算压缩阈值。 */
  model?: unknown
}

/** 会话列表项 → 探针候选（只取判定要用的字段）。 */
export function toProbeCandidate(item: any): ProbeCandidate {
  const time = isObject(item?.time) ? item.time : {}
  return {
    id: String(item?.id ?? ""),
    outcome: item?.outcome ?? null,
    busy: typeof time.busy === "number" ? time.busy : undefined,
    idle: typeof time.idle === "number" ? time.idle : undefined,
    title: typeof item?.title === "string" ? item.title : undefined,
    metadata: isObject(item?.metadata) ? item.metadata : undefined,
    model: item?.model,
  }
}

/**
 * 该子会话是否处于「活跃且开工已满阈值」：critic 会话、回合已结束的会话都排除。
 * 探针与停滞评估共用这一判定，避免两套口径。
 */
export function isProbeActive(candidate: ProbeCandidate, now: number): boolean {
  if (!candidate.id) return false
  if (isCriticSession(candidate)) return false
  const busy = candidate.busy
  if (busy === undefined) return false
  // 回合已结束（idle 不早于 busy）：不看。
  if (candidate.idle !== undefined && candidate.idle >= busy) return false
  return now - busy >= PROBE_AFTER_MS
}

/**
 * 该子会话是否该探：当前忙碌周期还开着（有 busy，且 idle 缺省或早于 busy），
 * 开工距今已满阈值；残留的 idle/outcome 不参与排除（完成看护负责已收尾的会话）。
 * 每个忙碌周期只探一次：`probed` 记录上次探针对应的 busy，同一个 busy 才跳过；
 * 旧式只记 sessionID 的集合按已探处理。
 */
export function shouldProbe(
  candidate: ProbeCandidate,
  now: number,
  probed: ReadonlyMap<string, number> | ReadonlySet<string>,
): boolean {
  if (!isProbeActive(candidate, now)) return false
  const busy = candidate.busy
  if (busy === undefined) return false
  if (probed instanceof Map) {
    if (probed.get(candidate.id) === busy) return false
  } else if ((probed as ReadonlySet<string>).has(candidate.id)) {
    return false
  }
  return true
}

/** root 配置判定结果的缓存时长：写入的 `superagent.*` 条目最多 60 秒后生效。 */
const CONFIGURED_TTL_MS = 60_000

type ConfiguredCache = Map<string, { managed: boolean; at: number }>

/** 缓存未过期就用上次结果；过期或缺失返回 undefined（调用方重读）。 */
function cachedConfigured(cache: ConfiguredCache, rootID: string, at: number): boolean | undefined {
  const cached = cache.get(rootID)
  if (!cached) return undefined
  return at - cached.at < CONFIGURED_TTL_MS ? cached.managed : undefined
}

/**
 * 停滞升级阈值：连续两次扫描都没有新进展，就不再发探针，
 * 改为上报 root 收口（交进度与未完成项，再决定续跑、拆分或升级模型）。
 */
export const STALL_PROBE_LIMIT = 2

/** 一个子会话的停滞状态：上次评估时的进展标记、连续无进展次数、是否已上报。 */
type StallState = {
  /** 上次评估时的进展标记；undefined 表示还没有基线。 */
  marker?: number
  /** 连续扫描没有进展的次数。 */
  count: number
  /** 本轮停滞是否已经上报过 root（出现新进展前不重复上报）。 */
  reported: boolean
}

/** 停滞判定的结果。 */
type StallVerdict = {
  /** 是否已经停滞到要放弃探针、改为上报 root。 */
  stalled: boolean
  /** 连续无进展次数。 */
  count: number
  /** 本轮停滞是否已经上报过。 */
  reported: boolean
  /** 上次的进展标记（最新消息时间）。 */
  lastProgressAt?: number
}

/**
 * 停滞判定：比较本次扫描读到的进展标记与上次记录的标记。
 * 每个扫描 tick 都会评估一次（与本忙碌周期是否探过无关）：
 * 标记前进或读不到 → 按「有进展」处理，计数清零；标记没前进 → 计数 +1，达到阈值即停滞。
 * 读不到或读失败按「有进展」处理（fail-open）：不误报停滞，也不阻断派工。
 */
async function judgeStall(
  deps: ProbeScannerDeps,
  stalls: Map<string, StallState>,
  sessionID: string,
): Promise<StallVerdict> {
  const state = stalls.get(sessionID) ?? { count: 0, reported: false }
  // 没有进展来源：保持原有探针语义，不做停滞判定。
  if (!deps.readProgress) {
    stalls.set(sessionID, state)
    return { stalled: false, count: 0, reported: false }
  }
  let marker: number | undefined
  try {
    marker = await deps.readProgress(sessionID)
  } catch (cause) {
    deps.log({ event: "stall-progress-failed", decision: "error", sessionID, cause: errorText(cause) })
    marker = undefined
  }
  // 读不到进展按「有进展」处理：清零并照常发探针。
  if (marker === undefined) {
    state.count = 0
    state.reported = false
    stalls.set(sessionID, state)
    return { stalled: false, count: 0, reported: false }
  }
  const previous = state.marker
  if (previous === undefined || marker > previous) {
    // 首次建立基线，或有新进展：停滞计数清零。
    state.marker = marker
    state.count = 0
    state.reported = false
    stalls.set(sessionID, state)
    return { stalled: false, count: 0, reported: false, lastProgressAt: marker }
  }
  // 进展标记没有前进：连续无进展的扫描次数 +1。
  state.count += 1
  stalls.set(sessionID, state)
  return {
    stalled: state.count >= STALL_PROBE_LIMIT,
    count: state.count,
    reported: state.reported,
    lastProgressAt: previous,
  }
}

/** 停滞上报：复用 root 通知通道；失败只记日志，不影响会话本身。 */
async function reportStall(
  deps: ProbeScannerDeps,
  input: { rootID: string; sessionID: string; stallCount: number; lastProgressAt?: number },
): Promise<void> {
  if (!deps.notifyStall) return
  const text = formatStallNotice({ childID: input.sessionID, stallCount: input.stallCount })
  try {
    await deps.notifyStall({
      sessionID: input.rootID,
      text,
      description: "子代理停滞",
      metadata: {
        source: "superagent-agents",
        childID: input.sessionID,
        stallCount: input.stallCount,
        lastProgressAt: input.lastProgressAt,
      },
    })
  } catch (cause) {
    deps.log({
      event: "stall-notify-failed",
      decision: "error",
      root: input.rootID,
      sessionID: input.sessionID,
      cause: errorText(cause),
    })
  }
}

export type ProbeScannerDeps = {
  /** 列出全部会话（root 与各层子会话都在内）。 */
  listSessions: () => Promise<ProbeCandidate[]>
  /** 沿 parentID 上溯到 family root。 */
  resolveRoot: (sessionID: string) => Promise<string | undefined>
  /** 该 root 是否带 superagent 配置（任意 `superagent.*` 指令条目）。 */
  rootIsConfigured: (rootID: string) => Promise<boolean>
  /** 该 root 的协作总开关；缺省视为启用。 */
  rootIsEnabled?: (rootID: string) => Promise<boolean>
  sendProbe: (sessionID: string, text: string) => Promise<void>
  /** 跨实例去重：返回 false 表示别的实例已经探过这个会话的这个忙碌周期。 */
  claim?: (sessionID: string, busy: number) => boolean
  /**
   * 读子会话的进展标记（最新一条消息的时间，毫秒）；读不到返回 undefined。
   * 不提供就不做停滞判定，探针语义与升级前一致。
   */
  readProgress?: (sessionID: string) => Promise<number | undefined>
  /** 停滞升级后通知 root：复用既有 root 提醒/通知通道，不新造第二套。 */
  notifyStall?: (input: {
    sessionID: string
    text: string
    description: string
    metadata: Record<string, unknown>
  }) => Promise<void>
  /** 插件卸载后，尚未完成的扫描不得再发探针。 */
  signal?: AbortSignal
  log: (record: Record<string, unknown>) => void
  now?: () => number
}

/**
 * 超时探针扫描器。状态（已探过的 sessionID）在实例内，重启清零。
 * 失败一律只记日志：探不到或发不出都不影响会话本身。
 */
export function createProbeScanner(deps: ProbeScannerDeps) {
  /** sessionID → 已探过的忙碌周期（busy）；同一周期不重复探，新周期可再探。 */
  const probed = new Map<string, number>()
  /** sessionID → 停滞状态：上次探针的进展标记、连续无进展次数、是否已上报。 */
  const stalls = new Map<string, StallState>()
  const now = deps.now ?? Date.now
  /** root → 是否带 superagent 配置及其读取时刻；超过 TTL 重读。 */
  const configured: ConfiguredCache = new Map()
  return {
    probed,
    async scan(): Promise<number> {
      if (deps.signal?.aborted) return 0
      let candidates: ProbeCandidate[]
      try {
        candidates = await deps.listSessions()
      } catch (cause) {
        deps.log({ event: "probe-scan-failed", decision: "error", cause: errorText(cause) })
        return 0
      }
      if (deps.signal?.aborted) return 0
      /** root → 本轮是否启用；逐 root 判断，停用一个 root 不影响其他 root。 */
      const enabled = new Map<string, boolean>()
      let sent = 0
      for (const candidate of candidates) {
        if (deps.signal?.aborted) break
        const at = now()
        // 活跃判定：critic、回合已结束的会话不看；开工未满阈值的不看。
        // 停滞评估与探针都从这里进入，保证每个 tick 都评估停滞。
        if (!isProbeActive(candidate, at)) continue
        let rootID: string | undefined
        try {
          rootID = await deps.resolveRoot(candidate.id)
        } catch (cause) {
          deps.log({ event: "probe-root-failed", decision: "error", sessionID: candidate.id, cause: errorText(cause) })
          continue
        }
        // root 自己不是子代理。
        if (!rootID || rootID === candidate.id) continue
        let collab = enabled.get(rootID)
        if (collab === undefined) {
          try {
            collab = deps.rootIsEnabled ? await deps.rootIsEnabled(rootID) : true
          } catch (cause) {
            deps.log({ event: "probe-collab-failed", decision: "allow", root: rootID, cause: errorText(cause) })
            collab = true
          }
          enabled.set(rootID, collab)
        }
        if (!collab) continue
        let managed = cachedConfigured(configured, rootID, at)
        if (managed === undefined) {
          try {
            managed = await deps.rootIsConfigured(rootID)
          } catch (cause) {
            deps.log({ event: "probe-config-failed", decision: "error", root: rootID, cause: errorText(cause) })
            continue
          }
          configured.set(rootID, { managed, at: now() })
        }
        if (!managed) continue
        if (deps.signal?.aborted) break
        // 停滞评估：每个扫描 tick 都做一次，与本忙碌周期是否探过无关。
        // 连续两次扫描没有新进展就不再发探针，改报 root 收口。
        const stall = await judgeStall(deps, stalls, candidate.id)
        if (stall.stalled) {
          if (!stall.reported) {
            // 本轮停滞只上报一次；出现新进展前不重复打扰 root。
            const state = stalls.get(candidate.id)
            if (state) state.reported = true
            deps.log({
              event: "stall-detected",
              decision: "allow",
              root: rootID,
              sessionID: candidate.id,
              stallCount: stall.count,
              lastProgressAt: stall.lastProgressAt,
            })
            await reportStall(deps, {
              rootID,
              sessionID: candidate.id,
              stallCount: stall.count,
              lastProgressAt: stall.lastProgressAt,
            })
          }
          continue
        }
        // 探针：本忙碌周期只探一次（跨实例 claim 去重）。
        if (!shouldProbe(candidate, at, probed)) continue
        const busy = candidate.busy
        if (busy === undefined) continue
        // 跨实例声明：按 sessionID + 忙碌周期去重。
        if (deps.claim && !deps.claim(candidate.id, busy)) continue
        // 先登记再发：发送失败也不在同一忙碌周期里重复轰炸。
        probed.set(candidate.id, busy)
        try {
          await deps.sendProbe(candidate.id, PROBE_TEXT)
          sent++
          deps.log({ event: "probe-sent", decision: "allow", root: rootID, sessionID: candidate.id })
        } catch (cause) {
          deps.log({
            event: "probe-failed",
            decision: "error",
            root: rootID,
            sessionID: candidate.id,
            cause: errorText(cause),
          })
        }
      }
      return sent
    },
  }
}

/**
 * 从插件 ctx 建出探针扫描器（真实接线）。抽出来是为了让集成测试能用假的 ctx 驱动。
 */
export function createCtxProbeScanner(
  ctx: any,
  options: {
    now?: () => number
    claim?: (sessionID: string, busy: number) => boolean
    log?: (record: Record<string, unknown>) => void
    limit?: number
    signal?: AbortSignal
    /** 停滞升级后通知 root；缺省就不通知（只记日志）。 */
    notifyStall?: ProbeScannerDeps["notifyStall"]
  } = {},
) {
  const write = options.log ?? log
  return createProbeScanner({
    listSessions: async () => {
      const items = asArray(await ctx.session.list({ limit: options.limit ?? 200, order: "desc" }))
      return items
        .filter((item) => isObject(item) && item.time?.archived === undefined)
        .map((item) => toProbeCandidate(item))
    },
    resolveRoot: async (sessionID) => {
      try {
        return await findRoot(ctx, sessionID)
      } catch {
        return undefined
      }
    },
    rootIsConfigured: async (rootID) => {
      const entries = asArray(await ctx.session.instructions.entry.list({ sessionID: rootID }))
      return entries.some((entry) => typeof entry?.key === "string" && entry.key.startsWith("superagent."))
    },
    sendProbe: async (sessionID, text) => {
      await ctx.session.prompt({ sessionID, text, delivery: "steer" })
    },
    // 进展标记：该子会话最新一条消息的时间（不要求模型自己写进度文件）。
    readProgress: async (sessionID) => {
      const messages = await readSessionMessages(ctx, sessionID)
      let latest = 0
      for (const message of messages) {
        const at = messageTime(message)
        if (at > latest) latest = at
      }
      return latest > 0 ? latest : undefined
    },
    claim: options.claim ?? claimProbe,
    rootIsEnabled: (rootID) => readRootCollabEnabled(ctx, rootID),
    notifyStall: options.notifyStall,
    log: write,
    now: options.now,
    signal: options.signal,
  })
}

/** 最近一次 assistant 调用的输入侧 token 数；无数据返回 undefined。 */
export function contextTokens(messages: ReadonlyArray<any> | undefined): number | undefined {
  if (!messages || messages.length === 0) return undefined
  // 与 TUI 面板同口径：跳过已经完成的 compact 之前的旧记录，取新一步的输入。
  const boundary = messages.findLastIndex((message) => message?.type === "compaction" && message?.status === "completed")
  for (let index = messages.length - 1; index > boundary; index -= 1) {
    const message = messages[index]
    if (message?.type !== "assistant" || !isObject(message.tokens)) continue
    const tokens = message.tokens
    const cache = isObject(tokens.cache) ? tokens.cache : {}
    const input = numberOrZero(tokens.input) + numberOrZero(cache.read) + numberOrZero(cache.write)
    return input > 0 ? input : undefined
  }
  return undefined
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0
}

/** 是否已超过上下文告警阈值（严格大于；默认 300k）。 */
export function isContextOverLimit(
  tokens: number | undefined,
  limit = CONTEXT_WARN_TOKENS,
): tokens is number {
  return typeof tokens === "number" && Number.isFinite(tokens) && tokens > limit
}



/**
 * 该子会话是否进入上下文检查：critic 会话、已结束且不在运行中的都跳过；
 * root 自身与所属 root 的开关在扫描器里跳过。
 */
export function shouldCheckContext(candidate: ProbeCandidate): boolean {
  if (!candidate.id) return false
  if (isCriticSession(candidate)) return false
  if (candidate.outcome != null) {
    const running = candidate.busy !== undefined && (candidate.idle === undefined || candidate.busy > candidate.idle)
    if (!running) return false
  }
  return true
}

export type CtxCompactionScannerDeps = {
  /** 列出全部会话（root 与各层子会话都在内）。 */
  listSessions: () => Promise<ProbeCandidate[]>
  /** 沿 parentID 上溯到 family root。 */
  resolveRoot: (sessionID: string) => Promise<string | undefined>
  /** 该 root 是否带 superagent 配置（任意 `superagent.*` 指令条目）。 */
  rootIsConfigured: (rootID: string) => Promise<boolean>
  /** 读该会话最近一次 assistant 调用的输入 token 数。 */
  readTokens: (sessionID: string) => Promise<number | undefined>
  /** 按会话模型算压缩阈值；缺省 300K。读失败按默认值处理。 */
  readThreshold?: (candidate: ProbeCandidate) => Promise<number | undefined>
  /** 该 root 的协作总开关；缺省视为启用。 */
  rootIsEnabled?: (rootID: string) => Promise<boolean>
  /** 对该子会话执行原生 compact（与手动点「压缩上下文」同一操作）。 */
  compactSession: (childSessionID: string) => Promise<void>
  /** 跨实例去重：返回 false 表示已经压缩过（且长度未下降 ≥30%）。 */
  claim?: (sessionID: string, tokens: number, compact: boolean) => boolean
  /** 插件卸载后，尚未完成的扫描不得再读声明或压缩。 */
  signal?: AbortSignal
  log: (record: Record<string, unknown>) => void
  now?: () => number
}

/**
 * 超长上下文自动压缩扫描器。每个子会话只压缩一次；长度下降 ≥30% 后清声明、允许再次压缩。
 * 失败一律只记日志：读不到长度或压缩失败都不影响会话本身。
 */
export function createCtxCompactionScanner(deps: CtxCompactionScannerDeps) {
  const now = deps.now ?? Date.now
  /** root → 是否带 superagent 配置及其读取时刻；超过 TTL 重读。 */
  const configured: ConfiguredCache = new Map()
  return {
    async scan(): Promise<number> {
      if (deps.signal?.aborted) return 0
      let candidates: ProbeCandidate[]
      try {
        candidates = await deps.listSessions()
      } catch (cause) {
        deps.log({ event: "ctx-scan-failed", decision: "error", cause: errorText(cause) })
        return 0
      }
      if (deps.signal?.aborted) return 0
      /** root → 本轮是否启用；逐 root 判断，停用一个 root 不影响其他 root。 */
      const enabled = new Map<string, boolean>()
      let compacted = 0
      for (const candidate of candidates) {
        if (deps.signal?.aborted) break
        const at = now()
        if (!shouldCheckContext(candidate)) continue
        let rootID: string | undefined
        try {
          rootID = await deps.resolveRoot(candidate.id)
        } catch (cause) {
          deps.log({ event: "ctx-root-failed", decision: "error", childSessionID: candidate.id, cause: errorText(cause) })
          continue
        }
        // root 自己不是子代理。
        if (!rootID || rootID === candidate.id) continue
        let collab = enabled.get(rootID)
        if (collab === undefined) {
          try {
            collab = deps.rootIsEnabled ? await deps.rootIsEnabled(rootID) : true
          } catch (cause) {
            deps.log({ event: "ctx-collab-failed", decision: "allow", root: rootID, cause: errorText(cause) })
            collab = true
          }
          enabled.set(rootID, collab)
        }
        if (!collab) continue
        let managed = cachedConfigured(configured, rootID, at)
        if (managed === undefined) {
          try {
            managed = await deps.rootIsConfigured(rootID)
          } catch (cause) {
            deps.log({ event: "ctx-config-failed", decision: "error", root: rootID, cause: errorText(cause) })
            continue
          }
          configured.set(rootID, { managed, at: now() })
        }
        if (!managed) continue

        let tokens: number | undefined
        try {
          tokens = await deps.readTokens(candidate.id)
        } catch (cause) {
          deps.log({ event: "ctx-read-failed", decision: "error", childSessionID: candidate.id, root: rootID, cause: errorText(cause) })
          continue
        }
        if (tokens === undefined) continue
        if (deps.signal?.aborted) break

        // 按当前模型上下文窗口收紧阈值；读不到就沿用 300K。
        let threshold = CONTEXT_WARN_TOKENS
        if (deps.readThreshold) {
          try {
            const found = await deps.readThreshold(candidate)
            if (typeof found === "number" && Number.isFinite(found) && found > 0) threshold = Math.floor(found)
          } catch (cause) {
            deps.log({
              event: "ctx-limit-failed",
              decision: "error",
              childSessionID: candidate.id,
              root: rootID,
              note: "模型上下文窗口读取失败，按默认 300K",
              cause: errorText(cause),
            })
          }
        }

        if (deps.signal?.aborted) break
        const overLimit = isContextOverLimit(tokens, threshold)
        // 判重只有一处：声明的写入、清理与「是否已压缩过」都在 claim 里。
        // 未超阈时也走 claim：它只观察长度下降（compact 生效后清声明）。
        const claim = deps.claim ?? claimContextCompaction
        if (!claim(candidate.id, tokens, overLimit)) continue
        if (!overLimit) continue
        try {
          await deps.compactSession(candidate.id)
          compacted++
          deps.log({
            event: "ctx-compact",
            decision: "allow",
            childSessionID: candidate.id,
            tokens,
            threshold,
            root: rootID,
          })
        } catch (cause) {
          // 先声明再压缩：压缩失败也不在下一轮重复轰炸同一个会话。
          deps.log({
            event: "ctx-compact-failed",
            decision: "error",
            childSessionID: candidate.id,
            tokens,
            threshold,
            root: rootID,
            cause: errorText(cause),
          })
        }
      }
      return compacted
    },
  }
}

/** 读会话消息列表：V2 插件 ctx 走 `session.context`，兼容顶层 `message.list`。 */
async function readSessionMessages(ctx: any, sessionID: string): Promise<any[]> {
  if (typeof ctx?.session?.context === "function") return asArray(await ctx.session.context({ sessionID }))
  if (typeof ctx?.message?.list === "function") return asArray(await ctx.message.list({ sessionID }))
  return []
}

/**
 * 模型上下文窗口查询：`ctx.model.list` 拿 `limit.context`，按 provider/model
 * 缓存成功结果；查询失败返回 undefined（沿用默认 300K）并留日志。
 */
export function createModelContextWindowLookup(ctx: any, write: (record: Record<string, unknown>) => void = log) {
  const cache = new Map<string, number>()
  return async (model: unknown): Promise<number | undefined> => {
    const ref = parseModelRef(model)
    if (!ref) return undefined
    const key = `${ref.providerID}/${ref.id}`
    const cached = cache.get(key)
    if (cached !== undefined) return cached
    try {
      if (typeof ctx?.model?.list !== "function") return undefined
      const output = await ctx.model.list()
      const items = asArray(isObject(output) && Array.isArray(output.data) ? output.data : output)
      const found = items.find(
        (item) => item?.providerID === ref.providerID && (item?.id === ref.id || item?.modelID === ref.id),
      )
      const window = modelContextWindow(found)
      if (window !== undefined) cache.set(key, window)
      return window
    } catch (cause) {
      write({
        event: "ctx-model-lookup-failed",
        decision: "error",
        model: key,
        note: "模型上下文窗口读取失败，按默认 300K",
        cause: errorText(cause),
      })
      return undefined
    }
  }
}

/**
 * 从插件 ctx 建出超长上下文自动压缩扫描器（真实接线）。抽出来让集成测试能用假的 ctx 驱动。
 */
export function createCtxContextCompactionScanner(
  ctx: any,
  options: {
    now?: () => number
    claim?: (sessionID: string, tokens: number, compact: boolean) => boolean
    log?: (record: Record<string, unknown>) => void
    limit?: number
    signal?: AbortSignal
  } = {},
) {
  const write = options.log ?? log
  const windowOf = createModelContextWindowLookup(ctx, write)
  return createCtxCompactionScanner({
    listSessions: async () => {
      const items = asArray(await ctx.session.list({ limit: options.limit ?? 200, order: "desc" }))
      return items
        .filter((item) => isObject(item) && item.time?.archived === undefined)
        .map((item) => toProbeCandidate(item))
    },
    resolveRoot: async (sessionID) => {
      try {
        return await findRoot(ctx, sessionID)
      } catch {
        return undefined
      }
    },
    rootIsConfigured: async (rootID) => {
      const entries = asArray(await ctx.session.instructions.entry.list({ sessionID: rootID }))
      return entries.some((entry) => typeof entry?.key === "string" && entry.key.startsWith("superagent."))
    },
    readTokens: async (sessionID) => contextTokens(await readSessionMessages(ctx, sessionID)),
    readThreshold: async (candidate) => {
      let model = candidate.model
      if (model === undefined) {
        try {
          const info = await ctx.session.get({ sessionID: candidate.id })
          model = isObject(info) ? info.model : undefined
        } catch (cause) {
          write({
            event: "ctx-model-read-failed",
            decision: "error",
            childSessionID: candidate.id,
            note: "会话模型读取失败，按默认 300K",
            cause: errorText(cause),
          })
          return CONTEXT_WARN_TOKENS
        }
      }
      const window = await windowOf(model)
      if (window === undefined) return CONTEXT_WARN_TOKENS
      return contextWarnThreshold({ limit: { context: window } })
    },
    compactSession: async (childSessionID) => {
      await ctx.session.compact({ sessionID: childSessionID })
    },
    claim: options.claim ?? claimContextCompaction,
    rootIsEnabled: (rootID) => readRootCollabEnabled(ctx, rootID),
    log: write,
    now: options.now,
    signal: options.signal,
  })
}

/**
 * 定时扫描。`setIntervalFn` / `clearIntervalFn` 可注入，测试用来验证定时器被清理。
 */
export function startProbeTimer(
  scan: () => Promise<unknown>,
  options: {
    intervalMs?: number
    setIntervalFn?: (handler: () => void, ms: number) => any
    clearIntervalFn?: (handle: any) => void
  } = {},
) {
  const intervalMs = options.intervalMs ?? PROBE_INTERVAL_MS
  const set = options.setIntervalFn ?? setInterval
  const clear = options.clearIntervalFn ?? clearInterval
  const handle = set(() => {
    void scan()
  }, intervalMs)
  try {
    handle?.unref?.()
  } catch {}
  return {
    intervalMs,
    stop() {
      clear(handle)
    },
  }
}

/**
 * 收件箱定时器：自续期的 setTimeout，不与探针周期共用 setInterval。
 *
 * 用 setTimeout 而不是 setInterval：收件箱要秒级响应，探针周期是 5 分钟；
 * 两者分开后 dispose 各自清理，互不影响。
 */
export function startInboxTimer(
  scan: () => Promise<unknown>,
  options: {
    intervalMs?: number
    setTimeoutFn?: (handler: () => void, ms: number) => any
    clearTimeoutFn?: (handle: any) => void
  } = {},
) {
  const intervalMs = options.intervalMs ?? INBOX_SCAN_INTERVAL_MS
  const set = options.setTimeoutFn ?? setTimeout
  const clear = options.clearTimeoutFn ?? clearTimeout
  let handle: any
  let stopped = false
  const tick = async () => {
    if (stopped) return
    try {
      await scan()
    } catch {
      // 扫描失败只记日志，定时器继续。
    }
    if (stopped) return
    handle = set(tick, intervalMs)
    try {
      handle?.unref?.()
    } catch {}
  }
  handle = set(tick, intervalMs)
  try {
    handle?.unref?.()
  } catch {}
  return {
    intervalMs,
    stop() {
      stopped = true
      clear(handle)
    },
  }
}

/* ------------------------------------------------------------------ 收件箱 */

/** 收件箱消息种类：progress 只落日志，question/blocked 才转给 root。 */
export type InboxKind = "progress" | "question" | "blocked"

/** 收件箱里的一条消息。 */
export type InboxEntry = {
  /** 写入时刻（ISO 字符串，缺省不校验）。 */
  at?: string
  kind: InboxKind
  text: string
}

/** 解析一行 JSONL；坏行或未知 kind 返回 undefined（调用方只记日志）。 */
export function parseInboxEntry(line: string): InboxEntry | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return undefined
  }
  if (!isObject(parsed)) return undefined
  const kind = parsed.kind
  if (kind !== "progress" && kind !== "question" && kind !== "blocked") return undefined
  const text = typeof parsed.text === "string" ? parsed.text : ""
  const at = typeof parsed.at === "string" ? parsed.at : undefined
  return { at, kind, text }
}

/** 求助提示正文：带子会话 ID 与摘要。 */
export function formatInboxNotice(input: { childID: string; kind: InboxKind; text: string }): string {
  const label = input.kind === "question" ? "请求裁决" : "报告阻塞"
  return `[superagent] 子代理 ${input.childID} ${label}：${input.text}`
}

/** 收件箱扫描器需要的依赖：读文件与转发提示。 */
export type InboxScannerDeps = {
  /** 转发一条求助/阻塞提示；失败只记日志，不影响扫描。 */
  deliver: (input: { childID: string; kind: InboxKind; text: string }) => Promise<void> | void
  /** 判定日志。 */
  log?: (record: Record<string, unknown>) => void
  /** 收件箱目录；缺省取状态目录下的 inbox/。 */
  dir?: string
  /** 读已读偏移；缺省取状态目录下的 inbox-offsets.json。 */
  readOffsets?: () => Record<string, number>
  /** 写已读偏移。 */
  writeOffsets?: (offsets: Record<string, number>) => void
  /** 每窗口最多处理几条；缺省 5。 */
  rateLimit?: number
  /** 限频窗口（毫秒）；缺省 60 秒。 */
  rateWindowMs?: number
  /** 单条正文上限；缺省 500 字符。 */
  textLimit?: number
  now?: () => number
}

/**
 * 收件箱扫描器：子代理往 `inbox/<childSessionID>.jsonl` 追加一行 JSON，
 * 这里按文件记住已读 offset、只处理新行。
 *
 * - question/blocked → 走注入的转发回调（复用 root 通知通道）；
 * - progress → 只记 `inbox-progress` 日志，不打扰 root；
 * - 限频：每个子会话每个窗口最多处理 rateLimit 条，超出记 `inbox-rate-limited`；
 * - 单条正文截断到 textLimit 字符；
 * - 读取或解析失败只记日志；收件箱文件不会被删除，子会话失效后仍可读。
 */
export function createInboxScanner(deps: InboxScannerDeps) {
  const write = deps.log ?? log
  const dir = deps.dir ?? inboxDir()
  const readOffsets = deps.readOffsets ?? readInboxOffsets
  const writeOffsets = deps.writeOffsets ?? writeInboxOffsets
  const rateLimit = deps.rateLimit ?? INBOX_RATE_LIMIT
  const rateWindowMs = deps.rateWindowMs ?? INBOX_RATE_WINDOW_MS
  const textLimit = deps.textLimit ?? INBOX_TEXT_LIMIT
  const now = deps.now ?? Date.now
  /** 每个子会话最近几条消息的时间戳：限频用。 */
  const hits = new Map<string, number[]>()
  /** 已读偏移：childID → 已消费的字节数。 */
  let offsets = readOffsets()

  /** 限频判定：窗口内条数用尽就丢弃这一条。 */
  const allowed = (childID: string, at: number): boolean => {
    const recent = (hits.get(childID) ?? []).filter((time) => at - time < rateWindowMs)
    if (recent.length >= rateLimit) {
      hits.set(childID, recent)
      return false
    }
    recent.push(at)
    hits.set(childID, recent)
    return true
  }

  const scan = async (): Promise<number> => {
    let names: string[]
    try {
      names = readdirSync(dir)
    } catch {
      // 目录还没有：没有消息可读，不是错误。
      return 0
    }
    // 每轮开始重读共享 offset：reload 后的新实例与并发实例都从最新位置续读，
    // 不再拿创建时的旧缓存当基准（同一行因此不会被两个实例各消费一次）。
    offsets = readOffsets()
    let processed = 0
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue
      const childID = name.slice(0, -".jsonl".length)
      if (!childID) continue
      const file = inboxFile(childID, dir)
      if (!file) continue
      let buffer: Buffer
      try {
        buffer = readFileSync(file)
      } catch (cause) {
        write({
          event: "inbox-read-failed",
          decision: "error",
          childSessionID: childID,
          cause: errorText(cause),
        })
        continue
      }
      const offset = offsets[childID] ?? 0
      // 文件被截短或换写：偏移失效，从头读起。
      const start = offset > buffer.length ? 0 : offset
      if (start !== offset) {
        write({
          event: "inbox-offset-reset",
          decision: "allow",
          childSessionID: childID,
          note: "收件箱文件变小，按从头读起",
        })
      }
      const text = buffer.subarray(start).toString("utf8")
      const lastBreak = text.lastIndexOf("\n")
      // 没有完整行：可能正写到一半，等下次再读。
      if (lastBreak < 0) continue
      const consumed = text.slice(0, lastBreak + 1)
      offsets[childID] = start + Buffer.byteLength(consumed, "utf8")
      // 先落盘再处理这段行：并发实例与 reload 后的新实例都不会重复消费它
      // （写盘在 await deliver 之前；投递失败按原语义不重试，行也不再重读）。
      writeOffsets(offsets)
      const lines = consumed
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
      for (const line of lines) {
        const entry = parseInboxEntry(line)
        if (!entry) {
          write({
            event: "inbox-parse-failed",
            decision: "allow",
            childSessionID: childID,
            note: "坏行已跳过，不重试",
          })
          continue
        }
        const at = now()
        if (!allowed(childID, at)) {
          write({
            event: "inbox-rate-limited",
            decision: "allow",
            childSessionID: childID,
            kind: entry.kind,
            limit: rateLimit,
            windowMs: rateWindowMs,
          })
          continue
        }
        const summary = entry.text.length > textLimit ? entry.text.slice(0, textLimit) : entry.text
        processed += 1
        if (entry.kind === "progress") {
          write({
            event: "inbox-progress",
            decision: "allow",
            childSessionID: childID,
            text: summary,
          })
          continue
        }
        try {
          await deps.deliver({ childID, kind: entry.kind, text: summary })
        } catch (cause) {
          write({
            event: "inbox-deliver-failed",
            decision: "error",
            childSessionID: childID,
            kind: entry.kind,
            cause: errorText(cause),
          })
        }
      }
    }
    return processed
  }

  return {
    scan,
    /** 当前已读偏移（测试与排查用）。 */
    offsets: () => ({ ...offsets }),
    /** 重新读一次偏移文件（多实例共享落盘偏移时用）。 */
    reload: () => {
      offsets = readOffsets()
    },
  }
}
