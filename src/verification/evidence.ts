import { createHash, randomUUID } from "node:crypto"
import { ArtifactSnapshotError, artifactText, readArtifactSnapshot } from "./artifact-snapshot.js"
import type { EvidenceRecord, GoalRequirement, GoalState } from "../domain/types.js"
import { retainEvidenceRecords } from "./retention.js"

function addEvidence(goal: GoalState, evidence: EvidenceRecord): GoalState {
  const nextEvidence = retainEvidenceRecords(goal, [...goal.evidence, evidence])
  return {
    ...goal,
    evidence: nextEvidence,
    progressRevision: evidence.trust === "agent" ? goal.progressRevision : goal.progressRevision + 1,
    updatedAt: evidence.createdAt,
  }
}

function resolveRequirement(goal: GoalState, selector: string): GoalRequirement | undefined {
  const trimmed = selector.trim()
  const exact = goal.requirements.find((item) => item.id === trimmed)
  if (exact) return exact
  if (!/^[1-9]\d*$/.test(trimmed)) return undefined
  return goal.requirements[Number(trimmed) - 1]
}

export function recordAgentNote(goal: GoalState, input: { summary: string; requirementIDs?: string[]; now?: number }): GoalState {
  const now = input.now ?? Date.now()
  return addEvidence(goal, {
    id: randomUUID(),
    kind: "agent_note",
    trust: "agent",
    summary: input.summary.trim(),
    createdAt: now,
    goalRevision: goal.revision,
    requirementIDs: input.requirementIDs ?? [],
  })
}

export function recordCommandEvidence(goal: GoalState, input: {
  command: string
  exitCode: number
  output: string
  requirementIDs?: string[]
  now?: number
}): GoalState {
  const now = input.now ?? Date.now()
  const outputDigest = createHash("sha256").update(input.output).digest("hex")
  return addEvidence(goal, {
    id: randomUUID(),
    kind: "command",
    trust: "host",
    summary: `${input.command} exited ${input.exitCode}`,
    createdAt: now,
    goalRevision: goal.revision,
    requirementIDs: input.requirementIDs ?? [],
    source: input.command,
    passed: input.exitCode === 0,
    metadata: { exitCode: input.exitCode, outputSha256: outputDigest },
  })
}

export async function recordFileEvidence(goal: GoalState, input: {
  root: string
  requirementID: string
  now?: number
}): Promise<{ goal: GoalState; evidence: EvidenceRecord }> {
  const requirement = resolveRequirement(goal, input.requirementID)
  if (!requirement) throw new Error("requirement not found")
  if (requirement.verification !== "file" || !requirement.file) {
    throw new Error("requirement does not have a host-verifiable file contract")
  }
  const now = input.now ?? Date.now()
  let exists = true
  let regularFile = false
  let directory = false
  let digest = ""
  let passed = false
  let problem: string | undefined
  try {
    const snapshot = await readArtifactSnapshot(input.root,requirement.file)
    regularFile = true
    digest = snapshot.sha256
    passed = requirement.contains === undefined || artifactText(snapshot.bytes).includes(requirement.contains)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if(code==="ENOENT")exists=false
    else if(error instanceof ArtifactSnapshotError) {
      directory=error.directory
      problem=error.message
    } else throw error
  }
  const evidence: EvidenceRecord = {
    id: randomUUID(),
    kind: "file",
    trust: "host",
    summary: passed
      ? `Verified ${requirement.file}${requirement.contains === undefined ? " exists" : " contains the required text"}`
      : problem
        ? `Could not verify ${requirement.file}: ${problem}`
        : exists && !regularFile
        ? `Could not verify ${requirement.file}: path is ${directory ? "a directory" : "not a regular file"}; expected a regular file`
        : `Could not verify ${requirement.file}${requirement.contains === undefined ? " exists" : " contains the required text"}`,
    createdAt: now,
    goalRevision: goal.revision,
    requirementIDs: [requirement.id],
    source: requirement.file,
    passed,
    metadata: {
      exists,
      regularFile,
      ...(directory ? { directory: true } : {}),
      sha256: digest,
      ...(problem ? { verificationError: problem } : {}),
      ...(requirement.contains === undefined ? {} : { contains: requirement.contains }),
    },
  }
  return { goal: addEvidence(goal, evidence), evidence }
}

export function proveRequirementsFromEvidence(goal: GoalState, evidenceID: string, now = Date.now()): GoalState {
  const evidence = goal.evidence.find((item) => item.id === evidenceID)
  if (!evidence) throw new Error("evidence not found")
  if (evidence.goalRevision !== goal.revision) throw new Error("stale evidence cannot prove the current goal revision")
  if (evidence.trust === "agent") throw new Error("agent-authored evidence cannot prove a requirement")
  if (evidence.passed !== true || evidence.trust !== "host") throw new Error("a passing host result is required to prove a file or command contract")
  if (evidence.requirementIDs.length === 0) throw new Error("evidence is not linked to a requirement")

  let changed = false
  const requirements = goal.requirements.map((item) => {
    if (!evidence.requirementIDs.includes(item.id)) return item
    const contractMatches =
      (item.verification === "command" && evidence.kind === "command" && evidence.source === item.command) ||
      (item.verification === "file" && evidence.kind === "file" && evidence.source === item.file)
    if (!contractMatches) throw new Error(`evidence does not satisfy verification contract for requirement: ${item.text}`)
    changed = true
    return { ...item, status: "proven" as const, evidenceIDs: [evidence.id], updatedAt: now }
  })
  if (!changed) throw new Error("evidence does not reference a current requirement")
  const next: GoalState = {
    ...goal,
    requirements,
    progressRevision: goal.progressRevision + 1,
    updatedAt: now,
  }
  return { ...next, evidence: retainEvidenceRecords(next, next.evidence) }
}
