/** @jsxImportSource @opentui/solid */
import { expect, test, mock } from "bun:test"
import { RGBA } from "@opentui/core"
import { testRender } from "@opentui/solid"
import { createStore, produce } from "solid-js/store"
import { createSignal } from "solid-js"
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

mock.module("@opencode/plugin/tui", () => ({ Plugin: { define: (value: unknown) => value } }))
const { SidebarAgents } = await import("./index")
const { sameModel } = await import("./model-policy")
// 服务端派工注入用的是同一份补档实现（server-default-model.ts 再导出共享模块）。
const { withLowThinkingVariant } = await import("./server-default-model")

const color = (value: number) => RGBA.fromInts(value, value, value)

function theme() {
  const tokens = {
    text: {
      base: color(255),
      muted: color(128),
      formfield: { focused: color(240), selected: color(200) },
      action: { primary: { focused: color(10) } },
      feedback: { warning: { base: color(255) } },
    },
    background: {
      action: { primary: { focused: color(250) } },
      formfield: { focused: color(40) },
    },
    hue: { accent: { 200: color(157) } },
    surface: () => tokens,
  }
  return tokens as never
}

type Session = {
  id: string
  parentID?: string
  title?: string
  agent?: string
  model?: { providerID: string; id: string; variant?: string }
  metadata?: Record<string, unknown>
  outcome?: "succeeded" | "failed" | "interrupted"
  time?: { created: number; updated: number; archived?: number; busy?: number; idle?: number }
}

const rootModel = { providerID: "p", id: "root" }
const flash = { providerID: "p", id: "flash" }
const nextModel = { providerID: "p", id: "root-next" }
const kimiHigh = { providerID: "kimi", id: "k3.1-pro", variant: "high" }
const kimi = { providerID: "kimi", id: "k3.1-pro" }
const qoder = { providerID: "qoder", id: "qwen3-8-flash" }
const qoderNext = { providerID: "qoder", id: "qwen3-8-max" }
/** Server 为显式 `input.model` 调用写入的委派标记。 */
const delegated = (model: { providerID: string; id: string; variant?: string }) => ({
  "superagent.model-delegation": { model, at: 1, source: "explicit-subagent-model" },
})
const models = [
  { ...rootModel, name: "Root Model" },
  { ...flash, name: "Flash" },
  { ...nextModel, name: "Root Next" },
]

function harness(options?: {
  sessions?: Session[]
  instructions?: Record<string, unknown>
  policies?: Record<string, "auto" | "inherit" | "fixed">
  maxSubagents?: number
  defaultPolicy?: "auto" | "inherit" | "fixed"
  defaultModel?: { providerID: string; id: string; variant?: string }
  defaultSetAt?: number
  keptSubagents?: Record<string, boolean>
  selections?: unknown[]
  failSwitchFor?: string
  /** Session id → milliseconds the model switch should take. */
  switchDelayFor?: Record<string, number>
  /** Extra roots besides `root`; each gets its own settings entry and collab switch. */
  rootIDs?: string[]
  /** 模型目录；默认用文件顶部的 models。 */
  catalog?: Array<{ providerID: string; id: string; name?: string; variants?: Array<{ id: string }> }>
}) {
  const rootIDs = ["root", ...(options?.rootIDs ?? [])]
  // 每个夹具复制一份会话：switchModel 会改写会话模型，共享数组会让后续用例
  // 从「已经切到目标模型」的状态起步。
  const sessions: Session[] = (
    options?.sessions ?? [
      { id: "root", title: "root", agent: "build", model: rootModel, time: { created: 1, updated: 500 } },
      {
        id: "worker",
        parentID: "root",
        title: "实现接口",
        agent: "executor",
        model: flash,
        time: { created: 2, updated: 400 },
      },
    ]
  ).map((item) => structuredClone(item))
  const byId = new Map(sessions.map((item) => [item.id, item]))
  const rootOf = (sessionID: string) => {
    let current = byId.get(sessionID)
    const seen = new Set<string>()
    while (current?.parentID && !seen.has(current.id)) {
      seen.add(current.id)
      current = byId.get(current.parentID)
    }
    return current?.id ?? sessionID
  }
  const family = (id: string) => sessions.filter((item) => rootOf(item.id) === id).map((item) => item.id)
  const entryState: Record<string, Record<string, unknown>> = Object.fromEntries(
    rootIDs.map((id) => [
      id,
      {
        "superagent.collab-enabled": "true",
        ...(id === "root" ? (options?.instructions ?? {}) : {}),
      },
    ]),
  )
  const rootSettings = (id: string) => ({
    policies: id === "root" ? (options?.policies ?? {}) : {},
    defaultPolicy: options?.defaultPolicy ?? "inherit",
    defaultModel: options?.defaultModel,
    defaultSetAt: options?.defaultSetAt,
    maxSubagents: options?.maxSubagents ?? 5,
    expanded: {},
    initialized: { [id]: true },
    keptSubagents: id === "root" ? (options?.keptSubagents ?? {}) : {},
    assignmentPrompt: "",
    oversight: { pins: { models: {}, sessions: {} }, capabilityOverrides: {}, history: {}, lastResolved: {} },
  })
  const [settings, updateSettings] = createStore<any>({
    version: 2,
    autoModels: [],
    roots: Object.fromEntries(rootIDs.map((id) => [id, rootSettings(id)])),
  })
  const puts: Array<{ sessionID: string; key: string; value: unknown }> = []
  const removes: string[] = []
  const removedSessions: string[] = []
  const createdSessions: any[] = []
  const sentPrompts: Array<{ sessionID: string; text: string; delivery?: string }> = []
  const switched: Array<{ sessionID: string; model: { providerID: string; id: string; variant?: string } }> = []
  const calls: string[] = []
  const selections = options?.selections ?? []
  const toasts: string[] = []
  const confirms: Array<{ title: string; message: string }> = []
  // The host exposes the root model through `ui.model.current()`; changing it is
  // how the root session switches models at runtime.
  const [selected, setSelected] = createSignal<{ providerID: string; modelID: string; variant?: string }>()
  const context = {
    theme: theme(),
    storage: {
      store: () => [
        settings,
        async (mutation: (draft: any) => void) => {
          updateSettings(produce(mutation))
        },
      ],
    },
    data: {
      session: {
        root: rootOf,
        get: (id: string) => byId.get(id),
        list: () => sessions,
        family,
        status: (id: string) => (byId.get(id)?.time?.busy ? "running" : "idle"),
        message: { list: () => [] },
      },
      location: { model: { list: () => options?.catalog ?? models }, provider: { list: () => [] } },
    },
    client: {
      experimental: {
        session: {
          instructions: {
            entry: {
              list: async ({ sessionID }: { sessionID: string }) =>
                Object.entries(entryState[sessionID] ?? {}).map(([key, value]) => ({ key, value })),
              put: async ({ sessionID, key, value }: { sessionID: string; key: string; value: unknown }) => {
                puts.push({ sessionID, key, value })
                entryState[sessionID] = { ...(entryState[sessionID] ?? {}), [key]: value }
              },
              remove: async ({ sessionID, key }: { sessionID: string; key: string }) => {
                removes.push(`${sessionID}:${key}`)
                if (entryState[sessionID]) delete entryState[sessionID][key]
              },
            },
          },
        },
      },
      session: {
        switchModel: async (input: { sessionID: string; model: any }) => {
          calls.push(`switch:${input.sessionID}`)
          const delay = options?.switchDelayFor?.[input.sessionID]
          if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
          if (options?.failSwitchFor === input.sessionID) throw new Error("模型不可用")
          switched.push(input)
          // 真实宿主切换后会话模型跟着变，后续批次据此判断是否已是目标。
          const item = byId.get(input.sessionID)
          if (item) item.model = input.model
        },
        compact: async () => {},
        create: async (input: any) => {
          createdSessions.push(input)
          return { id: "created", ...input }
        },
        prompt: async (input: { sessionID: string; text: string; delivery?: string }) => {
          calls.push(`prompt:${input.sessionID}`)
          sentPrompts.push(input)
        },
        interrupt: async ({ sessionID }: { sessionID: string }) => {
          calls.push(`interrupt:${sessionID}`)
          const item = byId.get(sessionID)
          if (item?.time) item.time.busy = undefined
        },
        remove: async ({ sessionID }: { sessionID: string }) => {
          calls.push(`remove:${sessionID}`)
          removedSessions.push(sessionID)
        },
      },
    },
    keymap: { layer: () => {} },
    ui: {
      model: {
        current: () => {
          const value = selected()
          return value ? { providerID: value.providerID, modelID: value.modelID, variant: value.variant } : undefined
        },
        select: undefined,
      },
      dialog: {
        alert: async () => {},
        clear: () => {},
        confirm: async (input: { title: string; message: string }) => {
          confirms.push(input)
          return true
        },
        prompt: async () => undefined,
        select: async () => selections.shift(),
        show: () => {},
      },
      router: { navigate: () => {} },
      toast: {
        show: ({ message }: { message: string }) => {
          toasts.push(message)
        },
      },
    },
  }
  /** The root session switches its model at runtime. */
  const setRootModel = (model: { providerID: string; id: string; variant?: string }) =>
    setSelected({ providerID: model.providerID, modelID: model.id, variant: model.variant })
  /** The user changes the root-scoped default model. */
  const setDefaultModel = (model: { providerID: string; id: string; variant?: string }, rootID = "root") =>
    updateSettings(
      produce((draft: any) => {
        draft.roots[rootID].defaultPolicy = "fixed"
        draft.roots[rootID].defaultModel = model
        draft.roots[rootID].defaultSetAt = Date.now()
      }),
    )
  const [currentSession, setSession] = createSignal("root")
  return {
    context,
    entryState,
    settings,
    puts,
    removes,
    removedSessions,
    createdSessions,
    sentPrompts,
    switched,
    calls,
    toasts,
    confirms,
    setRootModel,
    setDefaultModel,
    currentSession,
    setSession,
  }
}

async function render(options?: Parameters<typeof harness>[0]) {
  const h = harness(options)
  const preferencePath = path.join(mkdtempSync(path.join(tmpdir(), "default-model-")), "model.json")
  const app = await testRender(
    () => (
      <SidebarAgents
        context={h.context as never}
        sessionID={h.currentSession()}
        preferencePath={preferencePath}
        criticDir={path.join(tmpdir(), "default-model-critic-empty")}
      />
    ),
    { width: 100, height: 28 },
  )
  app.renderer.start()
  return { app, ...h }
}

const threeChildren = [
  { id: "root", title: "root", agent: "build", model: rootModel, time: { created: 1, updated: 500 } },
  { id: "a", parentID: "root", title: "甲", agent: "executor", model: flash, time: { created: 2, updated: 400 } },
  { id: "b", parentID: "root", title: "乙", agent: "executor", model: flash, time: { created: 3, updated: 300 } },
]

test("sameModel 将缺省 variant 与字面 default 视为等价", () => {
  const withoutVariant = { providerID: "p", id: "root" }
  const defaultVariant = { ...withoutVariant, variant: "default" }
  expect(sameModel(withoutVariant, defaultVariant)).toBe(true)
  expect(sameModel(defaultVariant, withoutVariant)).toBe(true)
  expect(sameModel(defaultVariant, { ...withoutVariant, variant: "high" })).toBe(false)
})

test("首次挂载不批量改旧会话", async () => {
  const h = await render({ sessions: threeChildren, defaultPolicy: "inherit" })
  try {
    await h.app.flush()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(h.switched.length).toBe(0)
  } finally {
    h.app.renderer.destroy()
  }
})

test("fixed 默认在首次挂载时不批量改旧会话", async () => {
  const h = await render({
    sessions: threeChildren,
    defaultPolicy: "fixed",
    defaultModel: rootModel,
    defaultSetAt: 1000,
  })
  try {
    await h.app.flush()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(h.switched.length).toBe(0)
  } finally {
    h.app.renderer.destroy()
  }
})

test("inherit 在 root 后续变更时同步所有普通子代理", async () => {
  const h = await render({ sessions: threeChildren, defaultPolicy: "inherit" })
  try {
    await h.app.flush()
    expect(h.switched.length).toBe(0)
    h.setRootModel(nextModel)
    await h.app.waitFor(() => h.switched.length >= 2)
    expect(h.switched.map((item) => item.sessionID).sort()).toEqual(["a", "b"])
    expect(h.switched[0]!.model).toEqual(nextModel)
  } finally {
    h.app.renderer.destroy()
  }
})

test("auto 策略子代理也随默认批量切换", async () => {
  const h = await render({
    sessions: [
      { id: "root", title: "root", agent: "build", model: rootModel, time: { created: 1, updated: 500 } },
      { id: "auto", parentID: "root", title: "自动", agent: "executor", model: flash, time: { created: 2, updated: 400 } },
      { id: "free", parentID: "root", title: "普通", agent: "executor", model: flash, time: { created: 3, updated: 300 } },
    ],
    policies: { auto: "auto" },
    defaultPolicy: "inherit",
  })
  try {
    await h.app.flush()
    h.setRootModel(nextModel)
    await h.app.waitFor(() => h.switched.length >= 2)
    expect(h.switched.map((item) => item.sessionID).sort()).toEqual(["auto", "free"])
  } finally {
    h.app.renderer.destroy()
  }
})

test("fixed 只在用户真正变更目标时批量修改", async () => {
  const h = await render({
    sessions: threeChildren,
    defaultPolicy: "fixed",
    defaultModel: flash,
    defaultSetAt: 1000,
  })
  try {
    await h.app.flush()
    expect(h.switched.length).toBe(0)
    h.setDefaultModel(nextModel)
    await h.app.waitFor(() => h.switched.length >= 2)
    expect(h.switched.map((item) => item.sessionID).sort()).toEqual(["a", "b"])
    // The same target again is not a user change: no second batch.
    h.setDefaultModel(nextModel)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(h.switched.length).toBe(2)
  } finally {
    h.app.renderer.destroy()
  }
})

test("批量切换保留 variant", async () => {
  const h = await render({
    sessions: threeChildren,
    defaultPolicy: "fixed",
    defaultModel: flash,
    defaultSetAt: 1000,
  })
  try {
    await h.app.flush()
    h.setDefaultModel({ providerID: "p", id: "root", variant: "high" })
    await h.app.waitFor(() => h.switched.length >= 2)
    expect(h.switched[0]!.model).toEqual({ providerID: "p", id: "root", variant: "high" })
  } finally {
    h.app.renderer.destroy()
  }
})

test("受保护子代理也随默认同步切换（保护只防淘汰）", async () => {
  const h = await render({
    sessions: threeChildren,
    defaultPolicy: "fixed",
    defaultModel: flash,
    defaultSetAt: 1000,
    keptSubagents: { a: true },
  })
  try {
    await h.app.flush()
    h.setDefaultModel(nextModel)
    await h.app.waitFor(() => h.switched.length >= 2)
    expect(h.switched.map((item) => item.sessionID).sort()).toEqual(["a", "b"])
  } finally {
    h.app.renderer.destroy()
  }
})

test("默认同步到 root 同模型不受旗舰上限影响", async () => {
  const h = await render({
    sessions: [
      { id: "root", title: "root", agent: "build", model: rootModel, time: { created: 1, updated: 500 } },
      {
        id: "flag",
        parentID: "root",
        title: "旗舰",
        agent: "executor",
        model: rootModel,
        metadata: { "superagent.flagship": { model: rootModel, at: 1, source: "explicit-subagent-delegation" } },
        time: { created: 2, updated: 400 },
      },
      { id: "a", parentID: "root", title: "甲", agent: "executor", model: flash, time: { created: 3, updated: 300 } },
      { id: "b", parentID: "root", title: "乙", agent: "executor", model: flash, time: { created: 4, updated: 200 } },
    ],
    instructions: { "superagent.max-flagship-subagents": 3 },
    defaultPolicy: "fixed",
    defaultModel: flash,
    defaultSetAt: 1000,
  })
  try {
    await h.app.flush()
    h.setDefaultModel(rootModel)
    await h.app.waitFor(() => h.switched.length >= 1)
    expect(h.toasts.some((message) => message.includes("超过上限"))).toBe(false)
    // The already flagship child stays on the same model; only the others switch.
    expect(h.switched.map((item) => item.sessionID).sort()).toEqual(["a", "b"])
  } finally {
    h.app.renderer.destroy()
  }
})

test("默认批量同步不因目标与 root 同模型被拒绝", async () => {
  const h = await render({
    sessions: threeChildren,
    instructions: { "superagent.max-flagship-subagents": 1 },
    maxSubagents: 5,
    policies: { a: "inherit", b: "inherit" },
    defaultPolicy: "fixed",
    defaultModel: flash,
    defaultSetAt: 1000,
  })
  try {
    await h.app.flush()
    h.setDefaultModel(rootModel)
    await h.app.waitFor(() => h.switched.length >= 2)
    // 默认批量同步不是显式旗舰委派：即使目标与 root 同模型也照常执行。
    expect(h.toasts.some((message) => message.includes("超过上限"))).toBe(false)
    expect(h.switched.map((item) => item.sessionID).sort()).toEqual(["a", "b"])
  } finally {
    h.app.renderer.destroy()
  }
})

test("默认同步跳过 default variant 等价的同模型子代理", async () => {
  const h = await render({
    sessions: [
      { id: "root", title: "root", agent: "build", model: rootModel, time: { created: 1, updated: 500 } },
      {
        id: "worker",
        parentID: "root",
        title: "同模型",
        agent: "executor",
        model: { ...rootModel, variant: "default" },
        time: { created: 2, updated: 400, busy: 400 },
      },
    ],
    defaultPolicy: "fixed",
    defaultModel: flash,
    defaultSetAt: 1000,
  })
  try {
    await h.app.flush()
    h.setDefaultModel(rootModel)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(h.switched).toEqual([])
    expect(h.calls).not.toContain("interrupt:worker")
    expect(h.sentPrompts).toEqual([])
  } finally {
    h.app.renderer.destroy()
  }
})

test("显式 input.model 委派的子代理不被 fixed 默认覆盖", async () => {
  const h = await render({
    sessions: [
      { id: "root", title: "root", agent: "build", model: kimiHigh, time: { created: 1, updated: 500 } },
      {
        id: "delegated",
        parentID: "root",
        title: "显式委派",
        agent: "executor",
        model: kimi,
        metadata: delegated(kimi),
        time: { created: 2000, updated: 400 },
      },
    ],
    defaultPolicy: "fixed",
    defaultModel: qoder,
    defaultSetAt: 1000,
  })
  try {
    await h.app.flush()
    await new Promise((resolve) => setTimeout(resolve, 100))
    // 新建子代理晚于 defaultSetAt，但显式模型标记优先：挂载不切。
    expect(h.switched).toEqual([])
    const lines = h.app.captureCharFrame().split("\n")
    const row = lines.findIndex((line) => line.includes("显式委派"))
    const delegatedRow = lines.slice(row, row + 4).join("\n")
    expect(delegatedRow).toContain("k3.1-pro")
    expect(delegatedRow).not.toContain("qwen3-8-flash")
    // 用户改目标后走批量同步，标记模型仍与当前模型一致：仍然不切。
    h.setDefaultModel(qoderNext)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(h.switched).toEqual([])
  } finally {
    h.app.renderer.destroy()
  }
})

test("无标记或标记模型已不匹配时 fixed 默认照常覆盖", async () => {
  const h = await render({
    sessions: [
      { id: "root", title: "root", agent: "build", model: kimiHigh, time: { created: 1, updated: 500 } },
      {
        id: "plain",
        parentID: "root",
        title: "无标记",
        agent: "executor",
        model: kimi,
        time: { created: 2000, updated: 400 },
      },
      {
        id: "stale",
        parentID: "root",
        title: "已切走",
        agent: "executor",
        model: kimi,
        metadata: delegated(kimiHigh),
        time: { created: 3000, updated: 300 },
      },
    ],
    defaultPolicy: "fixed",
    defaultModel: qoder,
    defaultSetAt: 1000,
  })
  try {
    await h.app.flush()
    await h.app.waitFor(() => h.switched.length >= 2)
    expect(h.switched.map((item) => item.sessionID).sort()).toEqual(["plain", "stale"])
    expect(h.switched.every((item) => item.model.providerID === "qoder")).toBe(true)
  } finally {
    h.app.renderer.destroy()
  }
})

test("per-child fixed 策略不阻止默认模型批量落地", async () => {
  const h = await render({
    sessions: [
      { id: "root", title: "root", agent: "build", model: kimiHigh, time: { created: 1, updated: 500 } },
      {
        id: "manual",
        parentID: "root",
        title: "手动指定",
        agent: "executor",
        model: kimi,
        time: { created: 2000, updated: 400 },
      },
      {
        id: "plain",
        parentID: "root",
        title: "未指定",
        agent: "executor",
        model: kimi,
        time: { created: 3000, updated: 300 },
      },
    ],
    policies: { manual: "fixed" },
    defaultPolicy: "fixed",
    defaultModel: qoder,
    defaultSetAt: 1000,
  })
  try {
    await h.app.flush()
    // 挂载默认落到 defaultSetAt 之后新建的普通子代理：per-child fixed 不豁免。
    await h.app.waitFor(() => h.switched.length >= 2)
    expect(h.switched.map((item) => item.sessionID).sort()).toEqual(["manual", "plain"])
    expect(h.switched[0]!.model).toEqual(qoder)
    h.setDefaultModel(qoderNext)
    await h.app.waitFor(() => h.switched.length >= 4)
    expect(h.switched.slice(2).map((item) => item.sessionID).sort()).toEqual(["manual", "plain"])
    expect(h.switched.at(-1)!.model).toEqual(qoderNext)
  } finally {
    h.app.renderer.destroy()
  }
})

test("critic 会话不参与默认模型批量同步", async () => {
  const h = await render({
    sessions: [
      { id: "root", title: "root", agent: "build", model: kimiHigh, time: { created: 1, updated: 500 } },
      {
        id: "critic",
        parentID: "root",
        title: "Critic: 复核 甲",
        agent: "explore",
        model: kimi,
        metadata: { "superagent.critic": true },
        time: { created: 2000, updated: 400 },
      },
      {
        id: "plain",
        parentID: "root",
        title: "普通",
        agent: "executor",
        model: kimi,
        time: { created: 3000, updated: 300 },
      },
    ],
    defaultPolicy: "fixed",
    defaultModel: qoder,
    defaultSetAt: 1000,
  })
  try {
    await h.app.flush()
    await h.app.waitFor(() => h.switched.length >= 1)
    expect(h.switched.map((item) => item.sessionID)).toEqual(["plain"])
  } finally {
    h.app.renderer.destroy()
  }
})

test("auto 默认策略没有唯一目标，不做批量切换", async () => {
  const h = await render({ sessions: threeChildren, defaultPolicy: "auto" })
  try {
    await h.app.flush()
    h.setRootModel(nextModel)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(h.switched).toEqual([])
  } finally {
    h.app.renderer.destroy()
  }
})

test("受保护子代理拒绝手动改模型", async () => {
  const h = await render({
    selections: [{ kind: "model" }],
    keptSubagents: { worker: true },
  })
  try {
    await h.app.waitForFrame((frame) => frame.includes("实现接口"))
    const title = h.app.renderer.root.findDescendantById("sidebar.agents.title.worker")!
    await h.app.mockMouse.click(title.x, title.y)
    await h.app.flush()
    await h.app.waitFor(() => h.toasts.some((message) => message.includes("受保护")))
    expect(h.switched.length).toBe(0)
    expect(h.toasts.at(-1)).toContain("已受保护")
  } finally {
    h.app.renderer.destroy()
  }
})

test("运行中的子代理直接切换模型，不中断也不续跑", async () => {
  const h = await render({
    sessions: [
      { id: "root", title: "root", agent: "build", model: rootModel, time: { created: 1, updated: 500 } },
      {
        id: "busy",
        parentID: "root",
        title: "运行中",
        agent: "executor",
        model: flash,
        time: { created: 2, updated: 400, busy: 400 },
      },
    ],
    defaultPolicy: "inherit",
  })
  try {
    await h.app.flush()
    const putsBefore = h.puts.length
    h.setRootModel(nextModel)
    await h.app.waitFor(() => h.switched.length > 0, 8000)
    expect(h.calls).toEqual(["switch:busy"])
    expect(h.sentPrompts).toEqual([])
    expect(h.puts.slice(putsBefore)).toEqual([])
  } finally {
    h.app.renderer.destroy()
  }
})

test("失败的切换逐项明示", async () => {
  const h = await render({
    sessions: [
      { id: "root", title: "root", agent: "build", model: rootModel, time: { created: 1, updated: 500 } },
      { id: "bad", parentID: "root", title: "失败", agent: "executor", model: flash, time: { created: 2, updated: 400 } },
    ],
    defaultPolicy: "inherit",
    failSwitchFor: "bad",
  })
  try {
    await h.app.flush()
    h.setRootModel(nextModel)
    await h.app.waitFor(() => h.toasts.some((message) => message.includes("失败")))
    expect(h.switched.length).toBe(0)
    expect(h.toasts.at(-1)).toContain("模型不可用")
  } finally {
    h.app.renderer.destroy()
  }
})

test("A→B→A：切 root 不算用户修改默认模型，不重新批量", async () => {
  const h = await render({
    rootIDs: ["other"],
    sessions: [
      { id: "root", title: "root", agent: "build", model: rootModel, time: { created: 1, updated: 500 } },
      { id: "a", parentID: "root", title: "甲", agent: "executor", model: flash, time: { created: 2, updated: 400 } },
      { id: "other", title: "other", agent: "build", model: rootModel, time: { created: 1, updated: 500 } },
      {
        id: "other-child",
        parentID: "other",
        title: "别家子代理",
        agent: "executor",
        model: flash,
        time: { created: 5, updated: 300 },
      },
    ],
    defaultPolicy: "fixed",
    defaultModel: flash,
    defaultSetAt: 1000,
  })
  try {
    await h.app.flush()
    h.setDefaultModel(nextModel)
    await h.app.waitFor(() => h.switched.length >= 1)
    // 用户切到 B：B 首次挂载只应用新建子代理，不批量切旧会话。
    h.setSession("other")
    await h.app.flush()
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(h.switched.map((item) => item.sessionID)).toEqual(["a"])
    h.setDefaultModel(qoderNext, "other")
    await h.app.waitFor(() => h.switched.some((item) => item.sessionID === "other-child"))
    // 回到 A 之前，A 的子代理被改回别的模型（不是通过默认模型策略）。
    const child = h.context.data.session.get("a")!
    child.model = flash
    const before = h.switched.length
    h.setSession("root")
    await h.app.flush()
    await new Promise((resolve) => setTimeout(resolve, 120))
    // A 的目标没变：切回来不应触发批量，子代理保持现状。
    expect(h.switched.length).toBe(before)
    expect(h.context.data.session.get("a")!.model).toEqual(flash)
  } finally {
    h.app.renderer.destroy()
  }
})

test("同一 root 同步中来了新目标：本轮结束后接续最新", async () => {
  const h = await render({
    sessions: threeChildren,
    defaultPolicy: "fixed",
    defaultModel: flash,
    defaultSetAt: 1000,
    switchDelayFor: { a: 60, b: 60 },
  })
  try {
    await h.app.flush()
    h.setDefaultModel(nextModel)
    await new Promise((resolve) => setTimeout(resolve, 20))
    // 第一轮还在逐个切换，用户又把默认模型改到最新目标。
    h.setDefaultModel(qoderNext)
    await h.app.waitFor(
      () => h.switched.filter((item) => item.model.id === "qwen3-8-max").length >= 2,
      8000,
    )
    expect(h.context.data.session.get("a")!.model).toEqual(qoderNext)
    expect(h.context.data.session.get("b")!.model).toEqual(qoderNext)
  } finally {
    h.app.renderer.destroy()
  }
})

test("fixed 默认未指定档位：TUI 切换与服务端注入落到同一个模型", async () => {
  const catalog = [
    { providerID: "p", id: "root", name: "Root Model" },
    { providerID: "p", id: "flash", name: "Flash", variants: [{ id: "none" }, { id: "low" }] },
    { providerID: "p", id: "root-next", name: "Root Next" },
  ]
  const h = await render({
    sessions: threeChildren,
    catalog,
    defaultPolicy: "fixed",
    defaultModel: nextModel,
    defaultSetAt: 1000,
  })
  try {
    await h.app.flush()
    // 用户把默认模型改成没有档位的模型：面板按目录补最低开启思考档。
    h.setDefaultModel(flash)
    await h.app.waitFor(() => h.switched.length >= 2)
    expect(h.switched[0]!.model).toEqual({ providerID: "p", id: "flash", variant: "low" })
    // 服务端派工注入的是同一个模型字符串：同一策略不再有两个实际模型。
    expect(h.switched[0]!.model).toEqual(withLowThinkingVariant(flash, catalog))
  } finally {
    h.app.renderer.destroy()
  }
})

test("面板默认模型行显示档位", async () => {
  const h = await render({
    sessions: threeChildren,
    defaultPolicy: "fixed",
    defaultModel: { providerID: "p", id: "flash", variant: "low" },
    defaultSetAt: 1000,
  })
  try {
    await h.app.flush()
    const frame = h.app.captureCharFrame()
    expect(frame).toMatch(/默认模型\s+Flash#low/)
    const shots = "/tmp/opencode/sa-audit"
    mkdirSync(shots, { recursive: true })
    writeFileSync(path.join(shots, "panel-variant-default.txt"), frame)
  } finally {
    h.app.renderer.destroy()
  }
})
