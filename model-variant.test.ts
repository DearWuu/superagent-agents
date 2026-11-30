/**
 * 思考档位的共享口径：补档实现只有一份、监管 pin 按模型不按档位、
 * 模型显示名带档位。TUI 与服务端派工共用 `model-variant.ts`。
 */
import { expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import path from "node:path"

import { modelKey } from "./model-policy"
import { lowThinkingVariant, modelLabel, withLowThinkingVariant } from "./model-variant"
import { pinModelKey, resolveOversight } from "./oversight"

const kimi = { providerID: "acme", id: "kimi-k3" }
const catalog = [
  { providerID: "acme", id: "kimi-k3", variants: [{ id: "none" }, { id: "low" }, { id: "high" }] },
  { providerID: "acme", id: "plain" },
]

test("补档：未指定档位时取目录里按顺序第一个开启思考档", () => {
  expect(withLowThinkingVariant(kimi, catalog)).toEqual({ providerID: "acme", id: "kimi-k3", variant: "low" })
  // 服务端目录的形状（data 包裹、modelID 字段）同样适用。
  expect(withLowThinkingVariant(kimi, { data: [{ providerID: "acme", modelID: "kimi-k3", variants: [{ id: "low" }] }] })).toEqual({
    providerID: "acme",
    id: "kimi-k3",
    variant: "low",
  })
  // 已经写了档位就不再改；目录里没有该模型也不改。
  expect(withLowThinkingVariant({ ...kimi, variant: "high" }, catalog)).toEqual({ ...kimi, variant: "high" })
  expect(withLowThinkingVariant(kimi, [])).toEqual(kimi)
  expect(lowThinkingVariant({ variants: [{ id: "none" }, { id: "default" }] })).toBeUndefined()
})

test("补档口径是目录顺序的第一个，不是强度最低的档", () => {
  // 目录顺序与档位强度不一致时，取目录里的第一个开启档（high），不是最低档（low）。
  const unsorted = [{ providerID: "acme", id: "kimi-k3", variants: [{ id: "high" }, { id: "low" }] }]
  expect(lowThinkingVariant(unsorted[0])).toBe("high")
  expect(withLowThinkingVariant(kimi, unsorted)).toEqual({ providerID: "acme", id: "kimi-k3", variant: "high" })
})

test("显示名：目录名 + `#档位`，没有档位时保持原样", () => {
  const names = new Map([["acme/kimi-k3", "Kimi K3"]])
  expect(modelLabel({ ...kimi, variant: "low" }, names)).toBe("Kimi K3#low")
  expect(modelLabel(kimi, names)).toBe("Kimi K3")
  // 目录里查不到名字时退回模型 id，档位照实显示。
  expect(modelLabel({ providerID: "acme", id: "other", variant: "high" }, names)).toBe("other#high")
})

test("监管 pin 按模型不按档位：pinModelKey 丢档位，modelKey 保留档位", () => {
  expect(pinModelKey({ providerID: "acme", id: "kimi-k3" })).toBe("acme/kimi-k3")
  expect(modelKey({ providerID: "acme", id: "kimi-k3", variant: "low" })).toBe("acme/kimi-k3#low")
  // 同一模型的不同档位命中同一个 pin。
  const pins = { models: { "acme/kimi-k3": 4 } }
  expect(resolveOversight({ model: { ...kimi, variant: "low" } as never, pins }).level).toBe(4)
  expect(resolveOversight({ model: { ...kimi, variant: "high" } as never, pins }).level).toBe(4)
})

test("全仓只有一份 modelKey 实现，带档位的那份在 model-policy.ts", () => {
  const files = readdirSync(import.meta.dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name))
    .map((entry) => entry.name)
  const implementations = files.filter((name) => {
    const source = readFileSync(path.join(import.meta.dir, name), "utf8")
    return /^export function modelKey\b/m.test(source)
  })
  expect(implementations).toEqual(["model-policy.ts"])
  const oversight = readFileSync(path.join(import.meta.dir, "oversight.ts"), "utf8")
  expect(oversight).not.toMatch(/^export function modelKey\b/m)
  expect(oversight).toMatch(/^export function pinModelKey\b/m)
})

test("全仓只有一份模型引用归一化与同模型判定，实现在 model-policy.ts", () => {
  const files = readdirSync(import.meta.dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name))
    .map((entry) => entry.name)
  const sources = files.map((name) => [name, readFileSync(path.join(import.meta.dir, name), "utf8")] as const)
  const definedIn = (pattern: RegExp) => sources.filter(([, source]) => pattern.test(source)).map(([name]) => name)
  expect(definedIn(/^export function normalizeModelRef\b/m)).toEqual(["model-policy.ts"])
  expect(definedIn(/^export function sameModelRef\b/m)).toEqual(["model-policy.ts"])
  // 旧导出名只做别名，不再各自实现一份归一化或同模型判定。
  expect(definedIn(/^export function normalizeModelDelegationModel\b/m)).toEqual([])
  expect(definedIn(/^export function sameModelDelegationModel\b/m)).toEqual([])
  expect(definedIn(/^export function normalizeFlagshipModel\b/m)).toEqual([])
  expect(definedIn(/^export function sameFlagshipModel\b/m)).toEqual([])
  // 档位等价（缺省 ≡ 字面 default）只有一处实现。
  expect(definedIn(/variant === "default"/)).toEqual(["model-policy.ts"])
})
