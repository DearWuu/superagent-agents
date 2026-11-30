/**
 * Flagship subagents are the Superagent's explicit same-provider/model/variant
 * delegations. Identity lives only in the metadata marker written when such a
 * call succeeds; a session whose model merely equals the root model stays an
 * ordinary Subagent. These helpers keep the identity rules and the separate
 * flagship cap in one place so the TUI, the server and tests read the same
 * definition.
 */

import { normalizeModelRef, sameModelRef } from "./model-policy"

/** A fresh root starts with no flagship budget; users may raise it (0..20). */
export const DEFAULT_MAX_FLAGSHIP_SUBAGENTS = 0
export const MIN_MAX_FLAGSHIP_SUBAGENTS = 0
export const MAX_MAX_FLAGSHIP_SUBAGENTS = 20
/** Session metadata marker written by the server and preserved across model changes. */
export const FLAGSHIP_METADATA_KEY = "superagent.flagship"
/**
 * Provenance of a flagship marker: only markers written for an explicit
 * same-model subagent delegation carry this source. Markers without it
 * (including markers from earlier automatic model-equality writes) never
 * mean flagship.
 */
export const FLAGSHIP_MARKER_SOURCE = "explicit-subagent-delegation"

/** Model references share one definition with the rest of the plugin. */
export type { ModelRef } from "./model-policy"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** 兼容导出名：归一化实现在 `model-policy.ts`，全仓只有这一份。 */
export const normalizeFlagshipModel = normalizeModelRef

/** 兼容导出名：同模型判定实现在 `model-policy.ts`，全仓只有这一份。 */
export const sameFlagshipModel = sameModelRef

/** Unknown or malformed model references are never counted as definite flagships. */
export function isFlagshipModel(candidate: unknown, root: unknown): boolean {
  return sameFlagshipModel(candidate, root)
}

export function normalizeMaxFlagshipSubagents(value: unknown, fallback = DEFAULT_MAX_FLAGSHIP_SUBAGENTS): number {
  const parsed = Number(value)
  if (!Number.isInteger(parsed)) return fallback
  if (parsed < MIN_MAX_FLAGSHIP_SUBAGENTS) return MIN_MAX_FLAGSHIP_SUBAGENTS
  if (parsed > MAX_MAX_FLAGSHIP_SUBAGENTS) return MAX_MAX_FLAGSHIP_SUBAGENTS
  return parsed
}

/** The flagship cap can never exceed the existing total Subagent cap. */
export function effectiveFlagshipLimit(configured: unknown, totalLimit: number): number {
  const total = Number.isFinite(totalLimit) ? Math.max(0, Math.floor(totalLimit)) : 0
  return Math.min(normalizeMaxFlagshipSubagents(configured), total)
}

export type FlagshipSessionRef = {
  model?: unknown
  metadata?: Record<string, unknown>
}

function metadataMarker(metadata: Record<string, unknown> | undefined): unknown {
  return metadata ? metadata[FLAGSHIP_METADATA_KEY] : undefined
}

/**
 * Only an explicit-delegation marker counts: a record carrying
 * `source: "explicit-subagent-delegation"` with a valid model. Every other
 * shape — explicit `false`, legacy `true`, bare model references, or a
 * `{ model, at }` record without the source — means an ordinary Subagent.
 * A valid marker goes stale once the child's current model differs.
 */
function markerMeansFlagship(value: unknown, current: unknown): boolean {
  if (!isRecord(value)) return false
  if (value.source !== FLAGSHIP_MARKER_SOURCE) return false
  const marked = value.model
  if (!normalizeFlagshipModel(marked)) return false
  // An unknown current model cannot disprove a valid persisted marker.
  if (!normalizeFlagshipModel(current)) return true
  return sameFlagshipModel(current, marked)
}

/**
 * Flagship identity comes only from an explicit-delegation marker on the
 * child's own metadata (`source: "explicit-subagent-delegation"` with a
 * matching model). Unmarked sessions — and sessions whose model merely equals
 * the root model — are ordinary Subagents; the `root` argument is kept for
 * signature compatibility and ignored.
 */
export function isFlagshipSession(candidate: FlagshipSessionRef | undefined, _root?: unknown): boolean {
  if (!candidate) return false
  return markerMeansFlagship(metadataMarker(candidate.metadata), candidate.model)
}

export function countFlagshipSubagents(candidates: readonly FlagshipSessionRef[], _root?: unknown): number {
  return candidates.filter((candidate) => isFlagshipSession(candidate)).length
}

export type FlagshipOverflowCandidate = FlagshipSessionRef & {
  id: string
  created?: number
}

/**
 * When the user lowers the flagship cap, the newest `keep` current flagships
 * stay; the rest (oldest first, stable on equal creation times) are returned
 * for a model switch. Only sessions whose marker is still valid count; callers
 * pass the root's direct, non-archived children.
 */
export function pickFlagshipOverflow<T extends FlagshipOverflowCandidate>(
  candidates: readonly T[],
  keep: number,
): T[] {
  const limit = Number.isFinite(keep) ? Math.max(0, Math.floor(keep)) : 0
  const flagships = candidates
    .map((candidate, index) => ({ candidate, index, created: candidate.created ?? 0 }))
    .filter((item) => isFlagshipSession(item.candidate))
    .sort((a, b) => a.created - b.created || a.index - b.index)
  const overflow = Math.max(0, flagships.length - limit)
  return flagships.slice(0, overflow).map((item) => item.candidate)
}
