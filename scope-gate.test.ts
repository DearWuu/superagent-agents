/**
 * scope 派工参数与写入闸门：schema 追加 scope、派工把范围写进子会话条目、
 * write/edit 的范围判定（相对/绝对路径、放行与拒绝）、任务书超长告警；
 * 另含 E-01：kept 名单里的子会话续跑时不再被默认模型注入改模型。
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Schema } from "effect"

import plugin, { BRIEF_WARN_CHARS, measureBriefChars, normalizeScopeInput } from "./server"
import { SCOPE_ENTRY_KEY, parseScopeValue, pathWithinScope, resolveScopePath } from "./server-session"

const cleanups: string[] = []
let logFile = ""

function tempState() {
  const dir = mkdtempSync(path.join(tmpdir(), "superagent-scope-"))
  cleanups.push(dir)
  process.env.SUPERAGENT_STATE_DIR = dir
  process.env.XDG_STATE_HOME = dir
  logFile = path.join(dir, "hook.log")
  process.env.SUPERAGENT_HOOK_LOG = logFile
  return dir
}

afterEach(() => {
  while (cleanups.length > 0) rmSync(cleanups.pop()!, { recursive: true, force: true })
  delete process.env.SUPERAGENT_STATE_DIR
  delete process.env.XDG_STATE_HOME
  delete process.env.SUPERAGENT_HOOK_LOG
})

/** 读判定日志里的事件记录。 */
function logRecords(event?: string): any[] {
  let raw = ""
  try {
    raw = readFileSync(logFile, "utf8")
  } catch {
    return []
  }
  const records = raw
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      try {
        return JSON.parse(line)
      } catch {
        return {}
      }
    })
  return event ? records.filter((record) => record.event === event) : records
}

type FakeSession = {
  id: string
  parentID?: string
  directory?: string
  /** 宿主 `session.get` 实际返回的工作目录形态。 */
  location?: { directory?: string }
  model?: string
  title?: string
  metadata?: Record<string, unknown>
  time?: { created?: number; busy?: number; idle?: number }
  outcome?: string | null
}

type HarnessOptions = {
  sessions: FakeSession[]
  /** 会话 → 指令条目；put 会写回这里。 */
  entries?: Record<string, Array<{ key: string; value: unknown }>>
  /** 覆盖原生工具 input，用于模拟无法扩展 schema 的宿主。 */
  input?: any
  /** 模型目录；默认给一个带 variants 的条目。 */
  catalog?: any
  /** 读条目时抛错，模拟条目读取异常。 */
  entryListError?: boolean
}

function eventQueue() {
  const buffer: any[] = []
  let notify: (() => void) | undefined
  let closed = false
  return {
    push(event: any) {
      buffer.push(event)
      notify?.()
    },
    close() {
      closed = true
      notify?.()
    },
    iterable: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          if (buffer.length > 0) {
            yield buffer.shift()!
            continue
          }
          if (closed) return
          await new Promise<void>((resolve) => {
            notify = resolve
          })
        }
      },
    },
  }
}

function harness(options: HarnessOptions) {
  const sessions = new Map<string, FakeSession>()
  for (const session of options.sessions) sessions.set(session.id, { ...session })
  const entries = new Map<string, Array<{ key: string; value: unknown }>>()
  for (const [sessionID, list] of Object.entries(options.entries ?? {})) {
    entries.set(sessionID, list.map((entry) => ({ ...entry })))
  }
  const hooks: Record<string, any> = {}
  const executions: any[] = []
  const events = eventQueue()

  const tool: any = {
    id: "subagent",
    name: "subagent",
    description: "native subagent",
    input:
      options.input ??
      Schema.Struct({
        agent: Schema.String,
        prompt: Schema.String,
        description: Schema.optional(Schema.String),
        model: Schema.optional(Schema.String),
        sessionID: Schema.optional(Schema.String),
        background: Schema.optional(Schema.Boolean),
      }),
    execute: async (input: any) => {
      executions.push(structuredClone(input))
      return { output: "done", metadata: { sessionID: "ses_child", status: "completed" } }
    },
  }

  const editor = () => ({
    get: (id: string) => (id === "subagent" ? tool : undefined),
    update: (id: string, update: (value: any) => void) => {
      if (id !== "subagent") return
      const value = { ...tool }
      update(value)
      Object.assign(tool, value)
    },
    add() {},
    remove() {},
    namespace() {},
    list: () => [tool],
  })

  const ctx = {
    tool: {
      hook: async (name: string, handler: any) => {
        hooks[`tool:${name}`] = handler
        return { dispose() {} }
      },
      transform: async (callback: any) => {
        callback(editor())
        return { dispose() {} }
      },
    },
    skill: {
      transform: async (callback: any) => {
        callback({ get: () => undefined, add() {} })
        return { dispose() {} }
      },
    },
    event: {
      subscribe: () => events.iterable,
    },
    agent: {
      get: async ({ agentID }: { agentID: string }) => ({ data: { id: agentID, name: agentID } }),
    },
    model: {
      list: async () => options.catalog ?? { data: [{ providerID: "acme", id: "model-x", variants: [{ id: "none" }, { id: "low" }] }] },
    },
    session: {
      hook: async (name: string, handler: any) => {
        hooks[`session:${name}`] = handler
        return { dispose() {} }
      },
      async get({ sessionID }: { sessionID: string }) {
        const found = sessions.get(sessionID)
        if (!found) throw new Error(`no session ${sessionID}`)
        return { ...found }
      },
      async list({ parentID }: { parentID?: string } = {}) {
        const data = [...sessions.values()].filter((session) => session.parentID === parentID)
        return { data: data.map((session) => ({ ...session })) }
      },
      async update() {},
      async remove() {},
      async prompt() {},
      async context() {
        return []
      },
      async create() {
        throw new Error("not used")
      },
      async interrupt() {},
      async switchModel() {},
      instructions: {
        entry: {
          async list({ sessionID }: { sessionID: string }) {
            if (options.entryListError) throw new Error("entry read failed")
            return entries.get(sessionID) ?? []
          },
          async put({ sessionID, key, value }: { sessionID: string; key: string; value: unknown }) {
            const list = entries.get(sessionID) ?? []
            const found = list.find((entry) => entry.key === key)
            if (found) found.value = value
            else list.push({ key, value })
            entries.set(sessionID, list)
          },
          async remove({ sessionID, key }: { sessionID: string; key: string }) {
            const list = entries.get(sessionID) ?? []
            entries.set(
              sessionID,
              list.filter((entry) => entry.key !== key),
            )
          },
        },
      },
    },
  }

  return { ctx, tool, hooks, executions, events, entries, sessions }
}

async function setup(options: HarnessOptions) {
  tempState()
  const h = harness(options)
  const dispose = await (plugin as any).setup(h.ctx)
  return {
    ...h,
    dispose: async () => {
      h.events.close()
      await dispose()
    },
  }
}

async function waitFor(check: () => boolean, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return true
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return false
}

async function rejected(promise: Promise<unknown>): Promise<any> {
  try {
    await promise
    throw new Error("expected rejection")
  } catch (cause) {
    return cause
  }
}

/** 走一遍派工：before → 原生 execute → after。 */
async function dispatch(
  h: Awaited<ReturnType<typeof setup>>,
  input: Record<string, unknown>,
  options: { callID?: string; sessionID?: string } = {},
) {
  const callID = options.callID ?? "call-1"
  const sessionID = options.sessionID ?? "ses_root"
  await h.hooks["tool:execute.before"]({
    tool: "subagent",
    sessionID,
    id: callID,
    agent: "superagent",
    input,
  })
  const result = await h.tool.execute(input, {
    id: callID,
    sessionID,
    signal: new AbortController().signal,
  })
  await h.hooks["tool:execute.after"]({
    tool: "subagent",
    id: callID,
    status: "completed",
    result: { metadata: { sessionID: "ses_child", status: "completed" } },
  })
  return result
}

describe("scope schema 扩展", () => {
  test("原生 schema 追加可选 scope：字符串数组，缺省仍可解析", async () => {
    const h = await setup({ sessions: [] })
    expect(Object.keys(h.tool.input.fields)).toContain("scope")
    const decoded = Schema.decodeUnknownSync(h.tool.input)({ agent: "worker", prompt: "go" })
    expect((decoded as any).scope).toBeUndefined()
    const withScope = Schema.decodeUnknownSync(h.tool.input)({
      agent: "worker",
      prompt: "go",
      scope: ["src", "docs"],
    })
    expect((withScope as any).scope).toEqual(["src", "docs"])
    expect(() =>
      Schema.decodeUnknownSync(h.tool.input)({ agent: "worker", prompt: "go", scope: "src" }),
    ).toThrow()
    await h.dispose()
  })

  test("schema 无法扩展时不包装：原生输入原样透传", async () => {
    const h = await setup({ sessions: [], input: Schema.String })
    const input = { agent: "worker", prompt: "go", scope: ["src"] }
    await h.tool.execute(input, { signal: new AbortController().signal })
    expect(h.executions).toEqual([input])
    await h.dispose()
  })
})

describe("派工参数 scope", () => {
  test("派工后 scope 写进子会话的 superagent.scope 条目", async () => {
    const h = await setup({
      sessions: [
        { id: "ses_root", directory: "/repo" },
        { id: "ses_child", parentID: "ses_root", directory: "/repo" },
      ],
    })
    await dispatch(h, { agent: "worker", prompt: "go", description: "任务", scope: ["src", "docs"] })
    const entry = (h.entries.get("ses_child") ?? []).find((item) => item.key === SCOPE_ENTRY_KEY)
    expect(entry).toBeDefined()
    expect(parseScopeValue(entry!.value)).toEqual(["src", "docs"])
    expect(logRecords("dispatch-scope-applied").length).toBeGreaterThan(0)
    await h.dispose()
  })

  test("续跑时 scope 写进目标子会话的条目", async () => {
    const h = await setup({
      sessions: [
        { id: "ses_root", directory: "/repo" },
        { id: "ses_child", parentID: "ses_root", directory: "/repo" },
      ],
    })
    await dispatch(h, { agent: "worker", prompt: "go", sessionID: "ses_child", scope: ["src"] }, { callID: "call-steer" })
    const entry = (h.entries.get("ses_child") ?? []).find((item) => item.key === SCOPE_ENTRY_KEY)
    expect(entry).toBeDefined()
    expect(parseScopeValue(entry!.value)).toEqual(["src"])
    await h.dispose()
  })

  test("scope 不传给宿主：原生输入里没有该字段", async () => {
    const h = await setup({ sessions: [{ id: "ses_root", directory: "/repo" }] })
    await dispatch(h, { agent: "worker", prompt: "go", scope: ["src"] })
    expect(h.executions[0]).toEqual({ agent: "worker", prompt: "go" })
    await h.dispose()
  })

  test("未声明 scope 时不写条目，存量派工行为不变", async () => {
    const h = await setup({ sessions: [{ id: "ses_root", directory: "/repo" }] })
    await dispatch(h, { agent: "worker", prompt: "go" })
    expect((h.entries.get("ses_child") ?? []).find((item) => item.key === SCOPE_ENTRY_KEY)).toBeUndefined()
    await h.dispose()
  })

  test("子会话一创建就带上 scope 条目（早于工具收尾）", async () => {
    const h = await setup({ sessions: [{ id: "ses_root", directory: "/repo" }] })
    await h.hooks["tool:execute.before"]({
      tool: "subagent",
      sessionID: "ses_root",
      id: "call-created",
      agent: "superagent",
      input: { agent: "worker", prompt: "go", description: "任务", scope: ["src"] },
    })
    h.events.push({
      type: "session.created",
      data: { sessionID: "ses_child", parentID: "ses_root", title: "任务" },
    })
    const written = await waitFor(() =>
      (h.entries.get("ses_child") ?? []).some((item) => item.key === SCOPE_ENTRY_KEY),
    )
    expect(written).toBe(true)
    const entry = (h.entries.get("ses_child") ?? []).find((item) => item.key === SCOPE_ENTRY_KEY)
    expect(parseScopeValue(entry!.value)).toEqual(["src"])
    await h.dispose()
  })
})

describe("写入闸门", () => {
  async function scopeHarness(entries: Record<string, Array<{ key: string; value: unknown }>>, extra: HarnessOptions = {}) {
    return setup({
      sessions: [
        { id: "ses_root", directory: "/repo" },
        { id: "ses_child", parentID: "ses_root", directory: "/repo" },
      ],
      entries,
      ...extra,
    })
  }

  test("scope 内写入放行", async () => {
    const h = await scopeHarness({ ses_child: [{ key: SCOPE_ENTRY_KEY, value: ["src"] }] })
    await h.hooks["tool:execute.before"]({
      tool: "write",
      sessionID: "ses_child",
      id: "call-w",
      input: { filePath: "src/a.ts", content: "x" },
    })
    expect(logRecords("scope-denied")).toHaveLength(0)
    await h.dispose()
  })

  test("越界写入被拒绝，日志含路径", async () => {
    const h = await scopeHarness({ ses_child: [{ key: SCOPE_ENTRY_KEY, value: ["src"] }] })
    const error = await rejected(
      h.hooks["tool:execute.before"]({
        tool: "write",
        sessionID: "ses_child",
        id: "call-w",
        input: { filePath: "other/a.ts", content: "x" },
      }),
    )
    expect(String(error.message)).toContain("超出任务书范围")
    const denied = logRecords("scope-denied")
    expect(denied).toHaveLength(1)
    expect(denied[0].path).toBe("other/a.ts")
    expect(denied[0].scope).toEqual(["src"])
    await h.dispose()
  })

  test("无 scope 条目放行", async () => {
    const h = await scopeHarness({})
    await h.hooks["tool:execute.before"]({
      tool: "write",
      sessionID: "ses_child",
      id: "call-w",
      input: { filePath: "anywhere/a.ts", content: "x" },
    })
    expect(logRecords("scope-denied")).toHaveLength(0)
    await h.dispose()
  })

  test("绝对路径按绝对值判定", async () => {
    const h = await scopeHarness({ ses_child: [{ key: SCOPE_ENTRY_KEY, value: ["/repo/src"] }] })
    await h.hooks["tool:execute.before"]({
      tool: "write",
      sessionID: "ses_child",
      id: "call-w",
      input: { filePath: "/repo/src/a.ts", content: "x" },
    })
    const error = await rejected(
      h.hooks["tool:execute.before"]({
        tool: "write",
        sessionID: "ses_child",
        id: "call-w2",
        input: { filePath: "/repo/other/a.ts", content: "x" },
      }),
    )
    expect(String(error.message)).toContain("超出任务书范围")
    await h.dispose()
  })

  test("相对路径按会话工作目录解析，逃出目录即拒绝", async () => {
    const h = await scopeHarness({ ses_child: [{ key: SCOPE_ENTRY_KEY, value: ["src"] }] })
    await h.hooks["tool:execute.before"]({
      tool: "edit",
      sessionID: "ses_child",
      id: "call-w",
      input: { filePath: "src/deep/a.ts", oldString: "a", newString: "b" },
    })
    const error = await rejected(
      h.hooks["tool:execute.before"]({
        tool: "write",
        sessionID: "ses_child",
        id: "call-w2",
        input: { filePath: "../outside.ts", content: "x" },
      }),
    )
    expect(String(error.message)).toContain("超出任务书范围")
    await h.dispose()
  })

  test("条目读取异常放行并记日志", async () => {
    const h = await scopeHarness({}, { entryListError: true })
    await h.hooks["tool:execute.before"]({
      tool: "write",
      sessionID: "ses_child",
      id: "call-w",
      input: { filePath: "other/a.ts", content: "x" },
    })
    const failed = logRecords("scope-read-failed")
    expect(failed).toHaveLength(1)
    expect(logRecords("scope-denied")).toHaveLength(0)
    await h.dispose()
  })

  test("shell 等其它工具不判定", async () => {
    const h = await scopeHarness({ ses_child: [{ key: SCOPE_ENTRY_KEY, value: ["src"] }] })
    for (const tool of ["bash", "shell", "read"]) {
      await h.hooks["tool:execute.before"]({
        tool,
        sessionID: "ses_child",
        id: `call-${tool}`,
        input: { filePath: "other/a.ts", command: "rm -rf /" },
      })
    }
    expect(logRecords("scope-denied")).toHaveLength(0)
    expect(logRecords("scope-allowed")).toHaveLength(0)
    await h.dispose()
  })

  test("根会话没有 scope 时行为完全不变", async () => {
    const h = await scopeHarness({})
    await h.hooks["tool:execute.before"]({
      tool: "write",
      sessionID: "ses_root",
      id: "call-w",
      input: { filePath: "any/a.ts", content: "x" },
    })
    expect(logRecords("scope-denied")).toHaveLength(0)
    await h.dispose()
  })
})

describe("路径判定纯逻辑", () => {
  test("相对路径按工作目录解析，绝对路径直接解析", () => {
    expect(resolveScopePath("src/a.ts", "/repo")).toBe("/repo/src/a.ts")
    expect(resolveScopePath("/abs/a.ts", "/repo")).toBe("/abs/a.ts")
    expect(resolveScopePath("src/a.ts")).toBeUndefined()
  })

  test("目录前缀命中，目录本身命中，逃逸不命中", () => {
    expect(pathWithinScope("src/a.ts", ["src"], "/repo")).toBe(true)
    expect(pathWithinScope("src", ["src"], "/repo")).toBe(true)
    expect(pathWithinScope("srcx/a.ts", ["src"], "/repo")).toBe(false)
    expect(pathWithinScope("../a.ts", ["src"], "/repo")).toBe(false)
    expect(pathWithinScope("src/a.ts", ["/repo/src"], "/repo")).toBe(true)
  })
})

describe("任务书超长告警", () => {
  test("超过阈值：回执带告警，日志只记字符数", async () => {
    const h = await setup({ sessions: [{ id: "ses_root", directory: "/repo" }] })
    const prompt = "任".repeat(BRIEF_WARN_CHARS + 1)
    const description = "任务"
    const expected = BRIEF_WARN_CHARS + 1 + description.length
    const result = await dispatch(h, { agent: "worker", prompt, description })
    expect(String(result.output)).toContain(`任务书约 ${expected} 字符`)
    expect(String(result.output)).toContain("建议正文只留决策与指针、背景放附件文件")
    const records = logRecords("dispatch-brief-oversize")
    expect(records).toHaveLength(1)
    expect(records[0].chars).toBe(expected)
    expect(JSON.stringify(records[0])).not.toContain("任")
    await h.dispose()
  })

  test("低于阈值：不产生告警", async () => {
    const h = await setup({ sessions: [{ id: "ses_root", directory: "/repo" }] })
    const result = await dispatch(h, { agent: "worker", prompt: "短任务书", description: "任务" })
    expect(String(result.output)).not.toContain("任务书约")
    expect(logRecords("dispatch-brief-oversize")).toHaveLength(0)
    await h.dispose()
  })

  test("字符数只算文本字段", () => {
    expect(measureBriefChars({ prompt: "abc", description: "de" })).toBe(5)
    expect(measureBriefChars({ agent: "worker" })).toBe(0)
    expect(measureBriefChars(undefined)).toBe(0)
  })

  test("scope 参数只认字符串数组", () => {
    expect(normalizeScopeInput([" src ", "", "docs"])).toEqual(["src", "docs"])
    expect(normalizeScopeInput("src")).toBeUndefined()
    expect(normalizeScopeInput([])).toBeUndefined()
    expect(normalizeScopeInput([1, "src"])).toEqual(["src"])
  })
})

describe("E-01 kept 子会话续跑不被默认模型改模型", () => {
  const keptEntries = [
    { key: "superagent.default-policy", value: "fixed" },
    { key: "superagent.default-model", value: "acme/model-x" },
    { key: "superagent.kept-subagents", value: "ses_child" },
  ]

  test("kept 子会话续跑：不注入默认模型，保持当前模型", async () => {
    const h = await setup({
      sessions: [
        { id: "ses_root", directory: "/repo", model: "acme/model-root" },
        { id: "ses_child", parentID: "ses_root", directory: "/repo", model: "acme/model-y" },
      ],
      entries: { ses_root: keptEntries },
    })
    const result = await dispatch(
      h,
      { agent: "worker", prompt: "go", sessionID: "ses_child" },
      { callID: "call-steer" },
    )
    expect(h.executions[0].model).toBeUndefined()
    const records = logRecords("dispatch-default-model-kept")
    expect(records).toHaveLength(1)
    expect(records[0].childSessionID).toBe("ses_child")
    expect(records[0].root).toBe("ses_root")
    expect(records[0].reason).toBe("kept-model-locked")
    expect(String(result.output)).toContain("受保护子会话，未注入默认模型")
    await h.dispose()
  })

  test("非 kept 子会话续跑：仍按默认策略注入并补最低思考档", async () => {
    const h = await setup({
      sessions: [
        { id: "ses_root", directory: "/repo", model: "acme/model-root" },
        { id: "ses_child", parentID: "ses_root", directory: "/repo", model: "acme/model-y" },
      ],
      entries: {
        ses_root: [
          { key: "superagent.default-policy", value: "fixed" },
          { key: "superagent.default-model", value: "acme/model-x" },
        ],
      },
    })
    await dispatch(h, { agent: "worker", prompt: "go", sessionID: "ses_child" }, { callID: "call-steer" })
    expect(h.executions[0].model).toBe("acme/model-x#low")
    expect(logRecords("dispatch-default-model-kept")).toHaveLength(0)
    await h.dispose()
  })

  test("显式 input.model 仍被 kept 守门拒绝", async () => {
    const h = await setup({
      sessions: [
        { id: "ses_root", directory: "/repo", model: "acme/model-root" },
        { id: "ses_child", parentID: "ses_root", directory: "/repo", model: "acme/model-y" },
      ],
      entries: { ses_root: keptEntries },
    })
    const error = await rejected(
      h.hooks["tool:execute.before"]({
        tool: "subagent",
        sessionID: "ses_root",
        id: "call-explicit",
        agent: "superagent",
        input: { agent: "worker", prompt: "go", sessionID: "ses_child", model: "acme/model-z" },
      }),
    )
    expect(String(error.message)).toContain("模型不可修改")
    expect(logRecords("kept-model-denied")).toHaveLength(1)
    await h.dispose()
  })
})

describe("工作目录缺失时的范围判定（真实宿主只给 location.directory）", () => {
  const write = (h: any, input: any) =>
    h.hooks["tool:execute.before"]({ tool: "write", sessionID: "ses_child", id: "call-w", input })

  test("只有 location.directory 时绝对路径越界仍被拒绝", async () => {
    const h = await setup({
      sessions: [
        { id: "ses_root", location: { directory: "/repo" } },
        { id: "ses_child", parentID: "ses_root", location: { directory: "/repo" } },
      ],
      entries: { ses_child: [{ key: SCOPE_ENTRY_KEY, value: ["/repo/src"] }] },
    })
    const error = await rejected(write(h, { path: "/repo/other/a.ts", content: "x" }))
    expect(String(error.message)).toContain("超出任务书范围")
    expect(logRecords("scope-denied")).toHaveLength(1)
    await h.dispose()
  })

  test("只有 location.directory 时范围内绝对路径放行", async () => {
    const h = await setup({
      sessions: [
        { id: "ses_root", location: { directory: "/repo" } },
        { id: "ses_child", parentID: "ses_root", location: { directory: "/repo" } },
      ],
      entries: { ses_child: [{ key: SCOPE_ENTRY_KEY, value: ["/repo/src"] }] },
    })
    await write(h, { path: "/repo/src/a.ts", content: "x" })
    expect(logRecords("scope-denied")).toHaveLength(0)
    expect(logRecords("scope-allowed")).toHaveLength(1)
    await h.dispose()
  })

  test("完全没有工作目录时绝对范围仍能拒绝绝对越界目标", async () => {
    const h = await setup({
      sessions: [{ id: "ses_root" }, { id: "ses_child", parentID: "ses_root" }],
      entries: { ses_child: [{ key: SCOPE_ENTRY_KEY, value: ["/repo/src"] }] },
    })
    const error = await rejected(write(h, { path: "/repo/other/a.ts", content: "x" }))
    expect(String(error.message)).toContain("超出任务书范围")
    expect(logRecords("scope-denied")).toHaveLength(1)
    await h.dispose()
  })

  test("没有工作目录且目标是相对路径时按放行处理", async () => {
    const h = await setup({
      sessions: [{ id: "ses_root" }, { id: "ses_child", parentID: "ses_root" }],
      entries: { ses_child: [{ key: SCOPE_ENTRY_KEY, value: ["/repo/src"] }] },
    })
    await write(h, { path: "other/a.ts", content: "x" })
    expect(logRecords("scope-denied")).toHaveLength(0)
    expect(logRecords("scope-skipped").length).toBeGreaterThan(0)
    await h.dispose()
  })

  test("没有工作目录且范围全为相对路径时按放行处理", async () => {
    const h = await setup({
      sessions: [{ id: "ses_root" }, { id: "ses_child", parentID: "ses_root" }],
      entries: { ses_child: [{ key: SCOPE_ENTRY_KEY, value: ["src"] }] },
    })
    await write(h, { path: "/repo/other/a.ts", content: "x" })
    expect(logRecords("scope-denied")).toHaveLength(0)
    expect(logRecords("scope-skipped").length).toBeGreaterThan(0)
    await h.dispose()
  })
})
