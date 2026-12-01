/**
 * 上下文压缩判重只留一处：`claimContextCompaction` 负责声明的写入、清理与
 * 「是否已压缩过」判定；扫描器不再自己读声明、算下降或清声明。
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import {
  claimContextCompaction,
  createCtxCompactionScanner,
  readContextClaim,
} from "./server"

const NOW = 1_800_000_000_000

const cleanups: string[] = []

function tempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "ctx-claim-"))
  cleanups.push(dir)
  return dir
}

afterEach(() => {
  while (cleanups.length > 0) rmSync(cleanups.pop()!, { recursive: true, force: true })
})

describe("上下文压缩声明（唯一判重点）", () => {
  test("本轮不压缩时只观察下降：长度降 ≥30% 清掉声明，且不新建声明", () => {
    const dir = tempDir()
    expect(claimContextCompaction("ses_child", 350_000, true, dir)).toBe(true)
    expect(readContextClaim("ses_child", dir)).toBe(350_000)

    // compact=false：只观察，不压缩。长度下降 ≥30% 说明 compact 已生效 → 清声明。
    expect(claimContextCompaction("ses_child", 200_000, false, dir)).toBe(false)
    expect(readContextClaim("ses_child", dir)).toBeUndefined()
  })

  test("没有声明且本轮不压缩时不写声明（没超阈的会话不被提前占掉）", () => {
    const dir = tempDir()
    expect(claimContextCompaction("ses_child", 100_000, false, dir)).toBe(false)
    expect(readContextClaim("ses_child", dir)).toBeUndefined()
  })

  test("多实例只压一次：后到的实例拿不到声明", () => {
    const dir = tempDir()
    expect(claimContextCompaction("ses_child", 350_000, true, dir)).toBe(true)
    // 另一个实例（同一会话、同一长度）不能再声明。
    expect(claimContextCompaction("ses_child", 350_000, true, dir)).toBe(false)
    expect(readContextClaim("ses_child", dir)).toBe(350_000)
  })

  test("compact 生效后可以再次压缩", () => {
    const dir = tempDir()
    expect(claimContextCompaction("ses_child", 350_000, true, dir)).toBe(true)
    // 观察到下降 → 清声明。
    expect(claimContextCompaction("ses_child", 200_000, false, dir)).toBe(false)
    // 再次超阈：重新声明并允许压缩。
    expect(claimContextCompaction("ses_child", 320_000, true, dir)).toBe(true)
    expect(readContextClaim("ses_child", dir)).toBe(320_000)
  })
})

describe("扫描器把判重交给 claim", () => {
  test("未超阈也走 claim（compact=false），超阈时 claim 收到 compact=true", async () => {
    const calls: Array<{ sessionID: string; tokens: number; compact: boolean }> = []
    const tokens: Record<string, number> = { ses_child: 299_000 }
    const scanner = createCtxCompactionScanner({
      listSessions: async () => [{ id: "ses_child", time: { busy: NOW - 500 } }],
      resolveRoot: async () => "ses_root",
      rootIsConfigured: async () => true,
      readTokens: async () => tokens.ses_child,
      compactSession: async () => {},
      claim: (sessionID, tokenCount, compact) => {
        calls.push({ sessionID, tokens: tokenCount, compact })
        return false
      },
      log: () => {},
    })

    expect(await scanner.scan()).toBe(0)
    expect(calls).toEqual([{ sessionID: "ses_child", tokens: 299_000, compact: false }])

    // 超过阈值：判重结果为 true 时才压缩。
    tokens.ses_child = 350_000
    calls.length = 0
    const compacts: string[] = []
    const overLimit = createCtxCompactionScanner({
      listSessions: async () => [{ id: "ses_child", time: { busy: NOW - 500 } }],
      resolveRoot: async () => "ses_root",
      rootIsConfigured: async () => true,
      readTokens: async () => tokens.ses_child,
      compactSession: async (sessionID) => {
        compacts.push(sessionID)
      },
      claim: (sessionID, tokenCount, compact) => {
        calls.push({ sessionID, tokens: tokenCount, compact })
        return true
      },
      log: () => {},
    })
    expect(await overLimit.scan()).toBe(1)
    expect(compacts).toEqual(["ses_child"])
    expect(calls).toEqual([{ sessionID: "ses_child", tokens: 350_000, compact: true }])
  })
})
