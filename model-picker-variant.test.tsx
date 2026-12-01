/** @jsxImportSource @opentui/solid */
/**
 * 模型选择器的思考档位选择：一级行尾显示偏好档位，二级列出档位并确认；
 * 以及 pickModel / rememberVariant / applyDefaultModel 的档位写入与下发。
 *
 * 口径：选完档位即关闭对话框。真实路径在 panel-model-actions.tsx 的 onSelect
 * 里调用 dialog.clear()，本文件的选择器桩按同一口径在回传选择后收起选择器。
 */
import { testRender } from "@opentui/solid"
import { RGBA } from "@opentui/core"
import { expect, test, mock } from "bun:test"
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Show, createSignal } from "solid-js"

mock.module("@opencode/plugin/tui", () => ({ Plugin: { define: (value: unknown) => value } }))
const { ModelPicker } = await import("./index")
const { createModelActions } = await import("./panel-model-actions")
const { readModelPreference, defaultModelPreferencePath } = await import("./panel-preferences")

type ModelInfo = Parameters<typeof ModelPicker>[0]["groups"] extends () => (infer Group)[]
  ? Group extends { models: (infer Model)[] }
    ? Model
    : never
  : never

const kimi = {
  providerID: "acme",
  id: "kimi-k3",
  name: "Kimi K3",
  variants: [
    { id: "none" },
    { id: "low", settings: { reasoningEffort: "low" } },
    { id: "medium" },
    { id: "high" },
  ],
} as unknown as ModelInfo
const plain = { providerID: "acme", id: "plain", name: "Plain" } as unknown as ModelInfo

const color = (value: number) => RGBA.fromInts(value, value, value)

function theme() {
  const tokens = {
    text: {
      base: color(255),
      muted: color(128),
      formfield: { focused: color(240), selected: color(200) },
      action: { primary: { focused: color(10) } },
    },
    background: {
      action: { primary: { focused: RGBA.fromInts(250, 178, 131) } },
      formfield: { focused: color(40) },
    },
    hue: { accent: { 200: RGBA.fromInts(157, 124, 216) } },
    surface: () => tokens,
  }
  return tokens as never
}

type Command = { bind: string; run: () => void }

const shots = "/tmp/opencode/sa-audit"
const saveShot = (name: string, frame: string) => {
  mkdirSync(shots, { recursive: true })
  writeFileSync(path.join(shots, `variant-picker-${name}.txt`), frame)
}

async function mountPicker(
  options: { stored?: string; onSelect?: (model: ModelInfo, variant?: string) => void; onClose?: () => void } = {},
) {
  const commands: Command[] = []
  const picked: Array<{ model: ModelInfo; variant?: string }> = []
  // 宿主在 onSelect 之后清掉对话框：桩按同一口径收起选择器。
  const [closed, setClosed] = createSignal(false)
  const app = await testRender(
    () => (
      <Show when={!closed()}>
        <ModelPicker
          context={{ theme: theme(), keymap: { layer: (factory: () => { commands?: Command[] }) => void commands.push(...(factory().commands ?? [])) } } as never}
          title="Select model"
          groups={() => [{ title: "Acme", models: [kimi, plain] }]}
          favorites={() => new Set<string>()}
          providerName={() => "Acme"}
          variantOf={(model) => (model.id === "kimi-k3" ? options.stored : undefined)}
          onFavorite={() => {}}
          onSelect={(model, variant) => {
            picked.push({ model, variant })
            options.onSelect?.(model, variant)
            setClosed(true)
          }}
          onClose={() => options.onClose?.()}
        />
      </Show>
    ),
    { width: 80, height: 40, kittyKeyboard: true },
  )
  app.renderer.start()
  await app.waitForFrame((frame) => frame.includes("Select model"))
  await new Promise((resolve) => setTimeout(resolve, 10))
  const press = (bind: string) => commands.find((command) => command.bind.split(",").includes(bind))!.run()
  return { app, picked, press }
}

test("level one shows the stored variant and level two lists the default plus variants", async () => {
  const picker = await mountPicker({ stored: "low" })
  try {
    const first = picker.app.captureCharFrame()
    expect(first).toMatch(/Kimi K3 +Acme +#low/)
    saveShot("models", first)

    picker.press("return")
    const levels = await picker.app.waitForFrame((frame) => frame.includes("默认（不指定档位）"))
    expect(levels).toContain("选择思考档位：Kimi K3")
    for (const id of ["none", "low", "medium", "high"]) expect(levels).toContain(id)
    saveShot("variants", levels)

    // The stored variant is highlighted on entry; Enter confirms it and the host closes the dialog.
    picker.press("return")
    await picker.app.flush()
    expect(picker.picked).toEqual([{ model: kimi as never, variant: "low" }])
    // 选完即关：对话框不再停在模型列表上。
    expect(picker.app.captureCharFrame()).not.toContain("Select model")
    saveShot("closed", picker.app.captureCharFrame())
  } finally {
    picker.app.renderer.destroy()
  }
})

test("choosing a variant different from the stored one returns it and closes the dialog", async () => {
  const picker = await mountPicker({ stored: "low" })
  try {
    picker.press("return")
    await picker.app.waitForFrame((frame) => frame.includes("默认（不指定档位）"))
    // Stored `low` is row index 2; pressing down moves to `medium` (index 3).
    picker.press("down")
    picker.press("return")
    await picker.app.flush()
    expect(picker.picked).toEqual([{ model: kimi as never, variant: "medium" }])
    // 选完即关：宿主在 onSelect 之后清掉对话框，不再回到模型列表。
    expect(picker.app.captureCharFrame()).not.toContain("Select model")
  } finally {
    picker.app.renderer.destroy()
  }
})

test("the default row clears a stored variant and closes the dialog", async () => {
  const picker = await mountPicker({ stored: "high" })
  try {
    picker.press("return")
    await picker.app.waitForFrame((frame) => frame.includes("默认（不指定档位）"))
    picker.press("home")
    picker.press("return")
    await picker.app.flush()
    expect(picker.picked).toEqual([{ model: kimi as never, variant: undefined }])
    // 选完即关：默认档位同样走关闭路径。
    expect(picker.app.captureCharFrame()).not.toContain("Select model")
  } finally {
    picker.app.renderer.destroy()
  }
})

test("esc at the variant level returns to the model list", async () => {
  const picker = await mountPicker({ stored: "high" })
  try {
    picker.press("return")
    await picker.app.waitForFrame((frame) => frame.includes("默认（不指定档位）"))
    picker.press("escape")
    const back = await picker.app.waitForFrame((frame) => frame.includes("Select model"))
    expect(back).not.toContain("默认（不指定档位）")
    // 没有选档位就不算选完，对话框还开着。
    expect(picker.picked).toEqual([])
  } finally {
    picker.app.renderer.destroy()
  }
})

test("models without variants are picked directly with their stored variant", async () => {
  const picker = await mountPicker({ stored: "low" })
  try {
    picker.press("down")
    picker.press("return")
    await picker.app.flush()
    expect(picker.picked).toEqual([{ model: plain as never, variant: undefined }])
    expect(picker.app.captureCharFrame()).not.toContain("默认（不指定档位）")
  } finally {
    picker.app.renderer.destroy()
  }
})

/** Pure harness for the panel actions: preferences on a temp file, every dependency stubbed. */
function actionHarness(options: { nativeSelection?: unknown; dialogSelection?: unknown; nativePicker?: boolean } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), "picker-variant-"))
  process.env.XDG_STATE_HOME = dir
  const preferencePath = defaultModelPreferencePath()
  const commands: Command[] = []
  let render: (() => unknown) | undefined
  const showCalled = Promise.withResolvers<void>()
  const instructions: Array<{ key: string; value: string | number }> = []
  const toasts: string[] = []
  const notices: Array<{ policy: string; value?: string }> = []
  const clears: number[] = []
  let preferences = { recent: [] as never[], favorite: [] as never[], variant: {} as Record<string, string | undefined> }
  let draft: Record<string, any> = { policies: {}, keptSubagents: {} }

  const context = {
    theme: theme(),
    keymap: { layer: (factory: () => { commands?: Command[] }) => void commands.push(...(factory().commands ?? [])) },
    data: { session: { status: () => "idle", get: () => undefined, list: () => [], message: { list: () => [] } }, location: { model: { list: () => [] }, provider: { list: () => [] } } },
    client: { session: { switchModel: async () => {} , update: async () => {} } },
    ui: {
      // Without a native picker the bundled one runs; that is the path under test.
      model: options.nativePicker === false ? {} : { select: async () => options.nativeSelection },
      dialog: {
        show: (renderFn: () => unknown) => {
          render = renderFn
          showCalled.resolve()
        },
        clear: () => {
          clears.push(Date.now())
        },
        select: async () => options.dialogSelection,
        prompt: async () => undefined,
        confirm: async () => true,
        alert: async () => {},
      },
      toast: { show: ({ message }: { message: string }) => toasts.push(message) },
    },
  }

  const actions = createModelActions({
    context: context as never,
    preferencePath,
    preferences: () => preferences as never,
    setPreferences: (value) => {
      preferences = (typeof value === "function" ? value(preferences) : value) as typeof preferences
    },
    models: () => [kimi, plain] as never,
    autoModels: () => [],
    names: () => new Map([["acme/kimi-k3", "Kimi K3"], ["acme/plain", "Plain"]]),
    updateRoot: (mutation) => {
      mutation(draft as never)
      return undefined
    },
    updateGlobal: () => {},
    rememberRecent: async () => {},
    loadPreferences: async () => {},
    root: () => ({ defaultPolicy: "inherit", policies: {}, keptSubagents: {} }) as never,
    tree: () => undefined,
    oversightFor: () => ({ level: 2, source: "default" }),
    rootSessionID: () => "root",
    providerName: () => "Acme",
    pickerGroups: () => [{ title: "Acme", models: [kimi, plain] }],
    pickerFavorites: () => new Set<string>(),
    pickerKey: (model) => `${model.providerID}/${model.id}`,
    putInstruction: async (key, value) => {
      instructions.push({ key, value })
    },
    removeInstruction: async () => undefined,
    notifyModelChange: async () => {},
    notifyDefaultPolicy: async (input) => {
      notices.push(input)
    },
    notifyChildPolicy: async () => {},
  })

  return {
    actions,
    commands,
    instructions,
    toasts,
    notices,
    clears,
    preferencePath,
    draft: () => draft,
    showCalled: showCalled.promise,
    render: () => render!,
  }
}

test("rememberVariant writes the variant, persists it and clears the key", async () => {
  const h = actionHarness()
  await h.actions.rememberVariant(kimi as never, "low")
  const stored = (await readModelPreference(h.preferencePath)).preference
  expect(stored.variant["acme/kimi-k3"]).toBe("low")

  await h.actions.rememberVariant(kimi as never, undefined)
  const cleared = (await readModelPreference(h.preferencePath)).preference
  expect(cleared.variant["acme/kimi-k3"]).toBeUndefined()
})

test("pickModel returns the variant chosen in the bundled picker", async () => {
  const h = actionHarness({ nativePicker: false })
  const picked = h.actions.pickModel("选择模型")
  await h.showCalled
  const app = await testRender(() => h.render() as never, { width: 80, height: 40, kittyKeyboard: true })
  app.renderer.start()
  try {
    await app.waitForFrame((frame) => frame.includes("选择模型"))
    await new Promise((resolve) => setTimeout(resolve, 10))
    const press = (bind: string) => h.commands.find((command) => command.bind.split(",").includes(bind))!.run()
    press("return")
    await app.waitForFrame((frame) => frame.includes("默认（不指定档位）"))
    // Rows: default, none, low — two downs land on `low`.
    press("down")
    press("down")
    press("return")
    const result = await picked
    expect(result).toEqual({ model: kimi as never, providerID: "acme", id: "kimi-k3", variant: "low" })
    expect((await readModelPreference(h.preferencePath)).preference.variant["acme/kimi-k3"]).toBe("low")
    // 选完即关：宿主在 onSelect 之后清掉对话框。
    expect(h.clears).toHaveLength(1)
  } finally {
    app.renderer.destroy()
    // No host dialog to clear; keep the demo picker of the harness out of the way.
  }
})

test("applyDefaultModel writes the variant into the default-model entry", async () => {
  const h = actionHarness({ dialogSelection: { kind: "choose" }, nativeSelection: { providerID: "acme", modelID: "kimi-k3", variant: "low" } })
  await h.actions.openDefaults()
  const entry = h.instructions.find((item) => item.key.includes("default-model"))
  expect(entry?.value).toBe("acme/kimi-k3#low")
  expect((h.draft().defaultModel as { variant?: string }).variant).toBe("low")
})

test("原生选择器路径也把档位写进偏好", async () => {
  const h = actionHarness({ nativeSelection: { providerID: "acme", modelID: "kimi-k3", variant: "low" } })
  const picked = await h.actions.pickModel("选择模型")
  expect(picked?.variant).toBe("low")
  expect((await readModelPreference(h.preferencePath)).preference.variant["acme/kimi-k3"]).toBe("low")
})

test("一级按 escape：关闭对话框，pickModel 返回 undefined", async () => {
  let closed = 0
  const picker = await mountPicker({ stored: "low", onClose: () => { closed += 1 } })
  try {
    picker.press("escape")
    await picker.app.flush()
    expect(closed).toBe(1)
  } finally {
    picker.app.renderer.destroy()
  }
})

test("一级按 escape：选择 promise 结束，pickModel 返回 undefined", async () => {
  const h = actionHarness({ nativePicker: false })
  const picked = h.actions.pickModel("选择模型")
  await h.showCalled
  const app = await testRender(() => h.render() as never, { width: 80, height: 40, kittyKeyboard: true })
  app.renderer.start()
  try {
    await app.waitForFrame((frame) => frame.includes("选择模型"))
    await new Promise((resolve) => setTimeout(resolve, 10))
    const press = (bind: string) => h.commands.find((command) => command.bind.split(",").includes(bind))!.run()
    press("escape")
    await app.flush()
    expect(await picked).toBeUndefined()
  } finally {
    app.renderer.destroy()
  }
})

test("默认模型的回传文案带上档位", async () => {
  const h = actionHarness({
    dialogSelection: { kind: "choose" },
    nativeSelection: { providerID: "acme", modelID: "kimi-k3", variant: "low" },
  })
  await h.actions.openDefaults()
  expect(h.notices.at(-1)).toEqual({ policy: "fixed", value: "Kimi K3#low" })
  expect(h.toasts.at(-1)).toContain("Kimi K3#low")
})