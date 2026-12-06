import type { EvidenceRecord, GoalState } from "../domain/types.js"

export const EVIDENCE_RETENTION_LIMIT = 500

/** A semantic verdict belongs to a requirement, regardless of the medium
 * used to prove it. Other host/verifier checks retain their distinct kinds.
 * Keep trust and requirement ID boundaries explicit, including in retention. */
export function verificationKey(item: EvidenceRecord): string {
  const kind = item.trust === "verifier" && item.source === "semantic-verifier" &&
    (item.kind === "file" || item.kind === "runtime") ? "semantic-verdict" : item.kind
  return JSON.stringify([item.trust, kind, item.source ?? null, [...new Set(item.requirementIDs)].sort()])
}

/** Single definition of the current result used by both retention and audit.
 * For equal timestamps, the later ledger entry supersedes the earlier one. */
export function latestVerificationEvidence(revision: number, evidence: EvidenceRecord[]): Map<string, EvidenceRecord> {
  const latest = new Map<string, EvidenceRecord>()
  for (const item of evidence) {
    if (item.goalRevision !== revision) continue
    if (item.trust !== "host" && item.trust !== "verifier") continue
    if (item.kind === "agent_note") continue
    const key = verificationKey(item)
    const previous = latest.get(key)
    if (!previous || item.createdAt >= previous.createdAt) latest.set(key, item)
  }
  return latest
}

/**
 * Evidence retention is a bounded cache, not an authority boundary. The normal
 * target remains 500 records, but correctness-critical records are pinned:
 *
 * - current-revision trusted evidence still referenced by a requirement; and
 * - the latest current-revision host/verifier result for each verification key; and
 * - retained passing host observations cited by pinned passing verifier records.
 *
 * If the pinned set itself exceeds the target, retain every pin rather than
 * silently weakening completion auditing. In the common case, fill the
 * remaining slots with the newest unpinned records while preserving order.
 */
export function retainEvidenceRecords(
  goal: GoalState,
  evidence: EvidenceRecord[],
  limit = EVIDENCE_RETENTION_LIMIT,
): EvidenceRecord[] {
  const boundedLimit = Math.max(0, Math.floor(limit))
  if (evidence.length <= boundedLimit) return evidence

  const byID = new Map(evidence.map((item) => [item.id, item]))
  const pinned = new Set<string>()

  for (const requirement of goal.requirements) {
    for (const id of requirement.evidenceIDs) {
      const item = byID.get(id)
      if (!item) continue
      if (item.goalRevision !== goal.revision || item.trust === "agent") continue
      pinned.add(item.id)
    }
  }

  const latestVerification = latestVerificationEvidence(goal.revision, evidence)
  for (const item of latestVerification.values()) pinned.add(item.id)

  // The accepted semantic verdict can cite a passing host command/file
  // record which is no longer the latest of its kind. Retaining just the
  // verdict would leave an unverifiable dangling link in its closure receipt.
  // Never synthesize observations for runtime-only IDs or stale revisions.
  for (const id of [...pinned]) {
    const item = byID.get(id)
    if (item?.trust !== "verifier" || item.passed !== true) continue
    const raw = item.metadata?.hostEvidenceIDs
    if (typeof raw !== "string") continue
    try {
      const references: unknown = JSON.parse(raw)
      if (!Array.isArray(references)) continue
      for (const reference of references) {
        if (typeof reference !== "string") continue
        const host = byID.get(reference)
        if (host?.goalRevision === goal.revision && host.trust === "host" && host.passed === true) pinned.add(host.id)
      }
    } catch { /* malformed historical metadata is not new evidence */ }
  }

  if (pinned.size >= boundedLimit) {
    return evidence.filter((item) => pinned.has(item.id))
  }

  const remaining = boundedLimit - pinned.size
  const recentUnpinned = evidence
    .filter((item) => !pinned.has(item.id))
    .slice(-remaining)
  const keep = new Set([...pinned, ...recentUnpinned.map((item) => item.id)])
  return evidence.filter((item) => keep.has(item.id))
}
