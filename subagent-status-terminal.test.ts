/**
 * 看护收尾的两道口径：
 * - 终态证据门槛：会话 info 没有 busy/outcome/idle 时不判完成、不触发淘汰；
 * - 提醒判重：pending 补发与兜底提醒共用同一份 remindedStates，同一 state 只提醒一次。
 */
import { describe, expect, test } from "bun:test"

import { createStatusWatcher } from "./subagent-status"

async function waitFor(predicate: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("等待超时")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** 看护器的假依赖：会话信息按调用顺序给出，可控「先忙后闲」等场景。 */
function harness(options: {
  sessions?: (sessionID: string, call: number) => any
  notify?: (input: any) => Promise<void> | void
  messages?: (sessionID: string) => any[]
  settleRetryMs?: number
  nativeNoticeWaitMs?: number
} = {}) {
  const writes: Array<Record<string, any>> = []
  const notices: any[] = []
  const evictCalls: Array<{ childID: string; parentID: string; rootID?: string }> = []
  const reads: Record<string, number> = {}
  const deps = {
    readSession: async (sessionID: string) => {
      reads[sessionID] = (reads[sessionID] ?? 0) + 1
      if (options.sessions) return options.sessions(sessionID, reads[sessionID])
      return { id: sessionID, outcome: "succeeded" }
    },
    readMessages: async (sessionID: string) => (options.messages ? options.messages(sessionID) : []),
    readEntries: async () => [],
    notifyParent: async (input: any) => {
      if (options.notify) {
        await options.notify(input)
        return
      }
      notices.push(input)
    },
    markRuntime: async () => {},
    clearRuntime: async () => {},
    write: (record: Record<string, unknown>) => {
      writes.push(record)
    },
    evictExcess: async (input: { childID: string; parentID: string; rootID?: string }) => {
      evictCalls.push(input)
    },
    settleRetryMs: options.settleRetryMs ?? 5,
    nativeNoticeWaitMs: options.nativeNoticeWaitMs ?? 5,
  }
  return { deps, writes, notices, evictCalls, reads }
}

const registerInput = {
  childID: "ses_child",
  parentID: "ses_parent",
  rootID: "ses_root",
  description: "任务",
  agent: "worker",
  background: false,
}

describe("终态证据门槛（前台/steer）", () => {
  test("会话 info 无 busy/outcome/idle：不判完成、不触发淘汰", async () => {
    const { deps, notices, evictCalls } = harness({
      sessions: () => ({ id: "ses_child" }),
    })
    const watcher = createStatusWatcher(deps)
    try {
      await watcher.register({ ...registerInput })
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(evictCalls).toEqual([])
      expect(notices).toEqual([])
      // 看护项保留：等终态证据落库后再收尾。
      expect(watcher.size()).toBe(1)
    } finally {
      watcher.stop()
    }
  })

  test("对账也不会把它猜成 completed 淘汰", async () => {
    const { deps, notices, evictCalls } = harness({
      sessions: () => ({ id: "ses_child" }),
    })
    const watcher = createStatusWatcher(deps)
    try {
      await watcher.register({ ...registerInput })
      await new Promise((resolve) => setTimeout(resolve, 60))
      await watcher.reconcile()
      await watcher.reconcile()
      expect(evictCalls).toEqual([])
      expect(notices).toEqual([])
      expect(watcher.size()).toBe(1)
    } finally {
      watcher.stop()
    }
  })

  test("有 idle 证据时照常收尾并淘汰（回归）", async () => {
    const { deps, evictCalls } = harness({
      sessions: (sessionID) => (sessionID === "ses_child" ? { id: sessionID, time: { idle: Date.now() } } : { id: sessionID }),
    })
    const watcher = createStatusWatcher(deps)
    try {
      await watcher.register({ ...registerInput })
      await waitFor(() => evictCalls.length === 1)
      expect(watcher.size()).toBe(0)
    } finally {
      watcher.stop()
    }
  })

  test("有 outcome 证据时照常收尾并淘汰（回归）", async () => {
    const { deps, evictCalls } = harness({
      sessions: (sessionID) => (sessionID === "ses_child" ? { id: sessionID, outcome: "succeeded" } : { id: sessionID }),
    })
    const watcher = createStatusWatcher(deps)
    try {
      await watcher.register({ ...registerInput })
      await waitFor(() => evictCalls.length === 1)
      expect(watcher.size()).toBe(0)
    } finally {
      watcher.stop()
    }
  })

  test("显式终态事件也越不过终态证据门槛", async () => {
    const { deps, evictCalls } = harness({
      sessions: () => ({ id: "ses_child" }),
    })
    const watcher = createStatusWatcher(deps)
    try {
      await watcher.register({ ...registerInput })
      await new Promise((resolve) => setTimeout(resolve, 30))
      watcher.settle("ses_child", { state: "completed" })
      await new Promise((resolve) => setTimeout(resolve, 60))
      // 没有会话侧证据就不收尾、不淘汰：等证据落库。
      expect(evictCalls).toEqual([])
      expect(watcher.size()).toBe(1)
    } finally {
      watcher.stop()
    }
  })

  test("证据落库后照常收尾", async () => {
    let ready = false
    const { deps, evictCalls } = harness({
      sessions: (sessionID) => (sessionID === "ses_child" && ready ? { id: sessionID, outcome: "succeeded" } : { id: sessionID }),
    })
    const watcher = createStatusWatcher(deps)
    try {
      await watcher.register({ ...registerInput })
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(evictCalls).toEqual([])
      ready = true
      watcher.settle("ses_child")
      await waitFor(() => evictCalls.length === 1)
      expect(watcher.size()).toBe(0)
    } finally {
      watcher.stop()
    }
  })
})

describe("提醒判重（pending 与 expected 共用一份）", () => {
  /** 让看护项同时命中 pending 与 expected 两条路径。 */
  function pendingAndExpectedHarness() {
    let childReads = 0
    return harness({
      sessions: (sessionID) => {
        if (sessionID !== "ses_child") return { id: sessionID }
        childReads += 1
        // 第一次读是终态（后台首次登记探测通过），其后是忙碌读。
        if (childReads === 1) return { id: sessionID, time: { idle: Date.now() } }
        return { id: sessionID, time: { busy: Date.now() } }
      },
    })
  }

  test("pending 与 expected 同时命中：并发对账只提醒一次", async () => {
    const { deps, notices, evictCalls } = pendingAndExpectedHarness()
    const watcher = createStatusWatcher(deps)
    try {
      await watcher.register({ ...registerInput, background: true })
      await waitFor(() => watcher.size() === 1)
      // 制造一次忙碌读：expected 回到 running，pending 仍在。
      watcher.settle("ses_child")
      await new Promise((resolve) => setTimeout(resolve, 30))

      await Promise.all([watcher.reconcile(), watcher.reconcile()])
      expect(notices).toHaveLength(1)
      expect(notices[0].metadata).toMatchObject({ source: "superagent-agents", childID: "ses_child" })
      // 提醒成功后收尾并淘汰，只发生一次。
      expect(evictCalls.length).toBeLessThanOrEqual(1)
    } finally {
      watcher.stop()
    }
  })

  test("提醒发送失败会归还提醒权：下一拍还能重试", async () => {
    let attempts = 0
    const { deps, notices } = pendingAndExpectedHarness()
    const depsWithFailure = {
      ...deps,
      notifyParent: async (input: any) => {
        attempts += 1
        if (attempts === 1) throw new Error("投递失败")
        notices.push(input)
      },
    }
    const watcher = createStatusWatcher(depsWithFailure)
    try {
      await watcher.register({ ...registerInput, background: true })
      await waitFor(() => watcher.size() === 1)
      watcher.settle("ses_child")
      await new Promise((resolve) => setTimeout(resolve, 30))

      await watcher.reconcile()
      expect(notices).toHaveLength(0)
      await watcher.reconcile()
      expect(notices).toHaveLength(1)
    } finally {
      watcher.stop()
    }
  })
})
