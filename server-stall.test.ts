/**
 * 停滞升级：连续两次扫描都没有新进展，就不再发探针，
 * 改为上报 root 收口（复用既有 root 通知通道，不新造第二套）。
 *
 * 停滞评估与探针机会解耦：每个扫描 tick 都评估一次，
 * 与本忙碌周期是否探过、是否还会发探针无关。
 */
import { describe, expect, test } from "bun:test"

import { createRootNotifier } from "./server"
import { createCtxProbeScanner, createProbeScanner, STALL_PROBE_LIMIT } from "./server-scanners"

const NOW = 1_800_000_000_000
const ROOT = "ses_root"
const CHILD = "ses_child"

/** 一轮扫描：候选会话的忙碌周期与该轮读到的进展标记（最新消息时间）。 */
type Round = { busy: number; marker?: number }

function busyAt(minutesAgo: number): number {
  return NOW - minutesAgo * 60 * 1000
}

/** 纯逻辑台架：直接驱动探针扫描器，记录探针、上报与日志。 */
function stallHarness(rounds: Round[], options: { readProgressThrows?: boolean; notifyThrows?: boolean } = {}) {
  const sent: string[] = []
  const notices: any[] = []
  const logs: any[] = []
  let index = 0
  const scanner = createProbeScanner({
    listSessions: async () => [{ id: CHILD, busy: rounds[index]?.busy, outcome: null }],
    resolveRoot: async () => ROOT,
    rootIsConfigured: async () => true,
    rootIsEnabled: async () => true,
    sendProbe: async (sessionID) => {
      sent.push(sessionID)
    },
    claim: () => true,
    readProgress: async () => {
      if (options.readProgressThrows) throw new Error("读不到进展")
      return rounds[index]?.marker
    },
    notifyStall: async (input) => {
      if (options.notifyThrows) throw new Error("投递失败")
      notices.push(input)
    },
    log: (record) => {
      logs.push(record)
    },
    now: () => NOW,
  })
  return {
    scanner,
    sent,
    notices,
    logs,
    /** 跑一轮扫描（一个 tick），然后推进到下一轮。 */
    async tick(): Promise<number> {
      const count = await scanner.scan()
      index += 1
      return count
    },
  }
}

describe("停滞升级（纯逻辑）", () => {
  test("忙碌周期不变、连续多个 tick 没有新消息：产生一次停滞上报，期间不重复发探针也不重复上报", async () => {
    const busy = busyAt(40)
    const h = stallHarness([
      { busy, marker: 1000 },
      { busy, marker: 1000 },
      { busy, marker: 1000 },
      { busy, marker: 1000 },
    ])
    // tick 1：建立进展基线，本周期第一次探针照发。
    expect(await h.tick()).toBe(1)
    // tick 2：没有新进展（计数 1），同一忙碌周期不再探针。
    expect(await h.tick()).toBe(0)
    // tick 3：连续第二次没有新进展（计数 2）→ 停滞：不再探针，上报 root 一次。
    expect(await h.tick()).toBe(0)
    // tick 4：仍是停滞，但本轮已上报过 → 不重复上报，也不重复探针。
    expect(await h.tick()).toBe(0)

    expect(h.sent).toHaveLength(1)
    const stalls = h.logs.filter((row) => row.event === "stall-detected")
    expect(stalls).toHaveLength(1)
    expect(stalls[0]!.root).toBe(ROOT)
    expect(stalls[0]!.sessionID).toBe(CHILD)
    expect(stalls[0]!.stallCount).toBe(STALL_PROBE_LIMIT)
    expect(stalls[0]!.lastProgressAt).toBe(1000)

    expect(h.notices).toHaveLength(1)
    expect(h.notices[0]!.sessionID).toBe(ROOT)
    expect(h.notices[0]!.text).toContain("已两次无进展，请收口：交进度与未完成项，再决定续跑、拆分或升级模型")
  })

  test("出现新消息后重新计数：恢复探针语义，再次连续两次无进展才重新上报", async () => {
    const busy = busyAt(40)
    const h = stallHarness([
      { busy, marker: 1000 },
      { busy, marker: 1000 },
      { busy, marker: 1000 },
      { busy: busyAt(39), marker: 2000 },
      { busy: busyAt(39), marker: 2000 },
      { busy: busyAt(39), marker: 2000 },
    ])
    await h.tick()
    await h.tick()
    await h.tick()
    // 新消息：计数清零；新忙碌周期 → 恢复常规探针。
    expect(await h.tick()).toBe(1)
    // 新的第一次无进展（计数 1）。
    expect(await h.tick()).toBe(0)
    // 新的第二次无进展（计数 2）→ 再次升级上报。
    expect(await h.tick()).toBe(0)

    expect(h.sent).toHaveLength(2)
    expect(h.logs.filter((row) => row.event === "stall-detected")).toHaveLength(2)
    expect(h.notices).toHaveLength(2)
  })

  test("读进展异常按有进展处理：不误报停滞，照常发探针", async () => {
    const busy = busyAt(40)
    const h = stallHarness(
      [
        { busy, marker: 1000 },
        { busy, marker: 1000 },
        { busy, marker: 1000 },
      ],
      { readProgressThrows: true },
    )
    await h.tick()
    await h.tick()
    await h.tick()
    expect(h.sent).toHaveLength(1)
    expect(h.logs.filter((row) => row.event === "stall-detected")).toHaveLength(0)
    expect(h.logs.filter((row) => row.event === "stall-progress-failed")).toHaveLength(3)
    expect(h.notices).toHaveLength(0)
  })

  test("root 通知失败只记日志，不影响扫描", async () => {
    const busy = busyAt(40)
    const h = stallHarness(
      [
        { busy, marker: 1000 },
        { busy, marker: 1000 },
        { busy, marker: 1000 },
      ],
      { notifyThrows: true },
    )
    await h.tick()
    await h.tick()
    await expect(h.tick()).resolves.toBe(0)
    expect(h.logs.filter((row) => row.event === "stall-detected")).toHaveLength(1)
    expect(h.logs.filter((row) => row.event === "stall-notify-failed")).toHaveLength(1)
  })

  test("没有进展来源时不判定停滞，探针语义与升级前一致", async () => {
    const sent: string[] = []
    const logs: any[] = []
    let index = 0
    const rounds: Round[] = [
      { busy: busyAt(40) },
      { busy: busyAt(39) },
      { busy: busyAt(38) },
    ]
    const scanner = createProbeScanner({
      listSessions: async () => [{ id: CHILD, busy: rounds[index]?.busy, outcome: null }],
      resolveRoot: async () => ROOT,
      rootIsConfigured: async () => true,
      rootIsEnabled: async () => true,
      sendProbe: async (sessionID) => {
        sent.push(sessionID)
      },
      claim: () => true,
      log: (record) => {
        logs.push(record)
      },
      now: () => NOW,
    })
    expect(await scanner.scan()).toBe(1)
    index += 1
    expect(await scanner.scan()).toBe(1)
    index += 1
    expect(await scanner.scan()).toBe(1)
    expect(sent).toHaveLength(3)
    expect(logs.filter((row) => row.event === "stall-detected")).toHaveLength(0)
  })
})

describe("root 通知通道（停滞上报复用）", () => {
  test("steer 投递失败时降级重试不带 delivery", async () => {
    const calls: any[] = []
    const ctx = {
      session: {
        async synthetic(input: any) {
          calls.push(input)
          if (input.delivery) throw new Error("老宿主不认 delivery")
          return { id: "msg_syn" }
        },
      },
    }
    const logs: any[] = []
    const notify = createRootNotifier(ctx, (record) => {
      logs.push(record)
    })
    await notify({ sessionID: ROOT, text: "停滞", description: "子代理停滞" })
    expect(calls).toHaveLength(2)
    expect(calls[0]!.delivery).toBe("steer")
    expect(calls[1]!.delivery).toBeUndefined()
    expect(logs.some((row) => row.event === "status-notify-steer-fallback")).toBe(true)
  })
})

describe("停滞升级（真实接线）", () => {
  function ctxHarness() {
    const sessions = new Map<string, any>([
      [ROOT, { id: ROOT, title: "root" }],
      [CHILD, { id: CHILD, parentID: ROOT, time: { created: busyAt(40), busy: busyAt(40) } }],
    ])
    const messages = new Map<string, any[]>([[CHILD, [{ id: "msg_1", time: { created: 1000 } }]]])
    const prompts: any[] = []
    const synthetics: any[] = []
    const ctx = {
      session: {
        async get({ sessionID }: { sessionID: string }) {
          return sessions.get(sessionID)
        },
        async list() {
          return { data: [...sessions.values()] }
        },
        async prompt(input: any) {
          prompts.push(input)
          return { id: "msg_prompt" }
        },
        async context({ sessionID }: { sessionID: string }) {
          return messages.get(sessionID) ?? []
        },
        async synthetic(input: any) {
          synthetics.push(input)
          return { id: "msg_syn" }
        },
        instructions: {
          entry: {
            async list({ sessionID }: { sessionID: string }) {
              return sessionID === ROOT ? [{ key: "superagent.max-subagents", value: 5 }] : []
            },
          },
        },
      },
    }
    return {
      ctx,
      prompts,
      synthetics,
      sessions,
      messages,
      /** 推进一轮：新的忙碌周期 + 可选的进展标记。 */
      next(busy: number, marker: number) {
        const child = sessions.get(CHILD)
        child.time = { ...child.time, busy }
        messages.set(CHILD, [{ id: "msg_1", time: { created: marker } }])
      },
    }
  }

  test("同一忙碌周期连续扫描：停滞上报走既有 root 通知通道（session.synthetic + steer）", async () => {
    const h = ctxHarness()
    const scanner = createCtxProbeScanner(h.ctx, {
      now: () => NOW,
      claim: () => true,
      log: () => {},
      notifyStall: createRootNotifier(h.ctx),
    })
    // 第一拍：发探针。
    expect(await scanner.scan()).toBe(1)
    // 第二拍：没有新消息，计数 1，不重复探针。
    expect(await scanner.scan()).toBe(0)
    // 第三拍：连续第二次没有新消息 → 停滞，上报 root。
    expect(await scanner.scan()).toBe(0)

    expect(h.prompts).toHaveLength(1)
    expect(h.synthetics).toHaveLength(1)
    expect(h.synthetics[0]!.sessionID).toBe(ROOT)
    expect(h.synthetics[0]!.delivery).toBe("steer")
    expect(h.synthetics[0]!.text).toContain("已两次无进展，请收口：交进度与未完成项，再决定续跑、拆分或升级模型")
  })
})
