/**
 * Explicit model delegation marker.
 *
 * The native `subagent` tool applies `input.model` when it creates or steers a
 * child. The marker records that explicit choice so default-model
 * synchronization leaves the child alone while it stays on that model. It is
 * independent of the flagship marker: the delegated model may be any
 * provider/model/variant, and only the identity rules in `flagship.ts` decide
 * whether the same call also counts as a flagship.
 */

import { normalizeModelRef, sameModelRef, type ModelRef } from "./model-policy"

/** Session metadata marker written after a successful explicit-model call. */
export const MODEL_DELEGATION_METADATA_KEY = "superagent.model-delegation"
/**
 * Only markers written for an explicit `input.model` delegation carry this
 * source. Other shapes never protect a child from default-model synchronization.
 */
export const MODEL_DELEGATION_MARKER_SOURCE = "explicit-subagent-model"

export type ModelDelegationMarker = {
  model: ModelRef
  at: number
  source: typeof MODEL_DELEGATION_MARKER_SOURCE
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 兼容导出名：归一化实现在 `model-policy.ts`，全仓只有这一份。 */
export const normalizeModelDelegationModel = normalizeModelRef

/** 兼容导出名：同模型判定实现在 `model-policy.ts`，全仓只有这一份。 */
export const sameModelDelegationModel = sameModelRef

/**
 * Writes the delegation marker while keeping every other metadata key. Returns
 * undefined when the model reference is invalid.
 */
export function withModelDelegationMarker(
  metadata: unknown,
  model: unknown,
  at: number,
): Record<string, unknown> | undefined {
  const ref = normalizeModelDelegationModel(model)
  if (!ref) return undefined
  const base = isRecord(metadata) ? metadata : {}
  const marker: ModelDelegationMarker = { model: ref, at, source: MODEL_DELEGATION_MARKER_SOURCE }
  return { ...base, [MODEL_DELEGATION_METADATA_KEY]: marker }
}

/**
 * True only for a marker carrying the explicit-delegation source whose model
 * still equals the child's current model. Missing, legacy, malformed or stale
 * markers do not protect the child.
 */
export function isExplicitModelDelegation(
  candidate: { model?: unknown; metadata?: Record<string, unknown> } | undefined,
): boolean {
  if (!candidate) return false
  const marker = candidate.metadata?.[MODEL_DELEGATION_METADATA_KEY]
  if (!isRecord(marker)) return false
  if (marker.source !== MODEL_DELEGATION_MARKER_SOURCE) return false
  if (!normalizeModelDelegationModel(marker.model)) return false
  if (!normalizeModelDelegationModel(candidate.model)) return false
  return sameModelDelegationModel(marker.model, candidate.model)
}