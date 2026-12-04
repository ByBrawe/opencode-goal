import type { GoalState } from "../domain/types.js"
import { proveRequirementsFromEvidence, recordFileEvidence } from "./evidence.js"

export async function verifyDeclaredFiles(goal: GoalState, root: string): Promise<GoalState> {
  let next = goal
  for (const requirement of next.requirements.filter((item) => item.verification === "file" && item.file)) {
    const checked = await recordFileEvidence(next, { root, requirementID: requirement.id })
    next = checked.goal
    if (checked.evidence.passed) {
      next = proveRequirementsFromEvidence(next, checked.evidence.id)
    } else {
      const now = checked.evidence.createdAt
      next = {
        ...next,
        requirements: next.requirements.map((item) => item.id === requirement.id ? { ...item, status: "failed" as const, updatedAt: now } : item),
        updatedAt: now,
      }
    }
  }
  return next
}

/** Compare content snapshots as well as pass/fail status, ignoring evidence IDs/times. */
export function fileRequirementOutcomes(goal: GoalState): string {
  return JSON.stringify(goal.requirements
    .filter((item) => item.verification === "file")
    .map((item) => {
      const evidence = [...goal.evidence].reverse().find((entry) =>
        entry.goalRevision === goal.revision && entry.trust === "host" && entry.kind === "file"
        && entry.source === item.file && entry.requirementIDs.includes(item.id))
      return [item.id, item.status, evidence?.passed ?? null, evidence?.metadata?.sha256 ?? null,
        evidence?.metadata?.exists ?? null, evidence?.metadata?.regularFile ?? null]
    }))
}
