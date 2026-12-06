import { createHash } from "node:crypto"
import type { CompletionAudit, EvidenceRecord, GoalClosureReceipt, GoalRequirement, GoalState } from "../domain/types.js"
import { todoPlanIsCurrent } from "../runtime/todo-plan.js"

import { latestVerificationEvidence, verificationKey } from "./retention.js"

// Retained host references must still identify a current passing observation.
// Synthetic runtime and deletion observations are not persisted in the ledger;
// recognize only their current-revision identities, binding absence references
// to the exact requirement and recorded path. Legacy metadata may omit the list.
function verifierReferencesCurrent(goal: GoalState, requirement: GoalRequirement, item: EvidenceRecord, latest: ReadonlyMap<string, EvidenceRecord>): boolean {
  const encoded = item.metadata?.hostEvidenceIDs
  if (encoded === undefined) return true
  if (typeof encoded !== "string") return false
  let references: unknown
  try { references = JSON.parse(encoded) } catch { return false }
  if (!Array.isArray(references)) return false

  // An explicit empty reference list needs actual recorded content proof.
  // Legacy records without an explicit host reference list stay readable.
  const encodedSnapshots = item.metadata?.fileSnapshots
  let snapshots: unknown[] = []
  if (encodedSnapshots !== undefined) {
    if (typeof encodedSnapshots !== "string") return false
    let decoded: unknown
    try { decoded = JSON.parse(encodedSnapshots) } catch { return false }
    if (!Array.isArray(decoded)) return false
    snapshots = decoded
  }
  const artifacts = snapshots.map(receiptArtifact)
  if (artifacts.some(artifact => artifact === undefined)) return false
  if (references.length === 0 && !artifacts.some(artifact => validDigest(artifact?.sha256))) return false
  return references.every((id: unknown) => {
    if (typeof id !== "string" || !id.trim()) return false
    const host = goal.evidence.find(record => record.id === id)
    if (host) return host.goalRevision === goal.revision && host.trust === "host" &&
      host.passed === true && latest.get(verificationKey(host)) === host
    if (id === `goal-runtime-turns-r${goal.revision}` || id === `goal-runtime-progress-r${goal.revision}`) return true
    if (!id.startsWith(`goal-absent-r${goal.revision}-`)) return false
    return snapshots.some(raw => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false
      const snapshot = raw as { path?: unknown; absent?: unknown }
      if (snapshot.absent !== true || typeof snapshot.path !== "string" || !snapshot.path.trim()) return false
      const key = sha256([goal.id, goal.revision, requirement.id, snapshot.path].join("\0")).slice(0, 18)
      return id === `goal-absent-r${goal.revision}-${key}`
    })
  })
}

function requirementProof(goal: GoalState, requirement: GoalRequirement, latest: ReadonlyMap<string, EvidenceRecord>): EvidenceRecord[] {
  return requirement.evidenceIDs
    .map((id) => goal.evidence.find((item) => item.id === id))
    .filter((item): item is NonNullable<typeof item> => Boolean(item))
    .filter((item) => {
      if (item.goalRevision !== goal.revision || item.passed !== true || item.trust === "agent" ||
          item.kind === "agent_note" || !item.requirementIDs.includes(requirement.id)) return false
      // A superseded proof pointer cannot attest a newer check or verdict.
      if ((item.trust === "host" || item.trust === "verifier") && latest.get(verificationKey(item)) !== item) return false
      if (item.trust === "verifier" && !verifierReferencesCurrent(goal, requirement, item, latest)) return false
      if (requirement.verification === "command") return item.trust === "host" && item.kind === "command" && item.source === requirement.command && item.metadata?.exitCode === 0 && validDigest(item.metadata?.outputSha256)
      if (requirement.verification === "file") return item.trust === "host" && item.kind === "file" && item.source === requirement.file && item.metadata?.exists === true && item.metadata?.regularFile === true && validDigest(item.metadata?.sha256) && (requirement.contains === undefined || item.metadata?.contains === requirement.contains)
      return item.trust === "verifier" || item.trust === "user"
    })
}

export function auditCompletion(goal: GoalState): CompletionAudit {
  if ((goal.completionMode ?? "verified") === "continuous") {
    return {
      ok: false,
      reasons: ["continuous Goal mode disables automatic completion; use /goal edit <objective> --verified to re-enable verified completion, or /goal pause / /goal clear to stop the run"],
      missingRequirementIDs: [],
    }
  }

  const reasons: string[] = []
  const missingRequirementIDs: string[] = []
  // The persistent store already rejects duplicate IDs and empty required
  // contracts. The public completion API must fail closed as well.
  const uniqueIDs = (items: Array<{id: string}>): boolean =>
    Array.isArray(items) && items.every(item => item && typeof item.id === "string" && !!item.id.trim()) &&
    new Set(items.map(item => item.id)).size === items.length
  if (!uniqueIDs(goal.requirements) || !uniqueIDs(goal.evidence)) {
    return { ok: false, reasons: ["completion contract or evidence has missing/duplicate identities"], missingRequirementIDs }
  }
  const required = goal.requirements.filter(item => item.required === true)
  if (required.length === 0) {
    return { ok: false, reasons: ["completion requires at least one required contract"], missingRequirementIDs }
  }
  // Structured goals need an objective anchor. Accept the exact source-less
  // legacy objective too (e.g. if a newer host added a structured constraint).
  if (goal.requirements.some(item => item.source !== undefined) &&
      !required.some(item => (item.source === "objective" || item.source === undefined) &&
        item.verification === "semantic" && item.text === "Objective achieved: " + goal.objective)) {
    reasons.push("the structured Goal objective is missing or no longer matches its required contract")
  }
  for (const command of goal.checks) {
    if (!required.some(item => item.verification === "command" && item.command === command)) {
      reasons.push("a configured verification command has no matching required contract: " + command)
    }
  }
  const latest = latestVerificationEvidence(goal.revision, goal.evidence)

  if (!["active", "paused", "waiting_user", "blocked", "budget_limited", "usage_limited"].includes(goal.status)) {
    reasons.push(`goal status ${goal.status} cannot enter completion audit`)
  }

  if (todoPlanIsCurrent(goal) && goal.todoPlan && (goal.todoPlan.pending > 0 || goal.todoPlan.inProgress > 0)) {
    reasons.push(`current native Todo plan still has unfinished work: ${goal.todoPlan.pending} pending, ${goal.todoPlan.inProgress} in progress`)
  }

  for (const requirement of required) {
    if (requirement.status !== "proven") {
      missingRequirementIDs.push(requirement.id)
      reasons.push(`requirement is not proven: ${requirement.text}`)
      continue
    }
    const currentEvidence = requirementProof(goal, requirement, latest)
    if (currentEvidence.length === 0) {
      missingRequirementIDs.push(requirement.id)
      reasons.push(`requirement has no current trusted evidence: ${requirement.text}`)
    }
  }

  const currentFailures = [...latest.values()].filter((item) => item.passed === false)
  if (currentFailures.length > 0) reasons.push(`${currentFailures.length} current verification result(s) are failing`)

  return { ok: reasons.length === 0, reasons, missingRequirementIDs: [...new Set(missingRequirementIDs)] }
}

type ReceiptObservation = GoalClosureReceipt["observations"][number]
type ReceiptArtifact = NonNullable<ReceiptObservation["artifacts"]>[number]

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

function validDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/i.test(value)
}

function receiptArtifact(value: unknown): ReceiptArtifact | undefined {
  if (!value || typeof value !== "object") return undefined
  const item = value as { path?: unknown; sha256?: unknown; absent?: unknown }
  if (typeof item.path !== "string" || !item.path || (item.absent !== true && !validDigest(item.sha256))) return undefined
  const normalized = item.path.replace(/\\/g, "/")
  // Keep ordinary workspace-relative paths. Hash absolute, traversal and
  // control-character-containing names without publishing their raw values.
  const safe = normalized.length <= 512 && !/^[A-Za-z]:|^\/|[\x00-\x1f\x7f]/.test(normalized)
    && !normalized.split("/").includes("..")
  return {
    ...(safe ? { path: normalized } : {}),
    pathSha256: sha256(item.path),
    ...(item.absent === true ? { absent: true as const } : { sha256: item.sha256 as string }),
  }
}

function readReceiptArray(value: unknown): unknown[] {
  if (typeof value !== "string") return []
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : []
  } catch { return [] }
}

function receiptObservation(item: EvidenceRecord): ReceiptObservation {
  const metadata = item.metadata
  const artifacts = readReceiptArray(metadata?.fileSnapshots)
    .map(receiptArtifact).filter((entry): entry is ReceiptArtifact => entry !== undefined)
  if (item.trust === "host" && item.kind === "file" && item.source) {
    const artifact = receiptArtifact({ path: item.source, sha256: metadata?.sha256, absent: metadata?.absent })
    if (artifact) artifacts.push(artifact)
  }
  const hostEvidenceIDs = [...new Set(readReceiptArray(metadata?.hostEvidenceIDs)
    .filter((id): id is string => typeof id === "string" && !!id))]
  const exitCode = metadata?.exitCode
  return {
    evidenceID: item.id,
    trust: item.trust,
    kind: item.kind,
    createdAt: item.createdAt,
    ...(item.source ? { sourceSha256: sha256(item.source) } : {}),
    ...(typeof exitCode === "number" && Number.isSafeInteger(exitCode) ? { exitCode } : {}),
    ...(validDigest(metadata?.outputSha256) ? { outputSha256: metadata.outputSha256 } : {}),
    ...(artifacts.length ? { artifacts } : {}),
    ...(hostEvidenceIDs.length ? { hostEvidenceIDs } : {}),
  }
}

/** Build only after the existing completion audit has passed. No new checks,
 * model calls, filesystem reads or authorization decisions happen here. */
function closureReceipt(goal: GoalState, now: number): GoalClosureReceipt {
  const selected = new Map<string, EvidenceRecord>()
  const latest = latestVerificationEvidence(goal.revision, goal.evidence)
  const requirements = goal.requirements.filter(item => item.required).map(requirement => {
    const proof = requirementProof(goal, requirement, latest)
    for (const item of proof) selected.set(item.id, item)
    return { requirementID: requirement.id, verification: requirement.verification, evidenceIDs: [...new Set(proof.map(item => item.id))] }
  })
  // Include the current passing configured checks and host observations
  // actually referenced by the verifier, where retained in the Goal ledger.
  // Synthetic runtime/absence references stay as IDs, not invented observations.
  for (const item of latest.values()) {
    if (item.trust === "host" && item.kind === "command" && item.passed === true && goal.checks.includes(item.source ?? "")) selected.set(item.id, item)
  }
  const hostIDs = new Set([...selected.values()].flatMap(item => receiptObservation(item).hostEvidenceIDs ?? []))
  for (const item of goal.evidence) {
    if (hostIDs.has(item.id) && item.goalRevision === goal.revision && item.trust === "host" && item.passed === true) selected.set(item.id, item)
  }
  return {
    schemaVersion: 1,
    goalID: goal.id,
    revision: goal.revision,
    completedAt: now,
    auditSnapshotSha256: sha256(completionSnapshotIdentity(goal)),
    requirements,
    observations: [...selected.values()].map(receiptObservation),
  }
}

export function completeGoal(goal: GoalState, summary: string, now = Date.now()): { goal: GoalState; audit: CompletionAudit } {
  const audit = auditCompletion(goal)
  if (!audit.ok) return { goal, audit }
  return {
    goal: { ...goal, status: "completed", completionSummary: summary.trim() || "Goal completed with verified evidence.", closureReceipt: closureReceipt(goal, now), updatedAt: now },
    audit,
  }
}

/**
 * Identity of the completion-relevant Goal snapshot.
 *
 * A verifier/check result is only valid for the exact requirements, evidence,
 * progress, revision turn baseline and current Todo plan it was computed from.
 * Progress notes, goal timestamps and non-turn usage telemetry are intentionally excluded so
 * unrelated writers can still merge without forcing a verification replay.
 */
export function completionSnapshotIdentity(goal: GoalState): string {
  return JSON.stringify({
    id: goal.id,
    sessionID: goal.sessionID,
    revision: goal.revision,
    objective: goal.objective,
    constraints: goal.constraints ?? [],
    status: goal.status,
    completionMode: goal.completionMode ?? "verified",
    requirements: goal.requirements.map((item) => ({
      id: item.id,
      text: item.text,
      required: item.required,
      status: item.status,
      evidenceIDs: item.evidenceIDs,
      verification: item.verification,
      source: item.source ?? null,
      command: item.command ?? null,
      file: item.file ?? null,
      contains: item.contains ?? null,
    })),
    evidence: goal.evidence.map((item) => ({
      id: item.id,
      kind: item.kind,
      trust: item.trust,
      goalRevision: item.goalRevision,
      // Evidence ordering uses createdAt to select the latest verification.
      createdAt: item.createdAt,
      requirementIDs: item.requirementIDs,
      source: item.source ?? null,
      passed: item.passed ?? null,
      metadata: item.metadata ?? null,
    })),
    checks: goal.checks,
    usageTurns: goal.usage.turns,
    revisionTurnBaseline: goal.revisionTurnBaseline ?? 0,
    progressRevision: goal.progressRevision,
    progressFingerprints: goal.progressFingerprints ?? [],
    todoPlan: goal.todoPlan
      ? {
          goalRevision: goal.todoPlan.goalRevision,
          digest: goal.todoPlan.digest,
          total: goal.todoPlan.total,
          pending: goal.todoPlan.pending,
          inProgress: goal.todoPlan.inProgress,
          completed: goal.todoPlan.completed,
          cancelled: goal.todoPlan.cancelled,
        }
      : null,
  })
}
