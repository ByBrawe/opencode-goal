/**
 * Read-only health hints derived from durable observations.
 * A quiet Goal is not proof of a stuck model or permission to resume.
 */
type HealthInput = {
  status: string
  createdAt?: number
  updatedAt?: number
  stopReason?: string
  sessionID?: string
  revision?: number
  revisionStartedAt?: number
  activeSince?: number
  hostProgressObservation?: unknown
  pendingContinuation?: boolean
  infrastructureRecovery?: {kind?: string; reason?: string; nextRetryAt?: number}
  unitRotation?: {handoff?: {phase?: string}}
}

export const GOAL_QUIET_REVIEW_MS = 30 * 60_000
const RETRY_OVERDUE_MS = 5 * 60_000

function timestamp(value: unknown, now: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= now && value <= 8.64e15 ? value : undefined
}

/** Only the structured host field is authoritative for advisory age. A
 * user/agent-authored progress note may have any prefix; never infer provenance
 * or refresh the health clock from its text. Older snapshots remain readable. */
export function currentHostProgress(goal: HealthInput, now = Date.now()): {observedAt:number;source:string} | undefined {
  const value=goal.hostProgressObservation
  if (!value || typeof value!=="object" || Array.isArray(value)) return undefined
  const record=value as Record<string,unknown>
  if (!goal.sessionID || !Number.isSafeInteger(goal.revision) ||
      record.sessionID!==goal.sessionID || record.goalRevision!==goal.revision) return undefined
  const observedAt=timestamp(record.observedAt,now)
  if (observedAt===undefined || typeof record.source!=="string" || !record.source.trim()) return undefined
  const started=timestamp(goal.revisionStartedAt,now)
  if (started!==undefined && observedAt<started) return undefined
  return {observedAt,source:record.source.replace(/[\u0000-\u001f\u007f-\u009f]/g," ").slice(0,100)}
}

function elapsed(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000)
  return minutes < 1 ? "less than 1m" : minutes < 60 ? minutes + "m" : Math.floor(minutes / 60) + "h " + (minutes % 60) + "m"
}

export function describeGoalHealth(goal: HealthInput, now = Date.now()): {status: "recorded" | "waiting" | "review"; detail: string} {
  if (goal.status === "waiting_user") return {status:"waiting",detail:"Waiting for user input; no automatic wake is implied."}
  if (goal.status === "handoff_pending") return {status:"review",detail:"Unresolved session handoff. Inspect the successor session before resuming."}
  if (goal.status === "paused") {
    // Fatal provider/compaction failures can clear infrastructureRecovery
    // when they pause the Goal. Only the explicit user-pause marker is a
    // known intentional wait; older or unrecognized reasons need review.
    if (!goal.infrastructureRecovery?.kind && goal.stopReason === "paused by user") {
      return {status:"waiting",detail:"Goal was paused by the user. No automatic continuation is implied."}
    }
    return {status:"review",detail:"Goal is paused; inspect the recorded stop reason, provider and native session before using the host-native resume command. No automatic continuation is authorized."}
  }
  if (["blocked","budget_limited","usage_limited"].includes(goal.status)) return {status:"review",detail:"Goal is "+goal.status+". Resolve the recorded blocker or limit before resuming; no autonomous continuation is authorized by this status."}
  if (goal.status === "handed_off") return {status:"recorded",detail:"Ownership moved to the successor session. Do not restart this predecessor."}
  if (goal.status !== "active") return {status:"recorded",detail:"Persisted state: " + goal.status + ". Check the recorded stop reason before resuming."}
  const recovery = goal.infrastructureRecovery
  if (recovery?.kind) {
    const retry = recovery.nextRetryAt
    if (typeof retry === "number" && Number.isFinite(retry) && retry > now && retry <= 8.64e15) {
      return {status:"waiting",detail:"Recorded retry window: " + new Date(retry).toISOString() + ". Not proof that a live timer exists."}
    }
    if (typeof retry === "number" && Number.isFinite(retry) && retry > 0 && retry <= now && retry <= 8.64e15 && now - retry < RETRY_OVERDUE_MS) {
      return {status:"waiting",detail:"Recorded retry is due. Check the session if recovery does not proceed."}
    }
    return {status:"review",detail:"Recovery has no confirmed future retry window. Inspect the native session and provider before resuming."}
  }
  const phase = goal.unitRotation?.handoff?.phase
  if (phase && phase !== "dispatched") return {status:"review",detail:"Session handoff is unresolved (" + phase + "). Inspect the source and successor."}
  const lastHost = currentHostProgress(goal,now)?.observedAt
  const started=timestamp(goal.revisionStartedAt,now) ??
    (goal.revision===1 ? timestamp(goal.createdAt,now) : undefined)
  const active=timestamp(goal.activeSince,now)
  const activation=active!==undefined && (started===undefined || active>=started) ? active : undefined
  const observationStart=activation??started
  const observedSinceActivation=lastHost!==undefined && (observationStart===undefined || lastHost>=observationStart)
  const baseline=observedSinceActivation?lastHost:observationStart
  const lastUpdate = timestamp(goal.updatedAt,now)
  const age = baseline === undefined ? undefined : now - baseline
  const quiet = lastUpdate === undefined ? "" : " Last state update " + elapsed(now-lastUpdate) + " ago."
  const hostDetail=lastHost===undefined ? "No recent host progress timestamp is available."
    : "Last recorded host progress " + elapsed(now-lastHost) + " ago." + (observedSinceActivation?"":" (before this activation).")
  if (age !== undefined && age >= GOAL_QUIET_REVIEW_MS) {
    return {status:"review",detail:(observedSinceActivation?hostDetail:"No recorded host progress since "+(activation!==undefined?"activation":"revision start")+" ("+elapsed(age)+").") + quiet + " Inspect the native session; this is not proof of a stalled execution."}
  }
  if (baseline === undefined && (lastUpdate === undefined || now-lastUpdate >= GOAL_QUIET_REVIEW_MS)) {
    return {status:"review",detail:"No trustworthy progress or activation timestamp is available." + quiet + " Inspect the native session; no live execution or stall is confirmed."}
  }
  if (goal.pendingContinuation) return {status:"waiting",detail:"Continuation marker is pending; not proof of a running model." + quiet}
  return {status:"recorded",detail:hostDetail + quiet + " Live execution is not verified."}
}
