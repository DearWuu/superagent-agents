/**
 * 探针声明单键化：声明目录按会话增长（不再按忙碌周期增长），
 * 旧声明按已探处理，声明目录在探针周期里被清理。
 */
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import plugin, { claimProbe } from "./server"
import { pruneClaims } from "./server-state"

const cleanups: string[] = []

function tempState() {
  const dir = mkdtempSync(path.join(tmpdir(), "superagent-probe-claim-"))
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

describe("探针声明（按 sessionID 单键）", () => {
  test("同一会话两个忙碌周期只占一个条目，新周期可再探", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "probe-claim-"))
    try {
      expect(claimProbe("ses_child", 1000, dir)).toBe(true)
      expect(claimProbe("ses_child", 1000, dir)).toBe(false)
      // 新忙碌周期：覆盖写入并允许再探一次。
      expect(claimProbe("ses_child", 2000, dir)).toBe(true)
      expect(claimProbe("ses_child", 2000, dir)).toBe(false)
      // 声明目录只按会话增长，不再按忙碌周期增长。
      expect(readdirSync(dir)).toEqual(["ses_child"])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("旧声明（只有 sessionID、没有忙碌周期内容）按已探处理", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "probe-claim-"))
    try {
      mkdirSync(path.join(dir, "ses_child"))
      // 本周期按已探处理，不重复发探针。
      expect(claimProbe("ses_child", 1000, dir)).toBe(false)
      // 补写周期后，新的忙碌周期仍可再探。
      expect(claimProbe("ses_child", 2000, dir)).toBe(true)
      expect(readdirSync(dir)).toEqual(["ses_child"])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("没有会话 ID 时放行（无法去重）", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "probe-claim-"))
    try {
      expect(claimProbe(undefined, 1000, dir)).toBe(true)
      expect(readdirSync(dir)).toHaveLength(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

/** 假的插件 ctx：只提供 setup() 启动与探针扫描需要的最小接口。 */
function fakeCtx() {
  const hooks: Record<string, any> = {}
  const sessions = new Map<string, any>([
    ["ses_root", { id: "ses_root" }],
    ["ses_child", { id: "ses_child", parentID: "ses_root" }],
  ])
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

/** 捕获探针定时器：setup() 只建一个定时器，测试自己触发 tick。 */
function captureTimer() {
  const realSet = globalThis.setInterval
  const realClear = globalThis.clearInterval
  let handler: (() => void) | undefined
  globalThis.setInterval = ((fn: any) => {
    handler = fn
    return "probe-handle" as any
  }) as any
  globalThis.clearInterval = (() => {}) as any
  return {
    get handler() {
      return handler
    },
    restore() {
      globalThis.setInterval = realSet
      globalThis.clearInterval = realClear
    },
  }
}

async function waitFor(check: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return true
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  return check()
}

describe("声明目录按探针周期清理", () => {
  test("探针 tick 会清掉过期声明（不只在 setup 跑一次）", async () => {
    const stateDir = tempState()
    const h = fakeCtx()
    const timer = captureTimer()
    let dispose: any
    try {
      dispose = await (plugin as any).setup(h.ctx)
      expect(timer.handler).toBeDefined()

      // setup 时清过一次，这里再放一个过期声明：只有 tick 才会清掉它。
      const claimDir = path.join(stateDir, "probe-claims")
      const stale = path.join(claimDir, "ses_stale")
      mkdirSync(stale, { recursive: true })
      const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
      utimesSync(stale, old, old)
      expect(existsSync(stale)).toBe(true)

      timer.handler!()
      expect(await waitFor(() => !existsSync(stale))).toBe(true)
    } finally {
      await dispose?.()
      timer.restore()
    }
  })

  test("pruneClaims 只清过期条目，新的声明留着", () => {
    const stateDir = tempState()
    const claimDir = path.join(stateDir, "probe-claims")
    mkdirSync(path.join(claimDir, "ses_old"), { recursive: true })
    mkdirSync(path.join(claimDir, "ses_new"), { recursive: true })
    const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
    utimesSync(path.join(claimDir, "ses_old"), old, old)
    pruneClaims()
    expect(existsSync(path.join(claimDir, "ses_old"))).toBe(false)
    expect(existsSync(path.join(claimDir, "ses_new"))).toBe(true)
  })
})
