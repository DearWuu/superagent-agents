/**
 * 工具输出超长落盘：完整输出写 `stateRoot()/tool-output/<callID>.log`，
 * 回传内容保留前 4000 字符并追加指针；改写不了就只记日志，不破坏工具结果。
 */
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import plugin, { spillToolOutput, TOOL_OUTPUT_INLINE_LIMIT } from "./server"

const cleanups: string[] = []

function tempState() {
  const dir = mkdtempSync(path.join(tmpdir(), "superagent-tool-output-"))
  cleanups.push(dir)
  process.env.SUPERAGENT_STATE_DIR = dir
  process.env.XDG_STATE_HOME = dir
  process.env.SUPERAGENT_HOOK_LOG = path.join(dir, "hook.log")
  return dir
}

afterEach(() => {
  while (cleanups.length > 0) rmSync(cleanups.pop()!, { recursive: true, force: true })
  delete process.env.SUPERAGENT_STATE_DIR
  delete process.env.XDG_STATE_HOME
  delete process.env.SUPERAGENT_HOOK_LOG
})

describe("工具输出超长落盘", () => {
  test("超长输出落盘，回传内容保留前 4000 字符并带指针", () => {
    const stateDir = tempState()
    const text = "x".repeat(TOOL_OUTPUT_INLINE_LIMIT + 1000)
    const event: any = {
      tool: "read",
      id: "call_1",
      status: "completed",
      result: { output: text },
    }
    spillToolOutput(event)

    const file = path.join(stateDir, "tool-output", "call_1.log")
    expect(existsSync(file)).toBe(true)
    expect(readFileSync(file, "utf8")).toBe(text)
    expect(event.result.output.startsWith("x".repeat(4000))).toBe(true)
    expect(event.result.output).toContain(`完整输出已写入 ${file}（共 ${text.length} 字符）`)
    expect(event.result.output.length).toBeLessThan(text.length)
  })

  test("短输出原样返回，不落盘", () => {
    const stateDir = tempState()
    const event: any = { tool: "read", id: "call_2", status: "completed", result: { output: "short" } }
    spillToolOutput(event)
    expect(event.result.output).toBe("short")
    expect(existsSync(path.join(stateDir, "tool-output"))).toBe(false)
  })

  test("shell 的 content 数组被截断，附件等非文本片段保留", () => {
    const stateDir = tempState()
    const text = "y".repeat(TOOL_OUTPUT_INLINE_LIMIT + 10)
    const event: any = {
      tool: "shell",
      id: "call_3",
      status: "completed",
      result: {
        output: { exitCode: 0 },
        content: [
          { type: "text", text },
          { type: "file", uri: "file:///tmp/a.png", mime: "image/png" },
        ],
      },
    }
    spillToolOutput(event)

    const file = path.join(stateDir, "tool-output", "call_3.log")
    expect(readFileSync(file, "utf8")).toBe(text)
    expect(event.result.content[0].text).toContain(`完整输出已写入 ${file}`)
    expect(event.result.content[0].text.startsWith("y".repeat(4000))).toBe(true)
    expect(event.result.content[1]).toEqual({ type: "file", uri: "file:///tmp/a.png", mime: "image/png" })
    // output 是对象，不能安全改写：保持原样。
    expect(event.result.output).toEqual({ exitCode: 0 })
  })

  test("写文件失败不影响原结果，只记 tool-output-oversize", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "superagent-tool-output-fail-"))
    cleanups.push(dir)
    // 状态目录挂在一个普通文件下面：建目录必然失败。
    const blocker = path.join(dir, "blocker")
    writeFileSync(blocker, "not a directory")
    process.env.SUPERAGENT_STATE_DIR = path.join(blocker, "state")
    process.env.XDG_STATE_HOME = process.env.SUPERAGENT_STATE_DIR
    process.env.SUPERAGENT_HOOK_LOG = path.join(dir, "hook.log")

    const text = "z".repeat(TOOL_OUTPUT_INLINE_LIMIT + 1)
    const event: any = { tool: "read", id: "call_4", status: "completed", result: { output: text } }
    const logs: Array<Record<string, unknown>> = []
    spillToolOutput(event, (record) => logs.push(record))

    expect(event.result.output).toBe(text)
    expect(logs).toContainEqual(expect.objectContaining({ event: "tool-output-oversize", callID: "call_4" }))
  })

  test("其它工具与失败结果不动", () => {
    const stateDir = tempState()
    const text = "w".repeat(TOOL_OUTPUT_INLINE_LIMIT + 1)
    const other: any = { tool: "subagent", id: "call_5", status: "completed", result: { output: text } }
    spillToolOutput(other)
    expect(other.result.output).toBe(text)

    const failed: any = { tool: "read", id: "call_6", status: "error", error: { message: "boom" } }
    spillToolOutput(failed)
    expect(failed.error).toEqual({ message: "boom" })
    expect(existsSync(path.join(stateDir, "tool-output"))).toBe(false)
  })
})

/** 假的插件 ctx：只提供 setup() 接线需要的最小接口。 */
function fakeCtx() {
  const hooks: Record<string, any> = {}
  const sessions = new Map<string, any>([["ses_root", { id: "ses_root" }]])
  const ctx = {
    tool: {
      hook: async (name: string, handler: any) => {
        hooks[`tool:${name}`] = handler
        return { dispose() {} }
      },
      transform: async () => ({ dispose() {} }),
    },
    event: {
      subscribe: () => ({
        async *[Symbol.asyncIterator]() {
          for (;;) await new Promise<void>(() => {})
        },
      }),
    },
    session: {
      hook: async () => ({ dispose() {} }),
      async get({ sessionID }: { sessionID: string }) {
        const found = sessions.get(sessionID)
        if (!found) throw new Error(`no session ${sessionID}`)
        return { ...found }
      },
      async list() {
        return { data: [...sessions.values()].map((session) => ({ ...session })) }
      },
      async context() {
        return []
      },
      async prompt() {
        return {}
      },
      async compact() {
        return {}
      },
      async create() {
        return {}
      },
      async update() {},
      async remove() {},
      async switchModel() {},
      instructions: {
        entry: {
          list: async () => [],
          put: async () => {},
          remove: async () => {},
        },
      },
    },
  }
  return { ctx, hooks }
}

describe("工具输出落盘接线（真实 setup + 假 ctx）", () => {
  test("execute.after 改写超长工具结果并落盘", async () => {
    const stateDir = tempState()
    const h = fakeCtx()
    const dispose = await (plugin as any).setup(h.ctx)
    try {
      const text = "q".repeat(TOOL_OUTPUT_INLINE_LIMIT + 500)
      const event: any = {
        tool: "read",
        id: "call_wired",
        status: "completed",
        result: { output: text },
      }
      await h.hooks["tool:execute.after"](event)

      const file = path.join(stateDir, "tool-output", "call_wired.log")
      expect(existsSync(file)).toBe(true)
      expect(readFileSync(file, "utf8")).toBe(text)
      expect(event.result.output).toContain("完整输出已写入")
      expect(event.result.output.length).toBeLessThan(text.length)
    } finally {
      await dispose?.()
    }
  })
})
