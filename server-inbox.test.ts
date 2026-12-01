/**
 * 收件箱（子代理 → Superagent，不结束回合）：
 * 增量读取、question/blocked 转发、progress 只记日志、限频与截断、坏行容错。
 */
import { afterEach, describe, expect, test } from "bun:test"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import plugin, { createInboxScanner, formatInboxNotice, parseInboxEntry } from "./server"
import { inboxDir } from "./server-state"

const cleanups: string[] = []

function tempState() {
  const dir = mkdtempSync(path.join(tmpdir(), "superagent-inbox-"))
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

/** 收件箱扫描器的测试台：目录、日志与转发记录都在内存里。 */
function harness(options: { rateLimit?: number; rateWindowMs?: number } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "superagent-inbox-dir-"))
  cleanups.push(dir)
  mkdirSync(dir, { recursive: true })
  const writes: Array<Record<string, unknown>> = []
  const delivered: Array<{ childID: string; kind: string; text: string }> = []
  let offsets: Record<string, number> = {}
  let now = 1_000_000
  const scanner = createInboxScanner({
    dir,
    log: (record) => writes.push(record),
    readOffsets: () => ({ ...offsets }),
    writeOffsets: (value) => {
      offsets = { ...value }
    },
    deliver: (input) => {
      delivered.push(input)
    },
    now: () => now,
    ...options,
  })
  const append = (childID: string, entry: Record<string, unknown>) => {
    appendFileSync(path.join(dir, `${childID}.jsonl`), JSON.stringify(entry) + "\n")
  }
  const appendRaw = (childID: string, text: string) => {
    appendFileSync(path.join(dir, `${childID}.jsonl`), text)
  }
  const events = () => writes.map((record) => record.event)
  return { scanner, writes, delivered, append, appendRaw, events, dir, advance: (ms: number) => { now += ms } }
}

describe("多实例共享同一收件箱", () => {
  test("两个 scanner 并发扫描：每行只处理一次，offset 落在文件字节数", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "superagent-inbox-shared-"))
    cleanups.push(dir)
    // 共享的 offset 存储：两个 scanner 读写同一份（等价于落盘的 inbox-offsets.json）。
    const store: { offsets: Record<string, number> } = { offsets: {} }
    const readOffsets = () => ({ ...store.offsets })
    const writeOffsets = (value: Record<string, number>) => {
      store.offsets = { ...value }
    }
    const content =
      JSON.stringify({ kind: "progress", text: "推进中" }) + "\n" +
      JSON.stringify({ kind: "question", text: "要问的事" }) + "\n"
    const file = path.join(dir, "ses_c1.jsonl")
    writeFileSync(file, content)
    const size = Buffer.byteLength(content, "utf8")

    const delivered: Array<{ label: string; childID: string; kind: string }> = []
    const progressLogs: Array<Record<string, unknown>> = []
    // 投递人为挂起：模拟第一个实例正卡在 deliver 上时第二个实例开始扫描。
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const makeScanner = (label: string) =>
      createInboxScanner({
        dir,
        log: (record) => {
          if (record.event === "inbox-progress") progressLogs.push(record)
        },
        readOffsets,
        writeOffsets,
        deliver: async (input) => {
          delivered.push({ label, childID: input.childID, kind: input.kind })
          await gate
        },
      })

    const first = makeScanner("A")
    const second = makeScanner("B")
    const scans = Promise.all([first.scan(), second.scan()])
    await new Promise((resolve) => setTimeout(resolve, 30))
    release?.()
    await scans

    // 同一行只被一个实例消费：deliver 总数 1（只有 question 走投递），progress 只记一次日志。
    expect(delivered).toHaveLength(1)
    expect(delivered[0].kind).toBe("question")
    expect(progressLogs).toHaveLength(1)
    // offset 落在文件字节数：整段已被消费，不会再读。
    expect(store.offsets["ses_c1"]).toBe(size)
  })

  test("新实例（模拟 reload）接着旧实例的 offset 读，不重复投递", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "superagent-inbox-reload-"))
    cleanups.push(dir)
    const store: { offsets: Record<string, number> } = { offsets: {} }
    const readOffsets = () => ({ ...store.offsets })
    const writeOffsets = (value: Record<string, number>) => {
      store.offsets = { ...value }
    }
    const delivered: string[] = []
    writeFileSync(path.join(dir, "ses_c1.jsonl"), JSON.stringify({ kind: "question", text: "要问的事" }) + "\n")

    const old = createInboxScanner({
      dir,
      log: () => {},
      readOffsets,
      writeOffsets,
      deliver: async (input) => {
        delivered.push(input.text)
      },
    })
    expect(await old.scan()).toBe(1)
    expect(delivered).toHaveLength(1)

    // reload：新建实例，读同一份 offset 文件。
    const fresh = createInboxScanner({
      dir,
      log: () => {},
      readOffsets,
      writeOffsets,
      deliver: async (input) => {
        delivered.push(input.text)
      },
    })
    expect(await fresh.scan()).toBe(0)
    expect(delivered).toHaveLength(1)
  })
})

describe("收件箱行解析", () => {
  test("三种 kind 都认；坏 JSON 与未知 kind 返回 undefined", () => {
    expect(parseInboxEntry('{"at":"2026-01-01T00:00:00Z","kind":"progress","text":"推进"}')).toEqual({
      at: "2026-01-01T00:00:00Z",
      kind: "progress",
      text: "推进",
    })
    expect(parseInboxEntry('{"kind":"question","text":"?"}')?.kind).toBe("question")
    expect(parseInboxEntry('{"kind":"blocked","text":"卡住"}')?.kind).toBe("blocked")
    expect(parseInboxEntry("不是 JSON")).toBeUndefined()
    expect(parseInboxEntry('{"kind":"other","text":"x"}')).toBeUndefined()
    expect(parseInboxEntry('{"kind":"question"}')?.text).toBe("")
  })

  test("求助正文带子会话 ID 与摘要", () => {
    expect(formatInboxNotice({ childID: "ses_c1", kind: "question", text: "用哪个接口" })).toBe(
      "[superagent] 子代理 ses_c1 请求裁决：用哪个接口",
    )
    expect(formatInboxNotice({ childID: "ses_c1", kind: "blocked", text: "缺依赖" })).toBe(
      "[superagent] 子代理 ses_c1 报告阻塞：缺依赖",
    )
  })
})

describe("收件箱增量读取", () => {
  test("只处理新行：已读的行不再重复处理", async () => {
    const h = harness()
    h.append("ses_c1", { at: "2026-01-01T00:00:00Z", kind: "question", text: "第一问" })
    expect(await h.scanner.scan()).toBe(1)
    expect(h.delivered).toHaveLength(1)

    // 没有新内容：不再产生任何提示。
    expect(await h.scanner.scan()).toBe(0)
    expect(h.delivered).toHaveLength(1)

    h.append("ses_c1", { at: "2026-01-01T00:01:00Z", kind: "question", text: "第二问" })
    expect(await h.scanner.scan()).toBe(1)
    expect(h.delivered).toHaveLength(2)
    expect(h.delivered[1].text).toBe("第二问")
  })

  test("question/blocked 转发，progress 只记日志不打扰 root", async () => {
    const h = harness()
    h.append("ses_c1", { kind: "progress", text: "改到第三步" })
    h.append("ses_c1", { kind: "question", text: "要不要改签名" })
    h.append("ses_c1", { kind: "blocked", text: "缺上游数据" })
    expect(await h.scanner.scan()).toBe(3)
    expect(h.delivered.map((item) => item.kind)).toEqual(["question", "blocked"])
    expect(h.delivered[0].text).toBe("要不要改签名")
    expect(h.events().filter((event) => event === "inbox-progress")).toHaveLength(1)
  })

  test("坏行只记日志，不抛错，后面的好行照常处理", async () => {
    const h = harness()
    h.appendRaw("ses_c1", "这一行不是 JSON\n")
    h.appendRaw("ses_c1", '{"kind":"unknown","text":"x"}\n')
    h.append("ses_c1", { kind: "question", text: "还能问吗" })
    await expect(h.scanner.scan()).resolves.toBe(1)
    expect(h.events().filter((event) => event === "inbox-parse-failed")).toHaveLength(2)
    expect(h.delivered).toHaveLength(1)
    expect(h.delivered[0].text).toBe("还能问吗")
  })

  test("写到一半的行不处理，等补齐换行再读", async () => {
    const h = harness()
    h.appendRaw("ses_c1", '{"kind":"question","text":"半行')
    expect(await h.scanner.scan()).toBe(0)
    expect(h.delivered).toHaveLength(0)
    h.appendRaw("ses_c1", "补齐了\"}\n")
    expect(await h.scanner.scan()).toBe(1)
    expect(h.delivered).toHaveLength(1)
  })

  test("子会话失效后收件箱文件仍可读，文件不会被删", async () => {
    const h = harness()
    // 会话 ID 在宿主里已经不存在（这里没有对应会话）。
    h.append("ses_gone", { kind: "question", text: "还有人吗" })
    expect(await h.scanner.scan()).toBe(1)
    expect(h.delivered).toHaveLength(1)
    expect(h.delivered[0].childID).toBe("ses_gone")
    // 文件仍在：消息不会被清掉。
    expect(existsSync(path.join(h.dir, "ses_gone.jsonl"))).toBe(true)
  })

  test("限频：每子会话每分钟最多 5 条，超出记 inbox-rate-limited", async () => {
    const h = harness()
    for (let index = 0; index < 7; index += 1) {
      h.append("ses_c1", { kind: "question", text: `问 ${index}` })
    }
    expect(await h.scanner.scan()).toBe(5)
    expect(h.delivered).toHaveLength(5)
    expect(h.events().filter((event) => event === "inbox-rate-limited")).toHaveLength(2)

    // 窗口过后恢复额度。
    h.advance(61_000)
    h.append("ses_c1", { kind: "question", text: "下一分钟再问" })
    expect(await h.scanner.scan()).toBe(1)
    expect(h.delivered).toHaveLength(6)
  })

  test("截断：单条正文最多 500 字符", async () => {
    const h = harness()
    h.append("ses_c1", { kind: "question", text: "长".repeat(2000) })
    await h.scanner.scan()
    expect(h.delivered).toHaveLength(1)
    expect(h.delivered[0].text.length).toBe(500)
  })

  test("不同子会话各自计限频", async () => {
    const h = harness({ rateLimit: 1 })
    h.append("ses_c1", { kind: "question", text: "一" })
    h.append("ses_c2", { kind: "question", text: "二" })
    expect(await h.scanner.scan()).toBe(2)
    expect(h.delivered).toHaveLength(2)
  })

  test("收件箱目录不存在时不报错", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "superagent-inbox-empty-"))
    cleanups.push(dir)
    const scanner = createInboxScanner({
      dir: path.join(dir, "missing"),
      log: () => {},
      deliver: () => {},
    })
    expect(await scanner.scan()).toBe(0)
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

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("等待超时")
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

describe("收件箱接线（真实 setup + 假 ctx）", () => {
  test("question 走 root 通知通道转给 root 会话", async () => {
    const stateDir = tempState()
    const sessions = new Map<string, any>([
      ["ses_root", { id: "ses_root" }],
      ["ses_child", { id: "ses_child", parentID: "ses_root" }],
    ])
    // 收件箱文件在 setup 之前就写好：setup 会立刻扫一次。
    mkdirSync(inboxDir(), { recursive: true })
    writeFileSync(
      path.join(inboxDir(), "ses_child.jsonl"),
      JSON.stringify({ at: "2026-01-01T00:00:00Z", kind: "question", text: "接口选哪个" }) + "\n",
    )
    const h = fakeCtx(sessions)
    const dispose = await (plugin as any).setup(h.ctx)
    try {
      await waitFor(() => h.synthetics.length === 1)
      const notice = h.synthetics[0]
      expect(notice.sessionID).toBe("ses_root")
      expect(notice.text).toContain("ses_child")
      expect(notice.text).toContain("接口选哪个")
      expect(notice.metadata).toMatchObject({ source: "superagent-agents", childID: "ses_child", state: "question" })
      expect(stateDir).toBeTruthy()
    } finally {
      await dispose?.()
    }
  })

  test("子会话失效：解析不到 root 时只记日志，不抛错", async () => {
    tempState()
    mkdirSync(inboxDir(), { recursive: true })
    writeFileSync(
      path.join(inboxDir(), "ses_orphan.jsonl"),
      JSON.stringify({ kind: "question", text: "找不到我爹" }) + "\n",
    )
    const sessions = new Map<string, any>([["ses_root", { id: "ses_root" }]])
    const h = fakeCtx(sessions)
    const dispose = await (plugin as any).setup(h.ctx)
    try {
      await waitFor(async () => {
        const log = await Bun.file(path.join(process.env.SUPERAGENT_STATE_DIR!, "hook.log")).text()
        return log.includes("inbox-")
      })
      expect(h.synthetics).toEqual([])
    } finally {
      await dispose?.()
    }
  })
})
