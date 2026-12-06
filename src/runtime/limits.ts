import { pauseGoal } from "../domain/goal.js"
import type { GoalState } from "../domain/types.js"
import { modelContextCompactionReason } from "./model-context.js"

const USAGE_LIMIT_REASONS = new Set(["free_tier_limit", "account_rate_limit"])

const AMBIGUOUS_CONTEXT_ERROR_PATTERNS = [
  /invalid[_ -]?request[_ -]?error/i,
  /request contains invalid parameters/i,
  /\\binvalid parameters?\\b/i,
]

const PROMPT_OVERFLOW_PATTERNS = [
  /prompt exceeds max(?:imum)? length/i,
  /prompt (?:is )?too (?:long|large)/i,
  /prompt (?:length|tokens?|token count).*?(?:exceed|over).*?(?:limit|maximum|max)/i,
  /(?:maximum|max) context (?:length|window).*?(?:exceed|reached|too (?:long|large))/i,
  /context (?:length|window).*?(?:exceed|overflow|too (?:long|large))/i,
  /context[_ -]?length[_ -]?exceeded/i,
  /context overflow/i,
  /input length.*max_tokens.*context/i,
]

export interface HostRetryStatus {
  type?: string
  action?: {
    reason?: string
    provider?: string
    title?: string
    message?: string
    label?: string
    link?: string
  }
}

export interface HostSessionError {
  name?: string
  data?: {
    providerID?: string
    message?: string
    statusCode?: number
    isRetryable?: boolean
  }
}

function concise(value: unknown, max = 500): string {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : ""
  if (text.length <= max) return text
  return `${text.slice(0, max - 1)}…`
}

function errorText(value: unknown): string {
  if (value instanceof Error) return `${value.name}: ${value.message}`
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

export type InfrastructureFailureClass = "auth" | "permission" | "limit" | "permanent" | "transient"

/** Native structured error types and explicit credential/permission/usage
 * failures outrank vague words such as "retry", "timeout" or "unavailable".
 * Unknown transport shapes may still use the historical textual fallback. */
export function classifyInfrastructureFailure(value: unknown): InfrastructureFailureClass | undefined {
  const object = (candidate: unknown): Record<string, unknown> | undefined =>
    candidate && typeof candidate === "object" && !Array.isArray(candidate) ? candidate as Record<string, unknown> : undefined
  const outer = object(value)
  const wrapped = object(outer?.error)
  const nodes = [outer, object(outer?.data), wrapped, object(wrapped?.data)]
  const tags = nodes.flatMap(node => [node?.type, node?.name, node?.code, node?._tag])
    .filter((tag): tag is string => typeof tag === "string").map(tag => tag.trim().toLowerCase())
  const statuses = nodes.flatMap(node => [node?.status, node?.statusCode])
    .filter((status): status is number => typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599)
  // Structured errors and Error instances often carry their useful text in
  // non-enumerable fields. Do not depend solely on JSON.stringify(Error).
  const message = [typeof value === "string" ? value : "", ...nodes.map(node => node?.message)]
    .filter((text): text is string => typeof text === "string").join(" ")
  const has = (set: readonly string[]) => tags.some(tag => set.includes(tag))
  if (statuses.some(status => status === 401 || status === 403) ||
      has(["provider.auth", "providerautherror", "authentication", "authenticationerror", "unauthorized", "forbidden", "invalid_api_key"]) ||
      /\b(?:HTTP\s*(?:status\s*)?[:=]?\s*(?:401|403)|unauthori[sz]ed|forbidden|invalid API key|authentication (?:failed|required|expired|error)|(?:expired|revoked|invalid|missing) (?:API )?(?:credentials?|access tokens?)|(?:credentials?|access tokens?) (?:expired|revoked|invalid))\b/i.test(message)) return "auth"
  if (has(["permission.rejected", "permission.denied", "permissiondeniederror"]) ||
      /\b(?:permission (?:denied|rejected|revoked)|access denied)\b/i.test(message)) return "permission"
  if (statuses.includes(402) ||
      has(["provider.quota", "provider.free-limit", "provider.budget-limit", "provider.model-budget-limit",
        "provider.go-limit", "provider.chatgpt-limit", "provider.chatgpt-workspace-limit", "insufficient_quota", "quotaexceeded"]) ||
      /\b(?:insufficient[_ ]quota|quota exceeded|(?:usage|spend|budget) limit reached|payment required)\b/i.test(message)) return "limit"
  if (has(["provider.invalid-request", "provider.unsupported-operation", "provider.no-route",
        "provider.content-filter", "provider.invalid-output", "provider.unknown"]) ||
      statuses.some(status => status >= 400 && status < 500 && ![408, 425, 429].includes(status))) return "permanent"
  if (has(["provider.rate-limit", "provider.transport", "provider.internal", "provider.timeout"]) ||
      statuses.some(status => [408, 425, 429].includes(status) || status >= 500)) return "transient"
  if (nodes.some(node => node?.isRetryable === false)) return "permanent"
  return undefined
}

export function isProviderPromptOverflowError(value: unknown): boolean {
  const text = errorText(value)
  return PROMPT_OVERFLOW_PATTERNS.some((pattern) => pattern.test(text))
}

export function providerPromptOverflowReason(value: unknown, goal?: Pick<GoalState, "execution">): string | undefined {
  const explicit = isProviderPromptOverflowError(value)
  const error = value && typeof value === "object" ? value as HostSessionError : undefined
  const data = error?.data ?? {}
  const status = typeof data.statusCode === "number" ? data.statusCode : undefined
  const provider = concise(data.providerID, 80)
  const message = concise(data.message, 360) || concise(errorText(value), 360) || "Prompt exceeds the provider context limit"
  if (explicit) {
    return `Provider prompt/context limit${provider ? ` (${provider})` : ""}${status !== undefined ? ` HTTP ${status}` : ""}: ${message}`
  }

  // Some OpenAI-compatible/provider bridges collapse context overflow into a
  // generic HTTP 400 invalid_request_error. Only reinterpret that ambiguous
  // shape when independent host telemetry already shows unsafe context pressure.
  if (status !== 400 || data.isRetryable === true || !goal) return undefined
  const pressure = modelContextCompactionReason(goal, { respectAutoCompaction: false })
  if (!pressure) return undefined
  const combined = errorText(value)
  if (!AMBIGUOUS_CONTEXT_ERROR_PATTERNS.some((pattern) => pattern.test(combined))) return undefined
  return `Suspected provider prompt/context limit${provider ? ` (${provider})` : ""} HTTP 400: ${message} ${pressure}`
}

export function hostUsageLimitReason(status: HostRetryStatus): string | undefined {
  if (status?.type !== "retry") return undefined
  const action = status.action
  if (!action || !USAGE_LIMIT_REASONS.has(String(action.reason ?? ""))) return undefined
  const provider = concise(action.provider, 80)
  const title = concise(action.title, 120) || "Usage limit reached"
  const message = concise(action.message, 360)
  const detail = message && message !== title ? `${title}: ${message}` : title
  return `OpenCode provider usage limit${provider ? ` (${provider})` : ""}: ${detail}`
}

export function markUsageLimited(goal: GoalState, reason: string, now = Date.now()): GoalState {
  if (goal.status !== "active") return goal
  return { ...goal, status: "usage_limited", stopReason: concise(reason), updatedAt: now }
}

export function markPromptOverflowRecovering(goal: GoalState, reason: string, now = Date.now()): GoalState {
  if (goal.status !== "active") return goal
  const { infrastructureRecovery: _infrastructureRecovery, skipNextStallCheck: _skipNextStallCheck, ...rest } = goal
  return {
    ...rest,
    status: "active",
    stopReason: `Recovering from provider prompt/context limit with one OpenCode compaction attempt. ${concise(reason)}`,
    skipNextStallCheck: true,
    updatedAt: now,
  }
}

export function fatalProviderReason(error: HostSessionError): string | undefined {
  if (!error || typeof error !== "object") return undefined
  const name = String(error.name ?? "")
  const data = error.data ?? {}
  const message = concise(data.message, 360) || "Provider request failed"

  if (name === "ProviderAuthError" || classifyInfrastructureFailure(error) === "auth") {
    const provider = concise(data.providerID, 80)
    return `Provider authentication failed${provider ? ` (${provider})` : ""}: ${message}`
  }

  const classification = classifyInfrastructureFailure(error)
  if (classification === "permission" || classification === "limit") return `Provider request requires user review: ${message}`
  if (name !== "APIError" || (data.isRetryable !== false && classification !== "permanent")) return undefined
  const status = typeof data.statusCode === "number" ? data.statusCode : undefined
  if (status !== undefined && (status === 408 || status === 425 || status === 429 || status >= 500)) return undefined
  return `Provider request failed${status !== undefined ? ` (HTTP ${status})` : ""}: ${message}`
}

export function pauseForFatalProviderError(goal: GoalState, reason: string, now = Date.now()): GoalState {
  if (goal.status !== "active") return goal
  const paused = pauseGoal(goal, concise(reason), now)
  const { infrastructureRecovery: _infrastructureRecovery, skipNextStallCheck: _skipNextStallCheck, ...rest } = paused
  return rest
}
