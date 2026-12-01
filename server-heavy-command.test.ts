/**
 * 重命令同 root 互斥：纯函数识别重命令，命中后按 root 串行，
 * 等待带 10 分钟上限（超时放行并记 `heavy-wait-timeout`）。
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import plugin, { createHeavyCommandGate, heavyCommandKind } from "./server"

const cleanups: string[] = []

function tempState() {
  const dir = mkdtempSync(path.join(tmpdir(), "superagent-heavy-"))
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

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe("heavyCommandKind（纯函数）", () => {
  test("全量 bun test 命中，带文件参数不命中", () => {
    expect(heavyCommandKind("bun test")).toBe("test-all")
    expect(heavyCommandKind("bun test --preserve-symlinks")).toBe("test-all")
    expect(heavyCommandKind("bun run test")).toBe("test-all")
    expect(heavyCommandKind("npm test")).toBe("test-all")
    // 定向跑单个文件不算重命令。
    expect(heavyCommandKind("bun test server.test.ts")).toBeUndefined()
    expect(heavyCommandKind("bun test bench/test")).toBeUndefined()
  })

  test("test:dom 与类型检查命中", () => {
    expect(heavyCommandKind("bun run test:dom")).toBe("dom-test")
    expect(heavyCommandKind("npm run test:dom")).toBe("dom-test")
    expect(heavyCommandKind("bunx tsc --noEmit")).toBe("typecheck")
    expect(heavyCommandKind("npx tsc --noEmit")).toBe("typecheck")
    expect(heavyCommandKind("bun run typecheck")).toBe("typecheck")
    expect(heavyCommandKind("tsgo")).toBe("typecheck")
    expect(heavyCommandKind("tsc --noEmit")).toBe("typecheck")
  })

  test("其它命令不命中；环境变量前缀与链式命令都能识别", () => {
    expect(heavyCommandKind("bun run build")).toBeUndefined()
    expect(heavyCommandKind("ls -la")).toBeUndefined()
    expect(heavyCommandKind("")).toBeUndefined()
    expect(heavyCommandKind("FOO=bar bun test")).toBe("test-all")
    expect(heavyCommandKind("cd repo && bun test")).toBe("test-all")
  })
})

describe("重命令闸门", () => {
  test("同 root 的重命令串行：后一个等前一个结束", async () => {
    const gate = createHeavyCommandGate({ resolveRoot: async () => "ses_root", log: () => {} })
    const order: string[] = []

    await gate.before({ tool: "shell", sessionID: "ses_child", id: "c1", input: { command: "bun test" } })
    order.push("c1")
    const second = gate.before({
      tool: "shell",
      sessionID: "ses_child2",
      id: "c2",
      input: { command: "bun test" },
    })
    let secondDone = false
    void second.then(() => {
      order.push("c2")
      secondDone = true
    })
    await sleep(30)
    // 前一个没结束，后一个不放行。
    expect(secondDone).toBe(false)
    expect(order).toEqual(["c1"])

    gate.after({ tool: "shell", id: "c1" })
    await second
    expect(order).toEqual(["c1", "c2"])
  })

  test("不同 root 的重命令互不阻塞", async () => {
    const gate = createHeavyCommandGate({
      resolveRoot: async (sessionID) => (sessionID === "ses_a" ? "root_a" : "root_b"),
      log: () => {},
    })
    await gate.before({ tool: "shell", sessionID: "ses_a", id: "a1", input: { command: "bun test" } })
    let done = false
    void gate
      .before({ tool: "shell", sessionID: "ses_b", id: "b1", input: { command: "bun test" } })
      .then(() => {
        done = true
      })
    await sleep(30)
    expect(done).toBe(true)
  })

  test("非重命令不排队", async () => {
    const gate = createHeavyCommandGate({ resolveRoot: async () => "ses_root", log: () => {} })
    await gate.before({ tool: "shell", sessionID: "ses_child", id: "c1", input: { command: "bun test" } })
    let done = false
    void gate
      .before({ tool: "shell", sessionID: "ses_child", id: "c2", input: { command: "ls -la" } })
      .then(() => {
        done = true
      })
    await sleep(30)
    expect(done).toBe(true)
  })

  test("等待超时放行并记 heavy-wait-timeout", async () => {
    const logs: Array<Record<string, unknown>> = []
    const gate = createHeavyCommandGate({
      resolveRoot: async () => "ses_root",
      timeoutMs: 40,
      log: (record) => logs.push(record),
    })
    // 第一个重命令没有 after：后继者等到超时也要放行。
    await gate.before({ tool: "shell", sessionID: "ses_a", id: "a1", input: { command: "bun test" } })
    const started = Date.now()
    await gate.before({ tool: "shell", sessionID: "ses_b", id: "b1", input: { command: "bun test" } })
    expect(Date.now() - started).toBeGreaterThanOrEqual(30)
    expect(logs).toContainEqual(
      expect.objectContaining({ event: "heavy-wait-timeout", decision: "allow", root: "ses_root" }),
    )
  })

  test("root 解析失败直接放行", async () => {
    const logs: Array<Record<string, unknown>> = []
    const gate = createHeavyCommandGate({
      resolveRoot: async () => {
        throw new Error("root read failed")
      },
      log: (record) => logs.push(record),
    })
    await gate.before({ tool: "shell", sessionID: "ses_a", id: "a1", input: { command: "bun test" } })
    expect(logs).toContainEqual(expect.objectContaining({ event: "heavy-root-failed" }))
  })

  test("协作关闭的 root 下两个重命令不排队", async () => {
    const logs: Array<Record<string, unknown>> = []
    const gate = createHeavyCommandGate({
      resolveRoot: async () => "ses_root",
      enabled: async () => false,
      log: (record) => logs.push(record),
    })
    await gate.before({ tool: "shell", sessionID: "ses_a", id: "a1", input: { command: "bun test" } })
    let done = false
    void gate
      .before({ tool: "shell", sessionID: "ses_b", id: "b1", input: { command: "bun test" } })
      .then(() => {
        done = true
      })
    await sleep(30)
    expect(done).toBe(true)
    expect(logs).toContainEqual(expect.objectContaining({ event: "heavy-skipped" }))
  })

  test("协作开启的 root 才串行", async () => {
    const gate = createHeavyCommandGate({
      resolveRoot: async () => "ses_root",
      enabled: async () => true,
      log: () => {},
    })
    await gate.before({ tool: "shell", sessionID: "ses_a", id: "a1", input: { command: "bun test" } })
    let done = false
    void gate
      .before({ tool: "shell", sessionID: "ses_b", id: "b1", input: { command: "bun test" } })
      .then(() => {
        done = true
      })
    await sleep(30)
    expect(done).toBe(false)
  })

  test("协作开关读取失败按启用处理（fail-open）", async () => {
    const logs: Array<Record<string, unknown>> = []
    const gate = createHeavyCommandGate({
      resolveRoot: async () => "ses_root",
      enabled: async () => {
        throw new Error("读不到条目")
      },
      log: (record) => logs.push(record),
    })
    await gate.before({ tool: "shell", sessionID: "ses_a", id: "a1", input: { command: "bun test" } })
    let done = false
    void gate
      .before({ tool: "shell", sessionID: "ses_b", id: "b1", input: { command: "bun test" } })
      .then(() => {
        done = true
      })
    await sleep(30)
    expect(done).toBe(false)
    expect(logs).toContainEqual(expect.objectContaining({ event: "heavy-collab-failed" }))
  })
})

/** 假的插件 ctx：只提供 setup() 接线需要的最小接口。 */
function fakeCtx(entries?: Record<string, any[]>) {
  const hooks: Record<string, any> = {}
  const sessions = new Map<string, any>([
    ["ses_root", { id: "ses_root" }],
    ["ses_child", { id: "ses_child", parentID: "ses_root" }],
    ["ses_child2", { id: "ses_child2", parentID: "ses_root" }],
    ["ses_other", { id: "ses_other", parentID: "ses_other_root" }],
  ])
  sessions.set("ses_other_root", { id: "ses_other_root" })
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
      async synthetic() {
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
          list: async ({ sessionID }: { sessionID: string }) => entries?.[sessionID] ?? [],
          put: async () => {},
          remove: async () => {},
        },
      },
    },
  }
  return { ctx, hooks }
}

describe("重命令闸门接线（真实 setup + 假 ctx）", () => {
  test("execute.before 按 root 排队，execute.after 放行", async () => {
    tempState()
    const h = fakeCtx()
    const dispose = await (plugin as any).setup(h.ctx)
    try {
      const order: string[] = []
      await h.hooks["tool:execute.before"]({
        tool: "shell",
        sessionID: "ses_child",
        id: "c1",
        input: { command: "bun test" },
      })
      order.push("c1")
      let secondDone = false
      const second = h.hooks["tool:execute.before"]({
        tool: "shell",
        sessionID: "ses_child2",
        id: "c2",
        input: { command: "bun test" },
      })
      void second.then(() => {
        order.push("c2")
        secondDone = true
      })
      await sleep(30)
      expect(secondDone).toBe(false)
      expect(order).toEqual(["c1"])

      await h.hooks["tool:execute.after"]({ tool: "shell", id: "c1" })
      await second
      expect(order).toEqual(["c1", "c2"])
    } finally {
      await dispose?.()
    }
  })

  test("非重命令的 shell 调用不排队", async () => {
    tempState()
    const h = fakeCtx()
    const dispose = await (plugin as any).setup(h.ctx)
    try {
      await h.hooks["tool:execute.before"]({
        tool: "shell",
        sessionID: "ses_child",
        id: "c1",
        input: { command: "bun test" },
      })
      let done = false
      void h.hooks["tool:execute.before"]({
        tool: "shell",
        sessionID: "ses_child2",
        id: "c2",
        input: { command: "ls -la" },
      }).then(() => {
        done = true
      })
      await sleep(30)
      expect(done).toBe(true)
    } finally {
      await dispose?.()
    }
  })

  test("协作关闭的 root 下不排队（真实接线）", async () => {
    tempState()
    const h = fakeCtx({
      ses_root: [{ key: "superagent.collab-enabled", value: "false" }],
    })
    const dispose = await (plugin as any).setup(h.ctx)
    try {
      await h.hooks["tool:execute.before"]({
        tool: "shell",
        sessionID: "ses_child",
        id: "c1",
        input: { command: "bun test" },
      })
      let done = false
      void h.hooks["tool:execute.before"]({
        tool: "shell",
        sessionID: "ses_child2",
        id: "c2",
        input: { command: "bun test" },
      }).then(() => {
        done = true
      })
      await sleep(30)
      expect(done).toBe(true)
    } finally {
      await dispose?.()
    }
  })

  test("协作开启的 root 下照常排队（真实接线）", async () => {
    tempState()
    const h = fakeCtx({
      ses_root: [{ key: "superagent.collab-enabled", value: "true" }],
    })
    const dispose = await (plugin as any).setup(h.ctx)
    try {
      await h.hooks["tool:execute.before"]({
        tool: "shell",
        sessionID: "ses_child",
        id: "c1",
        input: { command: "bun test" },
      })
      let done = false
      void h.hooks["tool:execute.before"]({
        tool: "shell",
        sessionID: "ses_child2",
        id: "c2",
        input: { command: "bun test" },
      }).then(() => {
        done = true
      })
      await sleep(30)
      expect(done).toBe(false)
    } finally {
      await dispose?.()
    }
  })
})
