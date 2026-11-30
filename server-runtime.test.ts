/**
 * setup 运行指纹：核对这次实际加载的是哪个副本、什么版本。
 *
 * 覆盖三件事：
 * 1. 指纹本身给出加载目录与 package.json 版本；
 * 2. 版本读不到时写 unknown，不抛错；
 * 3. 真实 setup 后 hook.log 里的 `setup` 事件带上指纹。
 */
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

import plugin, { readEntryMtime, readPackageVersion, runtimeFingerprint } from "./server"

const cleanups: string[] = []

function tempState() {
  const dir = mkdtempSync(path.join(tmpdir(), "superagent-runtime-"))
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

function readJsonl(file: string): any[] {
  try {
    return readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

/** 最小假 ctx：只提供 setup 走到的那些宿主能力。 */
function fakeCtx() {
  const synthetics: any[] = []
  const prompts: any[] = []
  let closed = false
  let notify: (() => void) | undefined
  const iterable = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (closed) return
        await new Promise<void>((resolve) => {
          notify = resolve
        })
        notify = undefined
      }
    },
  }
  const ctx = {
    tool: {
      hook: async () => ({ dispose() {} }),
      transform: async (callback: any) => {
        callback({ get: () => undefined, update: () => {} })
        return { dispose() {} }
      },
    },
    event: { subscribe: () => iterable },
    session: {
      hook: async () => ({ dispose() {} }),
      async get({ sessionID }: { sessionID: string }) {
        return { id: sessionID }
      },
      async list() {
        return { data: [] }
      },
      async create() {
        return { id: "ses_created" }
      },
      async update() {},
      async prompt(input: any) {
        prompts.push(input)
        return { id: "msg_1" }
      },
      async context() {
        return []
      },
      async synthetic(input: any) {
        synthetics.push(input)
        return { id: "msg_syn" }
      },
      async remove() {},
      async switchModel() {},
      instructions: {
        entry: {
          async list() {
            return []
          },
          async put() {},
          async remove() {},
        },
      },
    },
  }
  return {
    ctx,
    prompts,
    synthetics,
    close: () => {
      closed = true
      notify?.()
      notify = undefined
    },
  }
}

describe("运行指纹", () => {
  test("给出实际加载目录与 package.json 版本", () => {
    const pkg = JSON.parse(readFileSync(path.join(import.meta.dir, "package.json"), "utf8"))
    const fingerprint = runtimeFingerprint()
    expect(fingerprint.dir).toBe(import.meta.dir)
    expect(fingerprint.version).toBe(pkg.version)
  })

  test("目录里没有 package.json 时版本写 unknown，不抛错", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "superagent-runtime-empty-"))
    cleanups.push(dir)
    expect(readPackageVersion(dir)).toBe("unknown")
  })

  test("目录不存在时版本写 unknown，不抛错", () => {
    expect(readPackageVersion(path.join(tmpdir(), "superagent-runtime-missing-does-not-exist"))).toBe("unknown")
  })

  test("入口文件 mtime 给出副本新旧；读不到写 unknown", () => {
    const fingerprint = runtimeFingerprint()
    expect(fingerprint.entryMtime).not.toBe("unknown")
    const dir = mkdtempSync(path.join(tmpdir(), "superagent-runtime-empty-"))
    cleanups.push(dir)
    expect(readEntryMtime(dir)).toBe("unknown")
  })

  test("setup 事件带上运行目录与版本", async () => {
    tempState()
    const h = fakeCtx()
    const dispose = await (plugin as any).setup(h.ctx)
    const rows = readJsonl(process.env.SUPERAGENT_HOOK_LOG!)
    const setup = rows.find((row) => row.event === "setup")
    expect(setup).toBeTruthy()
    expect(setup.runtime.dir).toBe(import.meta.dir)
    const pkg = JSON.parse(readFileSync(path.join(import.meta.dir, "package.json"), "utf8"))
    expect(setup.runtime.version).toBe(pkg.version)
    expect(setup.runtime.entryMtime).not.toBe("unknown")
    await dispose()
    h.close()
  })
})
