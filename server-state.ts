/**
 * Server 运行时状态：路径、日志、跨实例声明、重命令闸门与工具输出落盘。
 *
 * 这些函数只依赖文件系统和进程环境，不依赖插件 ctx；server 的钩子接线与
 * 扫描器都从这里取日志和声明入口，避免状态散落在入口文件里。
 */

import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"

import { DEFAULT_CONTEXT_WARN_TOKENS } from "./context-policy"

export const PLUGIN_ID = "superagent-agents-hardlimit"
export const TOOL_NAME = "subagent"
export const DEFAULT_MAX_SUBAGENTS = 5
export const MAX_SUBAGENTS_KEY = "superagent.max-subagents"
/** root 的默认模型策略：`fixed` / `inherit` / `auto`；条目缺失时按 `default-model` 是否存在推断。 */
export const DEFAULT_POLICY_KEY = "superagent.default-policy"
/** root 固定默认模型：`providerID/modelID[#variant]`。 */
export const DEFAULT_MODEL_KEY = "superagent.default-model"
/** root 链上记录「保护中的子会话」的指令条目，值是逗号分隔的 sessionID 列表。 */
export const KEPT_SUBAGENTS_KEY = "superagent.kept-subagents"
/** 限额切换的目标模型：root 会话用前者，子会话用后者，值都是 `providerID/modelID`。 */
export const FALLBACK_MODEL_KEY = "superagent.fallback-model"
export const SUBAGENT_FALLBACK_MODEL_KEY = "superagent.subagent-fallback-model"
/** 连续限额失败多少次后切换，缺省 3。 */
export const FALLBACK_THRESHOLD_KEY = "superagent.fallback-threshold"
/** `"true"` / `"false"`，缺省启用。 */
export const FALLBACK_ENABLED_KEY = "superagent.fallback-enabled"
export const DEFAULT_FALLBACK_THRESHOLD = 3
/** 子代理完成后的独立复核开关，缺省关闭。 */
export const CRITIC_ENABLED_KEY = "superagent.critic-enabled"

/** 监管等级：优先子会话条目，缺省 root，再缺省 L2。 */
export const OVERSIGHT_LEVEL_KEY = "superagent.oversight-level"
/** 超时探针的扫描间隔。 */
export const PROBE_INTERVAL_MS = 5 * 60 * 1000
/** 超时探针阈值：与 TUI `LONG_RUNNING_THRESHOLD_MS`（run-duration.ts）同语义。 */
export const PROBE_AFTER_MS = 30 * 60 * 1000
/** 超时探针正文：先要一行状态，再要求继续剩余工作，避免子代理停在简报上。 */
export const PROBE_TEXT =
  "[状态探针] 请先用一行回复当前状态：当前步骤 / 已完成部分 / 剩余与卡点；若任务未完成，回复这一行后立刻继续执行剩余工作，不要停在简报。若本轮还没有落盘改动，先把已确认发现与下一步写进进度文件，再继续执行。"
/** 切换模型后第一次重试的等待：模型已经换了，旧 provider 的退避/retry-after 不再适用。 */
export const FALLBACK_RETRY_DELAY_MS = 1000
/** 限额切换时是否同步降档 max-subagents。 */
export const QUOTA_TIER_DOWN = true
/** 降档下限：降到 2 就不再降。 */
export const QUOTA_LIMIT_FLOOR = 2
/** 僵尸子会话的判定阈值：开了工又没等到收尾，超过这么久就按僵死处理。 */
export const STALE_AFTER_MS = 6 * 60 * 60 * 1000
/** 上下文压缩阈值：最近一次 assistant 调用的输入侧 token 数超过它才自动压缩（与面板同口径）。 */
export const CONTEXT_WARN_TOKENS = DEFAULT_CONTEXT_WARN_TOKENS
/** 视为「compact 已生效」的下降比例：当前长度较上次自动压缩时下降 ≥30% 就清掉声明。 */
export const CONTEXT_DROP_RATIO = 0.3
/** 判定日志默认落盘位置。 */
export const DEFAULT_LOG_FILE = path.join(homedir(), ".local", "state", "opencode", "superagent", "hook.log")
/**
 * 判定日志实际落盘位置。默认在 opencode 的 state 目录下；
 * `SUPERAGENT_HOOK_LOG` 可改写到别处（测试用临时目录）。
 */
export function logFile(): string {
  const override = process.env.SUPERAGENT_HOOK_LOG
  return override ? path.resolve(override) : DEFAULT_LOG_FILE
}
/** superagent 的状态目录：`SUPERAGENT_STATE_DIR` 可改写（测试指向临时目录）。 */
export function stateRoot(): string {
  const override = process.env.SUPERAGENT_STATE_DIR
  return override
    ? path.resolve(override)
    : path.join(homedir(), ".local", "state", "opencode", "superagent")
}
/** 复核声明目录：同一完成事件只允许一个插件实例复核（进程内/进程间共用）。 */
function criticClaimDir(): string {
  return path.join(stateRoot(), "critic-claims")
}
/** 探针声明目录：同一子会话只允许一个插件实例发探针。 */
function probeClaimDir(): string {
  return path.join(stateRoot(), "probe-claims")
}
/** 上下文压缩声明目录：同一子会话只自动压缩一次，并记着上次压缩时的长度。 */
function ctxClaimDir(): string {
  return path.join(stateRoot(), "ctx-claims")
}

export type Child = {
  id: string
  title?: string
  outcome?: string | null
  created?: number
  busy?: number
  idle?: number
  /** 正在跑（有 busy，且没有更新的 idle）。 */
  running: boolean
  /** 跑到过终态（outcome 有值）。 */
  finished: boolean
  /** 僵尸：开了工没等到收尾，且已经僵死超过阈值。 */
  stale: boolean
  /** 当前模型，用于旗舰判定。 */
  model?: unknown
  /** 会话元数据，含 `superagent.flagship` 持久标记。 */
  metadata?: Record<string, unknown>
}

/** 拒绝信号：只有它会被转成 ToolError，其他异常一律 fail-open。 */
export class DenyError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "DenyError"
  }
}

let logDirReady = false

/**
 * JSONL 日志。background service 下 stdout 会被丢弃（console.log 不可靠），
 * 所以判定痕迹必须自己落盘。
 */
export function log(record: Record<string, unknown>) {
  const line = JSON.stringify({ at: new Date().toISOString(), plugin: PLUGIN_ID, ...record })
  const file = logFile()
  try {
    if (!logDirReady) {
      mkdirSync(path.dirname(file), { recursive: true })
      logDirReady = true
    }
    appendFileSync(file, line + "\n")
  } catch {
    // 日志失败不能影响拦截本身。
  }
}

/**
 * 协作模式总开关的作用域是 root 会话：值就是该 root 的
 * `superagent.collab-enabled` 指令条目（`"true"` / `"false"`）。
 * 条目缺省、值不合法或读取失败都按启用处理（fail-open）。
 */
export const COLLAB_ENABLED_KEY = "superagent.collab-enabled"

export type CollabSwitchState = { enabled: boolean; reason: "configured" | "default" | "corrupt" }

/** 从一个 root 的指令条目解析开关；只有明确的 false 才停用。 */
export function readCollabState(entries: unknown): CollabSwitchState {
  const entry = asArray(entries).find((item) => item?.key === COLLAB_ENABLED_KEY)
  if (!entry) return { enabled: true, reason: "default" }
  if (typeof entry.value === "boolean") return { enabled: entry.value, reason: "configured" }
  if (typeof entry.value !== "string") return { enabled: true, reason: "corrupt" }
  const value = entry.value.trim().toLowerCase()
  if (value === "false") return { enabled: false, reason: "configured" }
  if (value === "true") return { enabled: true, reason: "configured" }
  return { enabled: true, reason: "corrupt" }
}

export function collabEnabledFromEntries(entries: unknown): boolean {
  return readCollabState(entries).enabled
}


/** 一次性的跨实例声明：mkdir 原子，先创建成功者独占。 */
function claimOnce(dir: string, claimID: string | undefined): boolean {
  const safe = (claimID ?? "").replace(/[^A-Za-z0-9._-]/g, "")
  if (!safe) return true
  try {
    mkdirSync(dir, { recursive: true })
    mkdirSync(path.join(dir, safe))
    return true
  } catch {
    return false
  }
}

/** 复核声明：同一完成事件只允许一个插件实例复核（reload/多实例会重复订阅）。 */
export function claimCriticReview(claimID: string | undefined, dir: string = criticClaimDir()): boolean {
  return claimOnce(dir, claimID)
}

/**
 * 探针声明：按 sessionID 单键声明，忙碌周期写在声明内容里。
 *
 * - 条目不存在：创建条目并写入忙碌周期，返回 true（本次由本实例探）；
 * - 条目存在且忙碌周期相同：返回 false（同一周期已探过）；
 * - 忙碌周期不同：覆盖写入并返回 true（新周期可再探）；
 * - 旧声明（只有 sessionID、没有忙碌周期内容）：按已探处理，并补写当前周期。
 *
 * 声明目录因此只按会话增长，不再按忙碌周期增长。
 */
export function claimProbe(sessionID: string | undefined, busy?: number, dir?: string): boolean
export function claimProbe(sessionID: string | undefined, dir: string): boolean
export function claimProbe(
  sessionID: string | undefined,
  busy?: number | string,
  dir: string = probeClaimDir(),
): boolean {
  // 兼容旧调用形态：第二个参数是目录（字符串）时按「无忙碌周期」处理。
  let cycle: number | undefined
  let claimDir = dir
  if (typeof busy === "string") claimDir = busy
  else if (typeof busy === "number") cycle = busy

  const safe = (sessionID ?? "").replace(/[^A-Za-z0-9._-]/g, "")
  // 没有会话 ID 就无法去重：放行（与旧的一次性声明同口径）。
  if (!safe) return true
  const entry = path.join(claimDir, safe)
  const cycleFile = path.join(entry, "busy")
  let fresh = false
  try {
    mkdirSync(claimDir, { recursive: true })
    mkdirSync(entry)
    fresh = true
  } catch (cause) {
    // 目录建不出来：按旧语义放行，不阻断探针。
    if ((cause as any)?.code !== "EEXIST") return true
  }
  if (fresh) {
    if (!writeProbeCycle(cycleFile, cycle)) {
      // 周期写不进去：撤掉刚建的条目，下个周期还能再探。
      try {
        rmSync(entry, { recursive: true, force: true })
      } catch {}
    }
    return true
  }
  const stored = readProbeCycle(cycleFile)
  if (stored === undefined) {
    // 旧声明（没有忙碌周期内容）：本周期按已探处理，并补写当前周期。
    writeProbeCycle(cycleFile, cycle)
    return false
  }
  if (cycle === undefined) return false
  if (stored === cycle) return false
  // 新周期：覆盖写入，允许再探一次。
  writeProbeCycle(cycleFile, cycle)
  return true
}

/** 读声明里的忙碌周期；读不到（缺失或损坏）返回 undefined。 */
function readProbeCycle(file: string): number | undefined {
  try {
    const value = Number(readFileSync(file, "utf8").trim())
    return Number.isFinite(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** 写声明里的忙碌周期；没有周期（兼容旧调用）就不写内容。 */
function writeProbeCycle(file: string, cycle: number | undefined): boolean {
  if (cycle === undefined) return true
  try {
    writeFileSync(file, String(cycle))
    return true
  } catch {
    return false
  }
}

/** 上下文压缩声明文件的路径；sessionID 里不允许出现路径分隔符。 */
export function contextClaimFile(sessionID: string, dir: string = ctxClaimDir()): string | undefined {
  const safe = (sessionID ?? "").replace(/[^A-Za-z0-9._-]/g, "")
  return safe ? path.join(dir, safe) : undefined
}

/** 读上次自动压缩时的上下文长度；没有声明或文件读不懂都返回 undefined。 */
export function readContextClaim(sessionID: string, dir: string = ctxClaimDir()): number | undefined {
  const file = contextClaimFile(sessionID, dir)
  if (!file) return undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"))
    const tokens = isObject(parsed) ? parsed.tokens : undefined
    return typeof tokens === "number" && Number.isFinite(tokens) ? tokens : undefined
  } catch {
    return undefined
  }
}

/** 清掉上下文压缩声明（compact 生效、长度大幅下降后允许再次自动压缩）。 */
export function clearContextClaim(sessionID: string, dir: string = ctxClaimDir()) {
  const file = contextClaimFile(sessionID, dir)
  if (!file) return
  try {
    rmSync(file, { force: true })
  } catch {}
}

/**
 * 上下文压缩声明：`wx` 独占创建，先写成者独占；已有声明时只有
 * 「当前长度较上次压缩下降 ≥30%」才清掉重来，避免多实例重复压缩。
 *
 * 这是上下文压缩的唯一判重点：扫描器不再自己读声明、算下降或清声明。
 * `compact=false` 表示本轮不压缩，只观察长度下降（compact 生效后清声明），
 * 此时不会新建声明，避免没超阈的会话被提前占掉。
 */
export function claimContextCompaction(
  sessionID: string,
  tokens: number,
  compact = true,
  dir: string = ctxClaimDir(),
): boolean {
  const file = contextClaimFile(sessionID, dir)
  if (!file) return true
  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    return false
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const claimed = readContextClaim(sessionID, dir)
    if (claimed === undefined) {
      // 没有声明（首次压缩，或声明文件读不懂）：本轮要压缩才写声明。
      if (!compact) return false
      clearContextClaim(sessionID, dir)
      if (writeContextClaim(file, tokens)) return true
      continue
    }
    if (!contextDropped(claimed, tokens)) return false
    // compact 已生效：清掉声明，允许当前这轮重新压缩。
    clearContextClaim(sessionID, dir)
    if (!compact) return false
    if (writeContextClaim(file, tokens)) return true
  }
  return false
}

/** 独占写上下文压缩声明；已被别的实例写走时返回 false。 */
function writeContextClaim(file: string, tokens: number): boolean {
  try {
    writeFileSync(file, JSON.stringify({ tokens, at: new Date().toISOString() }), { flag: "wx" })
    return true
  } catch {
    return false
  }
}

/** 清掉过期的声明，避免声明目录无限增长。 */
export function pruneClaims(maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
  const cutoff = Date.now() - maxAgeMs
  for (const dir of [criticClaimDir(), probeClaimDir(), ctxClaimDir()]) {
    try {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name)
        try {
          if (statSync(full).mtimeMs < cutoff) rmSync(full, { recursive: true, force: true })
        } catch {}
      }
    } catch {}
  }
}

export function isObject(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function asArray(value: unknown): any[] {
  if (Array.isArray(value)) return value
  if (isObject(value) && Array.isArray(value.data)) return value.data
  return []
}

export function errorText(cause: unknown) {
  if (cause instanceof Error) return cause.message
  return String(cause)
}

/** V2 事件把载荷放在 `data` 下；兼容测试/旧形态里的顶层 sessionID。 */
export function eventSessionID(event: any): string | undefined {
  const data = isObject(event?.data) ? event.data : {}
  if (typeof data.sessionID === "string" && data.sessionID.length > 0) return data.sessionID
  if (typeof event?.sessionID === "string" && event.sessionID.length > 0) return event.sessionID
  return undefined
}

export function contextDropped(previous: number | undefined, current: number): boolean {
  return previous !== undefined && previous > 0 && previous - current >= previous * CONTEXT_DROP_RATIO
}

/* ---------------------------------------------------------------- 重命令互斥 */

/** 重命令类型：全量测试、DOM 测试、类型检查。 */
export type HeavyCommandKind = "test-all" | "dom-test" | "typecheck"

/** 同 root 重命令排队等待的上限：超过就放行并记账，不把宿主堵死。 */
export const HEAVY_WAIT_TIMEOUT_MS = 10 * 60 * 1000

/**
 * 识别重命令：纯函数，只看命令文本，不执行任何东西。
 *
 * 命中的是「跑全量」的命令：全量 `bun test`（不带文件参数）、`test:dom` 脚本、
 * 以及 `tsc` / `tsgo` / `typecheck`。定向跑单个文件不算重命令。
 */
export function heavyCommandKind(command: string): HeavyCommandKind | undefined {
  if (typeof command !== "string") return undefined
  for (const segment of command.split(/&&|\|\||[;\n|]/)) {
    const kind = heavySegmentKind(segment)
    if (kind) return kind
  }
  return undefined
}

/** 命令段 → 重命令类型。 */
function heavySegmentKind(segment: string): HeavyCommandKind | undefined {
  const tokens = segment.trim().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return undefined
  let index = 0
  if (baseName(tokens[index]) === "env") index += 1
  // 跳过 `FOO=bar` 形式的环境变量前缀。
  while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index])) index += 1
  if (index >= tokens.length) return undefined
  const program = baseName(tokens[index])
  const args = tokens.slice(index + 1)

  if (program === "bun") {
    if (args[0] === "test") {
      // `bun test <文件>` 是定向跑；不带文件参数才是全量。
      return args.slice(1).some((arg) => !arg.startsWith("-")) ? undefined : "test-all"
    }
    if (args[0] === "run") return scriptKind(args[1])
    return undefined
  }
  if (program === "npm" || program === "pnpm" || program === "yarn") {
    if (args[0] === "run") return scriptKind(args[1])
    if (args[0] === "test") return "test-all"
    return undefined
  }
  if (program === "bunx" || program === "npx" || program === "pnpx") {
    const tool = baseName(args[0] ?? "")
    if (tool === "tsc" || tool === "tsgo" || tool === "vue-tsc") return "typecheck"
    return undefined
  }
  if (program === "tsc" || program === "tsgo") return "typecheck"
  return undefined
}

/** 包管理器脚本名 → 重命令类型。 */
function scriptKind(script: string | undefined): HeavyCommandKind | undefined {
  if (!script) return undefined
  if (script === "test:dom") return "dom-test"
  if (script === "typecheck" || script === "tsc" || script === "tsgo") return "typecheck"
  if (script === "test" || script === "test:all") return "test-all"
  return undefined
}

/** 取命令名：去掉路径。 */
function baseName(token: string): string {
  const trimmed = token.trim()
  if (!trimmed) return ""
  const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"))
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed
}

/**
 * 重命令闸门：同一 root 的重命令排队执行，后一个等前一个结束。
 *
 * 只有 superagent 协作开启的 root 才排队：未托管会话直接放行，不改变其 shell 行为。
 * 等待带上限（默认 10 分钟）：超时后放行并记 `heavy-wait-timeout`，不死锁。
 * 闸门只做排队与放行，不在等待期间做慢 IO。
 */
export function createHeavyCommandGate(deps: {
  /** 沿 parentID 上溯到 family root。 */
  resolveRoot: (sessionID: string) => Promise<string | undefined>
  /** 该 root 是否启用 superagent 协作；未托管会话直接放行。缺省按启用处理。 */
  enabled?: (rootID: string) => Promise<boolean> | boolean
  log?: (record: Record<string, unknown>) => void
  timeoutMs?: number
}) {
  const write = deps.log ?? log
  const timeoutMs = deps.timeoutMs ?? HEAVY_WAIT_TIMEOUT_MS
  /** root → 该 root 排队中的重命令完成信号。 */
  const queues = new Map<string, Promise<void>>()
  /** callID → 放行后继者的回调。 */
  const releases = new Map<string, () => void>()

  return {
    /** 工具执行前：命中重命令时按 root 排队等待。 */
    async before(event: any): Promise<void> {
      const tool = typeof event?.tool === "string" ? event.tool : ""
      if (tool !== "shell" && tool !== "bash") return
      const input = isObject(event?.input) ? event.input : undefined
      const command = typeof input?.command === "string" ? input.command : ""
      const kind = heavyCommandKind(command)
      if (!kind) return
      const sessionID = typeof event.sessionID === "string" ? event.sessionID : undefined
      if (!sessionID) return
      let rootID: string | undefined
      try {
        rootID = await deps.resolveRoot(sessionID)
      } catch (cause) {
        write({
          event: "heavy-root-failed",
          decision: "allow",
          sessionID,
          kind,
          cause: errorText(cause),
        })
        return
      }
      if (!rootID) return
      // 协作开关：未托管的 root 不排队，直接放行（不改变其 shell 行为）。
      if (deps.enabled) {
        let managed = true
        try {
          managed = await deps.enabled(rootID)
        } catch (cause) {
          write({
            event: "heavy-collab-failed",
            decision: "allow",
            root: rootID,
            sessionID,
            kind,
            cause: errorText(cause),
            note: "协作开关读取失败，按启用处理",
          })
          managed = true
        }
        if (!managed) {
          write({
            event: "heavy-skipped",
            decision: "allow",
            root: rootID,
            sessionID,
            callID: typeof event.id === "string" ? event.id : null,
            kind,
            note: "该 root 未启用 superagent 协作，不排队",
          })
          return
        }
      }
      const previous = queues.get(rootID)
      let release: (() => void) | undefined
      const done = new Promise<void>((resolve) => {
        release = resolve
      })
      const next = previous ? previous.then(() => done) : done
      queues.set(rootID, next)
      void next.finally(() => {
        if (queues.get(rootID) === next) queues.delete(rootID)
      })
      const callID = typeof event.id === "string" ? event.id : undefined
      if (callID) {
        releases.set(callID, () => {
          releases.delete(callID)
          release?.()
        })
      }
      if (!previous) return
      // 等前一个同 root 的重命令结束；超时放行并记账。
      const timedOut = await waitWithTimeout(previous, timeoutMs)
      if (!timedOut) return
      write({
        event: "heavy-wait-timeout",
        decision: "allow",
        root: rootID,
        sessionID,
        callID: callID ?? null,
        kind,
        timeoutMs,
      })
    },
    /** 工具执行后：放行后继者（成功与失败都放行）。 */
    after(event: any): void {
      const callID = typeof event?.id === "string" ? event.id : undefined
      if (!callID) return
      const release = releases.get(callID)
      if (!release) return
      release()
    },
  }
}

/** 等待 promise：超时返回 true，正常结束返回 false。 */
function waitWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(true), timeoutMs)
    void promise.then(() => {
      clearTimeout(timer)
      resolve(false)
    })
  })
}

/* ------------------------------------------------------------ 工具输出落盘 */

/** 工具输出内联上限：超过就把完整输出落盘，只回传前 4000 字符与指针。 */
export const TOOL_OUTPUT_INLINE_LIMIT = 8000
/** 落盘后回传的字符数。 */
export const TOOL_OUTPUT_INLINE_CHARS = 4000
/** 可能产出超长输出的工具：读文件、搜索与 shell。 */
const TOOL_OUTPUT_TOOLS = new Set(["read", "grep", "shell", "bash"])

/** 工具结果里模型会看到的文本与可安全改写的字段。 */
type ToolOutputTarget =
  | { kind: "content-string"; text: string }
  | { kind: "content-array"; text: string }
  | { kind: "output-string"; text: string }
  | { kind: "none" }

/**
 * 工具输出超长落盘：完整输出写 `stateRoot()/tool-output/<callID>.log`，
 * 回传内容保留前 4000 字符并追加指针。
 *
 * 改写不了（结果结构不认识）时只记 `tool-output-oversize`，绝不破坏工具结果。
 */
export function spillToolOutput(event: any, write: (record: Record<string, unknown>) => void = log): void {
  const tool = typeof event?.tool === "string" ? event.tool : ""
  const callID = typeof event?.id === "string" ? event.id : undefined
  try {
    if (!TOOL_OUTPUT_TOOLS.has(tool)) return
    if (event?.status !== "completed") return
    const result = event?.result
    if (!isObject(result)) return
    const target = toolOutputTarget(result)
    if (target.kind === "none") return
    if (target.text.length <= TOOL_OUTPUT_INLINE_LIMIT) return
    const file = writeToolOutput(callID ?? "unknown", target.text)
    const pointer = `完整输出已写入 ${file}（共 ${target.text.length} 字符）`
    const inline = `${target.text.slice(0, TOOL_OUTPUT_INLINE_CHARS)}\n\n${pointer}`
    if (!applyInline(result, target, inline)) {
      write({
        event: "tool-output-oversize",
        decision: "allow",
        tool,
        callID: callID ?? null,
        chars: target.text.length,
        note: "结果结构无法安全改写，保留原输出",
      })
      return
    }
    write({
      event: "tool-output-spilled",
      decision: "allow",
      tool,
      callID: callID ?? null,
      chars: target.text.length,
      file,
    })
  } catch (cause) {
    write({
      event: "tool-output-oversize",
      decision: "error",
      tool,
      callID: callID ?? null,
      cause: errorText(cause),
    })
  }
}

/** 取工具结果里模型会看到的文本（口径与宿主渲染一致：content 优先于 output）。 */
function toolOutputTarget(result: Record<string, any>): ToolOutputTarget {
  const content = result.content
  if (typeof content === "string") return { kind: "content-string", text: content }
  if (Array.isArray(content) && content.length > 0) {
    const parts = content.filter(
      (part) => isObject(part) && part.type === "text" && typeof part.text === "string",
    )
    // 只有附件没有文本：模型看到的是附件，输出不必截断。
    if (parts.length === 0) return { kind: "none" }
    return { kind: "content-array", text: parts.map((part) => part.text).join("\n") }
  }
  if (typeof result.output === "string") return { kind: "output-string", text: result.output }
  return { kind: "none" }
}

/** 把回传文本换成截断版；附件等非文本片段原样保留。 */
function applyInline(result: Record<string, any>, target: ToolOutputTarget, inline: string): boolean {
  if (target.kind === "content-string") {
    result.content = inline
    return true
  }
  if (target.kind === "output-string") {
    result.output = inline
    return true
  }
  if (target.kind !== "content-array") return false
  const source = Array.isArray(result.content) ? result.content : []
  const rewritten: any[] = []
  let replaced = false
  for (const part of source) {
    if (isObject(part) && part.type === "text" && typeof part.text === "string") {
      if (replaced) continue
      replaced = true
      rewritten.push({ ...part, text: inline })
      continue
    }
    rewritten.push(part)
  }
  if (!replaced) return false
  result.content = rewritten
  return true
}

/** 完整输出落盘路径：`stateRoot()/tool-output/<callID>.log`。 */
function toolOutputFile(callID: string): string {
  const safe = callID.replace(/[^A-Za-z0-9._-]/g, "_") || "unknown"
  return path.join(stateRoot(), "tool-output", `${safe}.log`)
}

/** 写完整输出；写不进去抛错，由调用方降级为只记日志。 */
function writeToolOutput(callID: string, text: string): string {
  const file = toolOutputFile(callID)
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(file, text)
  return file
}

/* ------------------------------------------------------------------ 收件箱 */

/** 收件箱目录：子代理往这里追加 JSONL，server 按文件增量读取。 */
export function inboxDir(): string {
  return path.join(stateRoot(), "inbox")
}

/** 收件箱文件：`<childSessionID>.jsonl`；会话 ID 里不允许出现路径分隔符。 */
export function inboxFile(childSessionID: string, dir: string = inboxDir()): string | undefined {
  const safe = (childSessionID ?? "").replace(/[^A-Za-z0-9._-]/g, "")
  return safe ? path.join(dir, `${safe}.jsonl`) : undefined
}

/** 单条消息正文上限：超长截断后再转发。 */
export const INBOX_TEXT_LIMIT = 500
/** 限频：每个子会话每个窗口最多处理几条消息。 */
export const INBOX_RATE_LIMIT = 5
/** 限频窗口（毫秒）。 */
export const INBOX_RATE_WINDOW_MS = 60_000
/** 收件箱扫描周期：默认 5 秒。 */
export const INBOX_SCAN_INTERVAL_MS = 5_000

/** 已读偏移文件：`<childSessionID>` → 已消费的字节数。 */
export function inboxOffsetsFile(): string {
  return path.join(stateRoot(), "inbox-offsets.json")
}

/** 读已读偏移；文件缺失或损坏按空处理。 */
export function readInboxOffsets(file: string = inboxOffsetsFile()): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"))
    if (!isObject(parsed)) return {}
    const offsets: Record<string, number> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) offsets[key] = value
    }
    return offsets
  } catch {
    return {}
  }
}

/** 写已读偏移；写不进去只丢偏移，不影响消息处理。 */
export function writeInboxOffsets(offsets: Record<string, number>, file: string = inboxOffsetsFile()): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify(offsets))
  } catch {}
}

/* ------------------------------------------------------------ watch 持久化 */

/** watch 持久化文件：插件 reload 后据此恢复仍在跑的在看护项。 */
export function watchStoreFile(): string {
  return path.join(stateRoot(), "watch.json")
}

/** 落盘的看护项快照：只留恢复对账必需的关键字段。 */
export type WatchSnapshot = {
  childID: string
  parentID: string
  rootID?: string
  description?: string
  agent?: string
  mode?: "foreground" | "background"
  expected?: "running" | "stopped"
  startedAt?: number
  backgroundNotified?: boolean
  backgroundSignature?: string
  noticeSeenAt?: number
  reminderArmedAt?: number
  remindedStates?: string[]
  completionBlockedLogged?: string[]
  busyRetries?: number
}

/** 读看护项快照；文件缺失或损坏按空处理。 */
export function readWatchStore(file: string = watchStoreFile()): WatchSnapshot[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"))
    const list = Array.isArray(parsed)
      ? parsed
      : isObject(parsed) && Array.isArray(parsed.watches)
        ? parsed.watches
        : []
    const snapshots: WatchSnapshot[] = []
    for (const item of list) {
      if (!isObject(item)) continue
      const childID = typeof item.childID === "string" ? item.childID : ""
      const parentID = typeof item.parentID === "string" ? item.parentID : ""
      if (!childID || !parentID) continue
      snapshots.push({ ...(item as WatchSnapshot), childID, parentID })
    }
    return snapshots
  } catch {
    return []
  }
}

/** 写看护项快照；先写临时文件再改名，避免读到半截 JSON。 */
export function writeWatchStore(watches: WatchSnapshot[], file: string = watchStoreFile()): void {
  try {
    mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify({ at: new Date().toISOString(), watches }, null, 2))
    renameSync(tmp, file)
  } catch {}
}
