/**
 * 思考档位的共享口径：模型目录里按顺序第一个开启思考档的补齐与模型显示名。
 *
 * 上游是 TUI 默认模型同步（index.tsx、panel-model-actions.tsx）与服务端派工注入
 * （server.ts → server-default-model.ts）：同一个 fixed 默认模型必须落到同一个
 * 实际模型，两侧共用这一份实现。本模块不依赖 server-state.ts，也不做 I/O。
 */

import type { ModelRef } from "./model-policy"

function isObject(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function asArray(value: unknown): any[] {
  if (Array.isArray(value)) return value
  if (isObject(value) && Array.isArray(value.data)) return value.data
  return []
}

/** 取模型条目中按目录顺序排列的第一个开启思考档；关闭思考与默认档不算。 */
export function lowThinkingVariant(entry: unknown): string | undefined {
  if (!isObject(entry) || !Array.isArray(entry.variants)) return undefined
  for (const variant of entry.variants) {
    if (!isObject(variant) || typeof variant.id !== "string") continue
    const id = variant.id.trim()
    const normalized = id.toLowerCase()
    if (id && normalized !== "none" && normalized !== "default") return id
  }
  return undefined
}

/** fixed 默认模型未指定 variant 时，从模型目录补按目录顺序第一个开启思考档。 */
export function withLowThinkingVariant(target: ModelRef, listOutput: unknown): ModelRef {
  if (target.variant !== undefined) return target
  const match = asArray(listOutput).find(
    (item) =>
      item?.providerID === target.providerID && (item?.id === target.id || item?.modelID === target.id),
  )
  const variant = lowThinkingVariant(match)
  return variant ? { ...target, variant } : target
}

/**
 * 模型显示名：目录名 + `#档位`。档位是选择的一部分，面板必须看得见；
 * 没有档位时保持原样，目录里查不到名字时退回模型 id。
 */
export function modelLabel(model: ModelRef, names?: Map<string, string>): string {
  const name = names?.get(`${model.providerID}/${model.id}`) ?? model.id
  return model.variant ? `${name}#${model.variant}` : name
}
