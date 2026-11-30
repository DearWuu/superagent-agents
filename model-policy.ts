export type ModelRef = {
  providerID: string
  id: string
  variant?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * 归一化模型引用：接受 `provider/model#variant` 或 `{ providerID, id | modelID, variant? }`。
 * 全仓唯一的实现，委派标记、旗舰身份与派工判定都调用这一份口径。
 */
export function normalizeModelRef(value: unknown): ModelRef | undefined {
  if (typeof value === "string") {
    const text = value.trim()
    const hash = text.lastIndexOf("#")
    const variant = hash >= 0 ? text.slice(hash + 1) : undefined
    const body = hash >= 0 ? text.slice(0, hash) : text
    const slash = body.indexOf("/")
    if (slash <= 0 || slash >= body.length - 1) return undefined
    const providerID = body.slice(0, slash)
    const id = body.slice(slash + 1)
    if (!providerID || !id || variant === "") return undefined
    return variant ? { providerID, id, variant } : { providerID, id }
  }
  if (!isRecord(value)) return undefined
  const providerID = typeof value.providerID === "string" ? value.providerID.trim() : ""
  const id = typeof value.id === "string" ? value.id.trim() : typeof value.modelID === "string" ? value.modelID.trim() : ""
  if (!providerID || !id) return undefined
  const variant = typeof value.variant === "string" && value.variant ? value.variant : undefined
  return variant ? { providerID, id, variant } : { providerID, id }
}

/**
 * 同模型判定：provider 与模型 id 相同，且档位等价。
 * 缺省档位与 provider 物化出来的字面 `default` 视为同一档。
 */
export function sameModelRef(a: unknown, b: unknown): boolean {
  const left = normalizeModelRef(a)
  const right = normalizeModelRef(b)
  if (!left || !right) return false
  return left.providerID === right.providerID && left.id === right.id && variantKey(left) === variantKey(right)
}

/** 档位等价口径：缺省与 provider 物化出来的字面 `default` 视作同一档。 */
export function variantKey(model: ModelRef): string {
  return model.variant === "default" ? "" : (model.variant ?? "")
}

/** 子会话 metadata 里的每子代理模型策略键；服务端 `server-default-model.ts` 读取同一个键。 */
export const MODEL_POLICY_METADATA_KEY = "superagent.model-policy"

export type ChildModelPolicy = "auto" | "inherit" | "fixed"

/** 把每子代理策略写入子会话 metadata，保留其他键；拿不到会话或写失败都静默跳过。 */
export async function writeChildModelPolicy(context: unknown, sessionID: string, policy: ChildModelPolicy) {
  const ctx = context as {
    data?: { session?: { get?: (id: string) => { metadata?: Record<string, unknown> } | undefined } }
    client?: { session?: { update?: (input: { sessionID: string; metadata: Record<string, unknown> }) => Promise<unknown> } }
  }
  const session = ctx?.data?.session?.get?.(sessionID)
  const update = ctx?.client?.session?.update
  if (!session || typeof update !== "function") return
  const metadata = { ...(session.metadata ?? {}), [MODEL_POLICY_METADATA_KEY]: policy }
  try {
    await update.call(ctx.client!.session, { sessionID, metadata })
  } catch {
    // 元数据写失败不回滚本地策略：服务端读不到时按 root 默认策略处理。
  }
}

export type TaskModelPolicy = { kind: "auto" } | { kind: "inherit" } | { kind: "fixed"; model: ModelRef }

export type GlobalModelSettings = {
  /**
   * The only models an `auto` task may use. This is global configuration, not
   * session configuration. An empty list disables auto selection.
   */
  autoModels: readonly ModelRef[]
  /** Used when a task has no policy and no user pin. */
  defaultModel?: ModelRef
}

export type TaskInfo = {
  id: string
  title: string
  complexity?: "low" | "medium" | "high"
}

export type AutoSelectInput = {
  task: TaskInfo
  candidates: readonly ModelRef[]
}

export type AutoSelector = (input: AutoSelectInput) => ModelRef | undefined | Promise<ModelRef | undefined>

export type ModelSelectionSource = "user-pin" | "task-fixed" | "auto" | "inherit" | "default"

export type ModelSelection = {
  model: ModelRef
  source: ModelSelectionSource
  candidates?: readonly ModelRef[]
}

export type ModelPolicyErrorCode =
  | "user-pin-unavailable"
  | "task-model-unavailable"
  | "auto-disabled"
  | "auto-no-choice"
  | "auto-choice-not-configured"
  | "inherit-unavailable"
  | "default-unavailable"
  | "no-model"

export class ModelPolicyError extends Error {
  readonly code: ModelPolicyErrorCode

  constructor(code: ModelPolicyErrorCode, message: string) {
    super(message)
    this.code = code
    this.name = "ModelPolicyError"
  }
}

export function modelKey(model: ModelRef) {
  return `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`
}

/** 同模型判定；实现见 `sameModelRef`，此名保留兼容旧调用方。 */
export const sameModel = sameModelRef

export function uniqueModels(models: readonly ModelRef[]): ModelRef[] {
  const seen = new Set<string>()
  const result: ModelRef[] = []
  for (const model of models) {
    const key = modelKey(model)
    if (seen.has(key)) continue
    seen.add(key)
    result.push({ ...model })
  }
  return result
}

export function availableCandidates(autoModels: readonly ModelRef[], available: readonly ModelRef[]): ModelRef[] {
  return uniqueModels(autoModels).filter((candidate) => available.some((model) => sameModel(model, candidate)))
}

/**
 * Resolves the model for one Assignment.
 *
 * `auto` is evaluated per Assignment. It may only choose from the global
 * superagent auto-model list; it never has access to the whole catalog.
 */
export async function resolveTaskModel(input: {
  task: TaskInfo
  policy?: TaskModelPolicy
  userPin?: ModelRef
  orchestrator: ModelRef
  settings: GlobalModelSettings
  available: readonly ModelRef[]
  selectAuto?: AutoSelector
}): Promise<ModelSelection> {
  const available = uniqueModels(input.available)
  const isAvailable = (model: ModelRef) => available.some((item) => sameModel(item, model))

  if (input.userPin) {
    if (!isAvailable(input.userPin)) {
      throw new ModelPolicyError(
        "user-pin-unavailable",
        `The pinned model ${modelKey(input.userPin)} is not available.`,
      )
    }
    return { model: { ...input.userPin }, source: "user-pin" }
  }

  if (input.policy?.kind === "fixed") {
    if (!isAvailable(input.policy.model)) {
      throw new ModelPolicyError(
        "task-model-unavailable",
        `The task model ${modelKey(input.policy.model)} is not available.`,
      )
    }
    return { model: { ...input.policy.model }, source: "task-fixed" }
  }

  if (input.policy?.kind === "auto") {
    if (input.settings.autoModels.length === 0) {
      throw new ModelPolicyError(
        "auto-disabled",
        "Auto model selection is disabled because no global auto models are configured.",
      )
    }
    const candidates = availableCandidates(input.settings.autoModels, available)
    if (candidates.length === 0) {
      throw new ModelPolicyError(
        "auto-disabled",
        "None of the globally configured auto models are available in this project.",
      )
    }
    if (!input.selectAuto) {
      throw new ModelPolicyError("auto-no-choice", "Auto model selection requires a selector.")
    }
    const choice = await input.selectAuto({ task: input.task, candidates })
    if (!choice) {
      throw new ModelPolicyError("auto-no-choice", "The superagent did not choose an auto model.")
    }
    if (!candidates.some((candidate) => sameModel(candidate, choice))) {
      throw new ModelPolicyError(
        "auto-choice-not-configured",
        `The chosen model ${modelKey(choice)} is not in the global auto model list.`,
      )
    }
    return { model: { ...choice }, source: "auto", candidates }
  }

  if (input.policy?.kind === "inherit") {
    if (!isAvailable(input.orchestrator)) {
      throw new ModelPolicyError(
        "inherit-unavailable",
        `The orchestrator model ${modelKey(input.orchestrator)} is not available.`,
      )
    }
    return { model: { ...input.orchestrator }, source: "inherit" }
  }

  if (input.settings.defaultModel) {
    if (!isAvailable(input.settings.defaultModel)) {
      throw new ModelPolicyError(
        "default-unavailable",
        `The default worker model ${modelKey(input.settings.defaultModel)} is not available.`,
      )
    }
    return { model: { ...input.settings.defaultModel }, source: "default" }
  }

  throw new ModelPolicyError("no-model", "No worker model policy, pin, or default is configured.")
}
