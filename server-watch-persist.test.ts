/**
 * 看护项持久化：关键字段落盘到 `stateRoot()/watch.json`，变更时写入、完成或清理时移除；
 * setup 时恢复仍在跑的在看护项，失效项丢弃并记日志。
 */
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import plugin, { readWatchStore, writeWatchStore } from "./server"
import { createStatusWatcher } from "./subagent-status"

const cleanups: string[] = []

function tempState() {
  const dir = mkdtempSync(path.join(tmpdir(), "superagent-watch-"))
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

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error("等待超时")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** 看护器测试台：落盘走真实的 watch.json，读写都走状态目录。 */
function harness(sessions: (sessionID: string) => any) {
  const writes: Array<Record<string, any>> = []
  const notices: any[] = []
  const deps = {
    readSession: async (sessionID: string) => sessions(sessionID),
    readMessages: async () => [] as any[],
    readEntries: async () => [] as any[],
    notifyParent: async (input: any) => {
      notices.push(input)
    },
    markRuntime: async () => {},
    clearRuntime: async () => {},
    write: (record: Record<string, unknown>) => {
      writes.push(record)
    },
    settleRetryMs: 5,
    nativeNoticeWaitMs: 5,
    persistWatches: (items: any[]) => {
      writeWatchStore(items)
    },
    restoreWatches: () => readWatchStore(),
  }
  return { deps, writes, notices }
}

describe("看护项落盘", () => {
  test("登记后写入 watch.json，含关键字段", async () => {
    tempState()
    const { deps } = harness((sessionID) => ({ id: sessionID, time: { busy: Date.now() } }))
    const watcher = createStatusWatcher(deps)
    try {
      await watcher.register({
        childID: "ses_child",
        parentID: "ses_parent",
        rootID: "ses_root",
        description: "任务",
        agent: "worker",
        background: true,
      })
      const file = path.join(process.env.SUPERAGENT_STATE_DIR!, "watch.json")
      expect(existsSync(file)).toBe(true)
      const snapshots = readWatchStore(file)
      expect(snapshots).toHaveLength(1)
      expect(snapshots[0]).toMatchObject({
        childID: "ses_child",
        parentID: "ses_parent",
        rootID: "ses_root",
        mode: "background",
        expected: "running",
      })
      expect(typeof snapshots[0].startedAt).toBe("number")
    } finally {
      watcher.stop()
    }
  })

  test("完成或清理后从 watch.json 移除", async () => {
    tempState()
    const { deps } = harness((sessionID) =>
      sessionID === "ses_child" ? { id: sessionID, outcome: "succeeded" } : { id: sessionID },
    )
    const watcher = createStatusWatcher(deps)
    try {
      await watcher.register({
        childID: "ses_child",
        parentID: "ses_parent",
        rootID: "ses_root",
        description: "任务",
        agent: "worker",
        background: false,
      })
      await waitFor(() => watcher.size() === 0)
      expect(readWatchStore()).toEqual([])
    } finally {
      watcher.stop()
    }
  })

  test("损坏的 watch.json 按空处理，不抛错", () => {
    tempState()
    const file = path.join(process.env.SUPERAGENT_STATE_DIR!, "watch.json")
    require("node:fs").writeFileSync(file, "{ 不是 JSON")
    expect(readWatchStore(file)).toEqual([])
  })
})

describe("看护项恢复（模拟插件 reload）", () => {
  test("重建运行时能恢复 watch 并继续对账", async () => {
    tempState()
    let running = true
    const sessions = (sessionID: string) => {
      if (sessionID === "ses_child") {
        return running
          ? { id: sessionID, time: { busy: Date.now() } }
          : { id: sessionID, outcome: "succeeded", time: { busy: 1, idle: 2 } }
      }
      return { id: sessionID }
    }
    const first = harness(sessions)
    const watcher1 = createStatusWatcher(first.deps)
    try {
      await watcher1.register({
        childID: "ses_child",
        parentID: "ses_parent",
        rootID: "ses_root",
        description: "任务",
        agent: "worker",
        background: true,
      })
      expect(readWatchStore()).toHaveLength(1)
    } finally {
      // 插件 reload：内存看护项清掉，落盘文件保留。
      watcher1.stop()
    }

    // 新运行时：恢复仍在跑的看护项。
    const second = harness(sessions)
    const watcher2 = createStatusWatcher(second.deps)
    try {
      const restored = await watcher2.restore()
      expect(restored).toBe(1)
      expect(watcher2.size()).toBe(1)

      // 子代理随后完成：恢复后的看护项仍能通知 parent。
      running = false
      watcher2.settle("ses_child", { state: "completed" })
      await new Promise((resolve) => setTimeout(resolve, 30))
      await watcher2.reconcile()
      await waitFor(() => second.notices.length > 0)
      expect(second.notices[0].metadata).toMatchObject({
        source: "superagent-agents",
        childID: "ses_child",
        state: "completed",
      })
    } finally {
      watcher2.stop()
    }
  })

  test("已完成的 watch 不恢复", async () => {
    tempState()
    const sessions = (sessionID: string) =>
      sessionID === "ses_child" ? { id: sessionID, outcome: "succeeded" } : { id: sessionID }
    const first = harness(sessions)
    const watcher1 = createStatusWatcher(first.deps)
    try {
      await watcher1.register({
        childID: "ses_child",
        parentID: "ses_parent",
        rootID: "ses_root",
        description: "任务",
        agent: "worker",
        background: false,
      })
      await waitFor(() => watcher1.size() === 0)
      // 完成即移除：文件里不再有这一条。
      expect(readWatchStore()).toEqual([])
    } finally {
      watcher1.stop()
    }

    const second = harness(sessions)
    const watcher2 = createStatusWatcher(second.deps)
    try {
      expect(await watcher2.restore()).toBe(0)
      expect(watcher2.size()).toBe(0)
    } finally {
      watcher2.stop()
    }
  })

  test("失效项丢弃并记日志", async () => {
    tempState()
    writeWatchStore([
      {
        childID: "ses_done",
        parentID: "ses_parent",
        mode: "background",
        expected: "running",
        startedAt: Date.now(),
      },
      {
        childID: "ses_gone",
        parentID: "ses_parent",
        mode: "background",
        expected: "running",
        startedAt: Date.now(),
      },
    ])
    const { deps, writes } = harness((sessionID) => {
      if (sessionID === "ses_done") return { id: sessionID, outcome: "succeeded" }
      throw new Error("会话不存在")
    })
    const watcher = createStatusWatcher(deps)
    try {
      expect(await watcher.restore()).toBe(0)
      expect(watcher.size()).toBe(0)
      const dropped = writes.filter((record) => record.event === "watch-restore-dropped")
      expect(dropped).toHaveLength(2)
      expect(dropped.map((record) => record.reason).sort()).toEqual(["already-finished", "session-unavailable"])
      // 失效项不再占位：落盘文件被清空。
      expect(readWatchStore()).toEqual([])
    } finally {
      watcher.stop()
    }
  })
})

/** 假的插件 ctx：只提供 setup() 接线需要的最小接口。 */
function fakeCtx(sessions: Map<string, any>) {
  const synthetics: any[] = []
  const ctx = {
    tool: {
      hook: async () => ({ dispose() {} }),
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
      async synthetic(input: any) {
        synthetics.push(structuredClone(input))
        return { id: `msg_syn_${synthetics.length}` }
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
  return { ctx, synthetics }
}

describe("setup 时恢复看护项", () => {
  test("落盘的在看护项在 setup 时被恢复", async () => {
    const stateDir = tempState()
    writeWatchStore([
      {
        childID: "ses_child",
        parentID: "ses_parent",
        rootID: "ses_root",
        mode: "background",
        expected: "running",
        startedAt: Date.now(),
      },
    ])
    const sessions = new Map<string, any>([
      ["ses_root", { id: "ses_root" }],
      ["ses_parent", { id: "ses_parent", parentID: "ses_root" }],
      ["ses_child", { id: "ses_child", parentID: "ses_parent", time: { busy: Date.now() } }],
    ])
    const h = fakeCtx(sessions)
    const dispose = await (plugin as any).setup(h.ctx)
    try {
      const log = await Bun.file(path.join(stateDir, "hook.log")).text()
      expect(log).toContain("watch-restored")
      expect(log).toContain("ses_child")
    } finally {
      await dispose?.()
    }
  })
})
