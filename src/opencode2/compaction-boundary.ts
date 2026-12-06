import type { GoalState } from "../domain/types.js"
import { continuationPrompt } from "../opencode/prompt.js"
import {
  openCode2ExecutionSessionID,
  openCode2ExecutionTerminal,
  type OpenCode2ExecutionTerminal,
} from "./execution-boundary.js"

type CompactionObservation = {
  ended: boolean
  executionSucceeded: boolean
  reason?: "auto" | "manual"
  inputID?: string
}

export interface OpenCode2CompactionBoundaryRuntime {
  sessions: Map<string, CompactionObservation>
}

export interface OpenCode2CompactionBoundaryResult {
  sessionID?: string
  recognized: boolean
  consumedExecution: boolean
  compactionCompleted: boolean
  compactionFailed: boolean
  compactionReason?: "auto" | "manual"
  terminal?: OpenCode2ExecutionTerminal
}

export function createOpenCode2CompactionBoundaryRuntime(): OpenCode2CompactionBoundaryRuntime {
  return { sessions: new Map() }
}

// The native SDK exposes the start/failure inputID, but compaction.ended
// in both 2.0.22 and 2.4.4 has no inputID. Compare identity whenever it is
// supplied; missing legacy fields alone cannot establish a mismatch.
function compactionIdentity(event: unknown): Pick<CompactionObservation, "reason" | "inputID"> {
  const record = (value: unknown): Record<string, unknown> | undefined =>
    value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  const item = record(event)
  const payload = record(item?.data) ?? record(item?.properties)
  const reason = payload?.reason
  const inputID = payload?.inputID
  return {
    ...(reason === "auto" || reason === "manual" ? { reason } : {}),
    ...(typeof inputID === "string" && inputID.trim() ? { inputID } : {}),
  }
}

export function observeOpenCode2CompactionBoundary(
  runtime: OpenCode2CompactionBoundaryRuntime,
  event: unknown,
): OpenCode2CompactionBoundaryResult {
  const type = typeof (event as any)?.type === "string" ? String((event as any).type) : ""
  const sessionID = openCode2ExecutionSessionID(event)
  const terminal = openCode2ExecutionTerminal(event)

  if (!sessionID) {
    return { recognized: false, consumedExecution: false, compactionCompleted: false, compactionFailed: false }
  }

  if (type === "session.compaction.started") {
    runtime.sessions.set(sessionID, { ended: false, executionSucceeded: false, ...compactionIdentity(event) })
    return {
      sessionID,
      recognized: true,
      consumedExecution: false,
      compactionCompleted: false,
      compactionFailed: false,
    }
  }

  const state = runtime.sessions.get(sessionID)
  if (!state) {
    return {
      sessionID,
      recognized: false,
      consumedExecution: false,
      compactionCompleted: false,
      compactionFailed: false,
      ...(terminal ? { terminal } : {}),
    }
  }

  if (type === "session.compaction.ended" || type === "session.compaction.failed") {
    const identity = compactionIdentity(event)
    if ((state.reason && identity.reason && state.reason !== identity.reason) ||
        (state.inputID && identity.inputID && state.inputID !== identity.inputID)) {
      // Do not let another compaction close this observation or overwrite its
      // reason. Generic execution terminals remain governed by the existing
      // boundary because their public schema has no compaction inputID.
      return { sessionID, recognized: true, consumedExecution: false, compactionCompleted: false, compactionFailed: false }
    }
    if (!state.reason && identity.reason) state.reason = identity.reason
    if (!state.inputID && identity.inputID) state.inputID = identity.inputID
  }

  if (type === "session.compaction.ended") {
    state.ended = true
    if (state.executionSucceeded) {
      runtime.sessions.delete(sessionID)
      return {
        sessionID,
        recognized: true,
        consumedExecution: false,
        compactionCompleted: true,
        compactionFailed: false,
        ...(state.reason ? { compactionReason: state.reason } : {}),
      }
    }
    return {
      sessionID,
      recognized: true,
      consumedExecution: false,
      compactionCompleted: false,
      compactionFailed: false,
    }
  }

  if (type === "session.compaction.failed") {
    runtime.sessions.delete(sessionID)
    return {
      sessionID,
      recognized: true,
      consumedExecution: false,
      compactionCompleted: false,
      compactionFailed: true,
      ...(state.reason ? { compactionReason: state.reason } : {}),
    }
  }

  if (terminal === "succeeded") {
    state.executionSucceeded = true
    if (state.ended) runtime.sessions.delete(sessionID)
    return {
      sessionID,
      recognized: true,
      consumedExecution: true,
      compactionCompleted: state.ended,
      compactionFailed: false,
      ...(state.ended && state.reason ? { compactionReason: state.reason } : {}),
      terminal,
    }
  }

  if (terminal === "failed" || terminal === "interrupted") {
    runtime.sessions.delete(sessionID)
    return {
      sessionID,
      recognized: true,
      consumedExecution: true,
      compactionCompleted: false,
      compactionFailed: true,
      ...(state.reason ? { compactionReason: state.reason } : {}),
      terminal,
    }
  }

  return {
    sessionID,
    recognized: true,
    consumedExecution: false,
    compactionCompleted: false,
    compactionFailed: false,
  }
}

export function prepareOpenCode2PostCompactionContinuation(goal: GoalState): {
  goal: GoalState
  shouldContinue: boolean
  prompt?: string
} {
  if (goal.status !== "active") return { goal, shouldContinue: false }
  return {
    goal,
    shouldContinue: true,
    prompt: continuationPrompt(goal),
  }
}
