import type { GoalInfrastructureRecoveryKind, GoalState } from "../domain/types.js"
import {
  classifyInfrastructureFailure,
  fatalProviderReason,
  pauseForFatalProviderError,
  providerPromptOverflowReason,
  type HostSessionError,
} from "../runtime/limits.js"
import {
  enterInfrastructureRecovery,
  isTransientInfrastructureError,
} from "../runtime/infrastructure-recovery.js"

export interface OpenCode2HostLimitRuntime {
  successEpochBySession: Map<string, number>
  compactionReasonBySession: Map<string, string>
  compactionAttemptBySession: Map<string, {
    goalID: string
    revision: number
    successEpoch: number
  }>
}

export type OpenCode2FailureDisposition =
  | { kind: "overflow"; reason: string; goal: GoalState }
  | { kind: "transient"; reason: string; goal: GoalState }
  | { kind: "fatal"; reason: string; goal: GoalState }
  | { kind: "ignore"; goal: GoalState }

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return undefined
}

function numeric(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined
}

export function createOpenCode2HostLimitRuntime(): OpenCode2HostLimitRuntime {
  return {
    successEpochBySession: new Map(),
    compactionReasonBySession: new Map(),
    compactionAttemptBySession: new Map(),
  }
}

export function clearOpenCode2HostLimitSession(
  runtime: OpenCode2HostLimitRuntime,
  sessionID: string,
): void {
  runtime.successEpochBySession.delete(sessionID)
  runtime.compactionReasonBySession.delete(sessionID)
  runtime.compactionAttemptBySession.delete(sessionID)
}

export function markOpenCode2OwnedExecutionSuccess(
  runtime: OpenCode2HostLimitRuntime,
  sessionID: string,
): void {
  runtime.successEpochBySession.set(
    sessionID,
    (runtime.successEpochBySession.get(sessionID) ?? 0) + 1,
  )
  runtime.compactionAttemptBySession.delete(sessionID)
}

export function observeOpenCode2CompactionReason(
  runtime: OpenCode2HostLimitRuntime,
  sessionID: string,
  event: unknown,
): void {
  const item = record(event)
  const type = firstString(item?.type)
  if (type !== "session.compaction.started" && type !== "session.compaction.ended") return
  const data = record(item?.data)
  const properties = record(item?.properties)
  const reason = firstString(data?.reason, properties?.reason)
  if (reason) runtime.compactionReasonBySession.set(sessionID, reason)
}

export function consumeOpenCode2CompactionReason(
  runtime: OpenCode2HostLimitRuntime,
  sessionID: string,
): string | undefined {
  const reason = runtime.compactionReasonBySession.get(sessionID)
  runtime.compactionReasonBySession.delete(sessionID)
  return reason
}

export function observeOpenCode2NativeCompaction(
  runtime: OpenCode2HostLimitRuntime,
  goal: GoalState,
): { repeatedWithoutOwnedSuccess: boolean } {
  const sessionID = goal.sessionID
  const successEpoch = runtime.successEpochBySession.get(sessionID) ?? 0
  const previous = runtime.compactionAttemptBySession.get(sessionID)
  const repeatedWithoutOwnedSuccess = Boolean(
    previous
    && previous.goalID === goal.id
    && previous.revision === goal.revision
    && previous.successEpoch === successEpoch
  )

  runtime.compactionAttemptBySession.set(sessionID, {
    goalID: goal.id,
    revision: goal.revision,
    successEpoch,
  })
  return { repeatedWithoutOwnedSuccess }
}

export function repeatedOpenCode2CompactionReason(): string {
  return "OpenCode auto-compacted the same Goal revision again before any successful Goal-owned execution completed. Goal state is preserved to prevent an unbounded compaction/continuation loop. Run /compact if needed, then /goalx resume."
}

export function normalizeOpenCode2ProviderFailure(error: unknown): HostSessionError {
  const item = record(error)
  const data = record(item?.data)
  const status = numeric(item?.status) ?? numeric(item?.statusCode) ?? numeric(data?.statusCode) ?? numeric(data?.status)
  const message = firstString(item?.message, data?.message, typeof error === "string" ? error : undefined) ?? (() => {
    try { return JSON.stringify(error) ?? String(error) } catch { return String(error) }
  })()
  const providerID = firstString(item?.providerID, data?.providerID)
  const retryable = isTransientInfrastructureError(error)

  return {
    name: classifyInfrastructureFailure(error) === "auth" ? "ProviderAuthError" : "APIError",
    data: {
      ...(providerID ? { providerID } : {}),
      message,
      ...(status !== undefined ? { statusCode: status } : {}),
      isRetryable: retryable,
    },
  }
}

// Native OpenCode already retries requests internally. Bound the additional
// Goal-owned wakes across provider and pre-admission transport failures.
export const MAX_NATIVE_INFRASTRUCTURE_RETRIES = 5
export const MAX_NATIVE_RETRY_AFTER_MS = 15 * 60_000

export function enterNativeInfrastructureRecovery(
  goal: GoalState,
  input: { kind: GoalInfrastructureRecoveryKind; reason: string; error?: unknown; now?: number },
): GoalState {
  if (goal.status !== "active") return goal
  const now = input.now ?? Date.now()
  const previous = goal.infrastructureRecovery
  if (previous && (!Number.isSafeInteger(previous.attempt) || previous.attempt < 1 ||
      !Number.isFinite(previous.startedAt) || previous.startedAt < 0 || previous.startedAt > now ||
      previous.attempt >= MAX_NATIVE_INFRASTRUCTURE_RETRIES)) {
    return pauseForFatalProviderError(goal,
      "Native Goal recovery retry limit reached or recovery record is invalid. Inspect the provider and session, then /goalx resume if appropriate.", now)
  }
  const item = record(input.error)
  const nested = record(item?.error)
  const requested = [item?.retryAfterMs, record(item?.data)?.retryAfterMs, nested?.retryAfterMs, record(nested?.data)?.retryAfterMs]
    .filter(value => value !== undefined)
  let minimumDelay = 0
  for (const value of requested) {
    // A bad or excessively long provider delay is not permission to retry
    // sooner. Stop for review rather than clamp a server's requested wait.
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > MAX_NATIVE_RETRY_AFTER_MS) {
      return pauseForFatalProviderError(goal,
        "Native provider retry delay exceeds the supported recovery window or is invalid. Inspect the provider before /goalx resume.", now)
    }
    minimumDelay = Math.max(minimumDelay, value)
  }
  // Changing failure category does not start a fresh budget. A successful
  // owned execution or explicit resume clears the existing recovery record.
  const streak = previous && previous.kind !== input.kind
    ? { ...goal, infrastructureRecovery: { ...previous, kind: input.kind } }
    : goal
  const recovering = enterInfrastructureRecovery(streak, { kind: input.kind, reason: input.reason, now })
  const recovery = recovering.infrastructureRecovery
  if (!recovery) return recovering
  return { ...recovering, infrastructureRecovery: { ...recovery, nextRetryAt: Math.max(recovery.nextRetryAt, now + minimumDelay) } }
}

export function classifyOpenCode2ExecutionFailure(
  goal: GoalState,
  error: unknown,
  now = Date.now(),
): OpenCode2FailureDisposition {
  if (goal.status !== "active") return { kind: "ignore", goal }

  const normalized = normalizeOpenCode2ProviderFailure(error)
  const classification = classifyInfrastructureFailure(error)
  // Credential, permission and quota stops must not be relabelled as
  // context overflow or network recovery by incidental provider text.
  if (classification === "auth" || classification === "permission" || classification === "limit") {
    const reason = fatalProviderReason(normalized) ?? `Provider request requires user review (${classification}): ${normalized.data?.message ?? "Provider request failed"}`
    return { kind: "fatal", reason, goal: pauseForFatalProviderError(goal, reason, now) }
  }
  const overflow = providerPromptOverflowReason(normalized, goal)
  if (overflow) {
    return {
      kind: "overflow",
      reason: overflow,
      goal: pauseForFatalProviderError(
        goal,
        overflow + " OpenCode native compaction did not recover this Goal-owned execution. Goal state is preserved. Run /compact, then /goalx resume.",
        now,
      ),
    }
  }

  if (isTransientInfrastructureError(error)) {
    const reason = normalized.data?.message ?? "Transient provider failure"
    const recovered = enterNativeInfrastructureRecovery(goal, { kind: "provider_retry", reason, error, now })
    return recovered.status === "active"
      ? { kind: "transient", reason, goal: recovered }
      : { kind: "fatal", reason: recovered.stopReason ?? reason, goal: recovered }
  }

  const fatal = fatalProviderReason(normalized) ?? (classification === "permanent" ? `Provider request requires user review: ${normalized.data?.message ?? "Provider request failed"}` : undefined)
  if (fatal) {
    return {
      kind: "fatal",
      reason: fatal,
      goal: pauseForFatalProviderError(goal, fatal, now),
    }
  }

  return { kind: "ignore", goal }
}
