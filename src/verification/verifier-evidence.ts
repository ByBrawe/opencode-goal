import { createHash } from "node:crypto"
import { promises as fs } from "node:fs"
import path from "node:path"
import type { EvidenceRecord, GoalState } from "../domain/types.js"
import { latestVerificationEvidence } from "./retention.js"
import type { SemanticEvidenceRef, SemanticFileSnapshot, SemanticRequirementResult } from "./semantic.js"
import { explicitFileTargets, requestsDeletion } from "./semantic-targets.js"
import { artifactText, readArtifactSnapshot } from "./artifact-snapshot.js"

export const DEFAULT_VERIFIER_TIMEOUT_MS = 60_000

export class SemanticVerifierUnavailableError extends Error {
  readonly code = "SEMANTIC_VERIFIER_UNAVAILABLE"

  constructor(message: string) {
    super(message)
    this.name = "SemanticVerifierUnavailableError"
  }
}

function currentRevisionTurns(goal: GoalState, currentMessageID?: string): number {
  const baseline = Math.max(0, goal.revisionTurnBaseline ?? 0)
  const completed = Math.max(0, goal.usage.turns - baseline)
  const current = currentMessageID && !goal.usage.seenMessageIDs.includes(currentMessageID) ? 1 : 0
  return completed + current
}

export function semanticVerifierHostEvidence(goal: GoalState, currentMessageID?: string): EvidenceRecord[] {
  const turns = currentRevisionTurns(goal, currentMessageID)
  const mutations = goal.progressFingerprints?.length ?? 0
  const runtime: EvidenceRecord[] = [
    {
      id: `goal-runtime-turns-r${goal.revision}`,
      kind: "runtime",
      trust: "host",
      summary: `Host-observed Goal-owned assistant turns for the current revision, including the current completion turn when applicable: ${turns}.`,
      createdAt: goal.updatedAt,
      goalRevision: goal.revision,
      requirementIDs: [],
      source: "goal-runtime",
      passed: true,
      metadata: { turns },
    },
    {
      id: `goal-runtime-progress-r${goal.revision}`,
      kind: "runtime",
      trust: "host",
      summary: `Host-observed distinct workspace mutation fingerprints for the current revision: ${mutations}.`,
      createdAt: goal.updatedAt,
      goalRevision: goal.revision,
      requirementIDs: [],
      source: "goal-runtime",
      passed: true,
      metadata: { mutations, progressRevision: goal.progressRevision },
    },
  ]
  // Present only the latest passing result for each verification identity.
  // Preserve ledger order before applying the context budget; a superseded
  // pass is not evidence even when the newer result is unknown or failed.
  const current = new Set(latestVerificationEvidence(goal.revision, goal.evidence).values())
  const persisted = goal.evidence
    .filter((item) => current.has(item) && item.trust === "host" && item.passed === true)
    .slice(-28)
  return [...runtime, ...persisted]
}


/**
 * Verify a negative filesystem assertion without trusting a model or a stale
 * diff claim. A symlink/junction in the path is never accepted as absence.
 * Missing ancestors count as absence of the target; permissions/errors do not.
 */
async function hostVerifiedAbsence(root: string, candidate: string): Promise<boolean> {
  const base = path.resolve(root)
  const relative = path.relative(base, resolveInside(root, candidate))
  // A missing workspace is not evidence that a requested artifact was deleted.
  // As in positive artifact verification, a user-selected root link may resolve
  // to a real directory, but links beneath that directory are not accepted.
  const realRoot = await fs.realpath(base)
  const observe = async () => {
    const rootInfo = await fs.lstat(realRoot)
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return undefined
    const parents = [rootInfo]
    let cursor = realRoot
    const segments = relative.split(path.sep)
    for (const [index, segment] of segments.entries()) {
      cursor = path.join(cursor, segment)
      try {
        const info = await fs.lstat(cursor)
        if (info.isSymbolicLink() || index === segments.length - 1 || !info.isDirectory()) return undefined
        parents.push(info)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { missing: cursor, parents }
        throw error
      }
    }
    return undefined
  }
  const before = await observe()
  if (!before) return false
  const after = await observe()
  if (!after || before.missing !== after.missing || before.parents.length !== after.parents.length) return false
  // Reject replacement of a parent or a changed directory observation during
  // the absence check. This remains a bounded snapshot, not an atomic lease.
  if (before.parents.some((info, index) => {
    const current = after.parents[index]
    return !current || info.dev !== current.dev || info.ino !== current.ino ||
      info.mtimeMs !== current.mtimeMs || info.ctimeMs !== current.ctimeMs
  })) return false
  return path.relative(realRoot, await fs.realpath(base)) === ""
}

/**
 * The verifier cannot quote a file that was deleted. Supply explicit host-
 * observed absence evidence only for named paths in delete/remove objectives.
 * The evidence is rechecked after the verifier returns to close race windows.
 */
export async function collectHostAbsenceEvidence(root: string, goal: GoalState): Promise<EvidenceRecord[]> {
  const observations: EvidenceRecord[] = []
  for (const requirement of goal.requirements) {
    if (!requirement.required || requirement.verification !== "semantic" || !requestsDeletion(requirement.text)) continue
    for (const file of explicitFileTargets(requirement.text)) {
      let absent = false
      try { absent = await hostVerifiedAbsence(root, file) } catch { /* fail closed */ }
      if (!absent) continue
      const key = createHash("sha256").update([goal.id, goal.revision, requirement.id, file].join("\0")).digest("hex").slice(0, 18)
      observations.push({
        id: "goal-absent-r" + goal.revision + "-" + key,
        kind: "file",
        trust: "host",
        summary: "Host verified the requested removal target " + file + " is absent from the current workspace (symlinks are not accepted).",
        createdAt: Date.now(),
        goalRevision: goal.revision,
        requirementIDs: [requirement.id],
        source: file,
        passed: true,
        metadata: { absent: true, exists: false },
      })
    }
  }
  return observations
}

export function semanticVerificationPrompt(goal: GoalState, auditToken: string, hostEvidenceRecords: EvidenceRecord[]): string {
  const semantic = goal.requirements.filter((item) => item.required && item.verification === "semantic")
  const hostEvidence = hostEvidenceRecords
    .map((item) => `- [${item.id}] ${item.summary}`)
    .join("\n") || "- none"
  const request = JSON.stringify({
    auditToken,
    goalID: goal.id,
    revision: goal.revision,
    objective: goal.objective,
    requirements: semantic.map((item) => ({ id: item.id, text: item.text })),
  }, null, 2)
  return `Independently audit the semantic requirements for an OpenCode goal.\n\nThe goal executor's claims are not proof. Inspect the current workspace yourself using only read/search tools. Never edit files, run shell commands, delegate tasks, or mutate goal state. Preserve the full requested scope.\n\nVerdicts:\n- proven: current authoritative workspace evidence directly establishes the requirement. Support proven verdicts with exact file excerpts as {path, quote} and/or IDs of current passing host evidence. The host will independently re-read file quotes and validate every host-evidence ID.\n- failed: current evidence directly contradicts the requirement.\n- unknown: evidence is missing, indirect, ambiguous, external, or would require executing a command you cannot run.\n\nPrefer a current passing host-evidence ID when it directly establishes the requirement. Deletion-only objectives may cite a host-verified missing-path record when listed below; runtime mutation counters cannot prove that a named file is absent. Host-verified absence will be rechecked after your verdict. Never cite unrelated passing checks or files as proof of a different deliverable.\n\nWhen citing a file, use a path relative to the workspace root (for example docs/file.md) or an absolute path with its leading root/drive intact; never strip the leading slash or drive prefix. Quote only literal text that exists inside that file. Never copy read-tool line numbers, path headers, XML/Markdown wrappers, labels, or explanatory prose into the quote.\n\nDo not treat a vague statement, plan, TODO, changelog claim, or unverified test claim as proof. Host-run verification evidence, when present below, may be used only for what it actually establishes. A path without an exact quote is not proof, and an unknown host-evidence ID is not proof. Temporal/process requirements such as doing an action across N distinct turns are not proven by a final file value alone: use the host runtime turn/progress evidence below and return unknown or failed when the requested cadence/count is not established.\n\nHost evidence:\n${hostEvidence}\n\nVerification request:\n${request}\n\nCall opencode_goal_verifier_result exactly once with the auditToken and one result for every listed requirement. Do not return a success verdict outside that tool.`
}

function resolveInside(root: string, candidate: string): string {
  const base = path.resolve(root)
  const resolved = path.resolve(base, candidate)
  const relative = path.relative(base, resolved)
  if (!relative || relative === ".") throw new Error("verifier evidence must reference a file inside the project root")
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) throw new Error("verifier evidence path escapes the project root")
  return resolved
}

function evidenceQuoteCandidates(value: string): string[] {
  const source = value.trim()
  const candidates = new Set<string>()
  const add = (candidate: string) => {
    const trimmed = candidate.trim()
    if (trimmed) candidates.add(trimmed)
  }
  add(source)
  add(source.split(/\r?\n/).map((line) => line.replace(/^\s*\d+:\s?/, "")).join("\n"))
  if (source.length >= 2) {
    const first = source[0]
    const last = source[source.length - 1]
    if (first === last && (first === "\"" || first === "'" || first === "`")) add(source.slice(1, -1))
  }
  return [...candidates]
}

function droppedRootQualifiedRelative(root: string, candidate: string): string | undefined {
  if (path.isAbsolute(candidate)) return undefined
  const base = path.resolve(root)
  const anchor = path.parse(base).root
  const rootWithoutAnchor = path.normalize(base.slice(anchor.length))
  const normalizedCandidate = path.normalize(candidate)
  if (!rootWithoutAnchor || normalizedCandidate === rootWithoutAnchor) return undefined
  if (!normalizedCandidate.startsWith(rootWithoutAnchor + path.sep)) return undefined
  const relative = path.relative(rootWithoutAnchor, normalizedCandidate)
  if (!relative || relative === "." || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return undefined
  return relative
}

function matchEvidenceQuote(content: string, candidates: string[]): string | undefined {
  // Store only a literal excerpt from the named file. Handle CRLF as an
  // alternate literal spelling, not arbitrary whitespace normalization.
  for (const candidate of candidates) {
    for (const literal of [candidate,candidate.replace(/\r?\n/g,"\r\n"),candidate.replace(/\r\n/g,"\n")]) {
      if(content.includes(literal))return literal
    }
  }
  return undefined
}

export async function corroborateSemanticVerifierEvidence(
  root: string,
  goal: GoalState,
  results: SemanticRequirementResult[],
  hostEvidenceRecords: EvidenceRecord[],
): Promise<SemanticRequirementResult[]> {
  const cache = new Map<string, { content: string; sha256: string }>()
  let cachedBytes=0
  const maximumCachedBytes=64*1024*1024
  const hostEvidenceByID = new Map(hostEvidenceRecords.map((item) => [item.id, item]))
  if(hostEvidenceByID.size!==hostEvidenceRecords.length)throw new Error("ambiguous host evidence IDs")
  const readCurrentFile = async (absolute: string) => {
    let cached = cache.get(absolute)
    if (!cached) {
      const snapshot=await readArtifactSnapshot(root,absolute)
      if(cachedBytes+snapshot.bytes.length>maximumCachedBytes)throw new Error("semantic artifact snapshot budget exceeded; narrow the audit")
      cached = { content:artifactText(snapshot.bytes),sha256:snapshot.sha256 }
      cachedBytes+=snapshot.bytes.length
      cache.set(absolute, cached)
    }
    return cached
  }
  const output: SemanticRequirementResult[] = []
  for (const result of results) {
    const requirement=goal.requirements.find(item=>item.required&&item.verification==="semantic"&&item.id===result.requirementID)
    if(!requirement)throw new Error("verifier returned an unknown semantic requirement")
    const evidence: SemanticEvidenceRef[] = []
    const hostEvidenceIDs = new Set(result.hostEvidenceIDs.map((item) => item.trim()).filter(Boolean))
    for (const item of result.evidence) {
      const relativePath = item.path.trim()
      const requestedQuote = item.quote.trim()
      if (!relativePath || !requestedQuote) throw new Error("verifier evidence requires a non-empty path and exact quote")
      if (relativePath.length > 500 || requestedQuote.length > 1200) throw new Error("verifier evidence reference is too large")
      // A nonexistent/outside path is not evidence for a different artifact.
      let absolute = resolveInside(root, relativePath)
      let cached: { content: string; sha256: string }
      try {
        cached = await readCurrentFile(absolute)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        const recoveredRelative = code === "ENOENT" ? droppedRootQualifiedRelative(root, relativePath) : undefined
        if (!recoveredRelative) throw error
        absolute = resolveInside(root, recoveredRelative)
        cached = await readCurrentFile(absolute)
      }
      const quoteCandidates = evidenceQuoteCandidates(requestedQuote)
      const quote = matchEvidenceQuote(cached.content, quoteCandidates)
      if (!quote) throw new Error(`verifier evidence quote was not found in ${relativePath}`)
      evidence.push({ path: path.relative(path.resolve(root),absolute), quote, sha256: cached.sha256 })
    }
    const normalizedHostEvidenceIDs = [...hostEvidenceIDs]
    const hostFileSnapshots: SemanticFileSnapshot[] = []
    for (const id of normalizedHostEvidenceIDs) {
      const hostEvidence = hostEvidenceByID.get(id)
      if (!hostEvidence || hostEvidence.goalRevision !== goal.revision || hostEvidence.trust !== "host" || hostEvidence.passed !== true) {
        throw new Error(`verifier referenced invalid or non-passing host evidence: ${id}`)
      }

      // Missing-path evidence is a snapshot fact. If the file is recreated
      // during verification, no earlier absence observation can authorize done.
      if (hostEvidence.metadata?.absent === true) {
        if (!hostEvidence.requirementIDs.includes(requirement.id) || hostEvidence.kind !== "file" || !hostEvidence.source || !await hostVerifiedAbsence(root, hostEvidence.source)) {
          throw new Error("host-verified deletion target is no longer absent: " + (hostEvidence.source || id))
        }
        hostFileSnapshots.push({ path: hostEvidence.source, absent: true })
      } else if (hostEvidence.kind === "file") {
        const expected = hostEvidence.metadata?.sha256
        if (!hostEvidence.source || typeof expected !== "string" || !/^[a-f0-9]{64}$/i.test(expected)) {
          throw new Error("host file evidence has no verifiable content digest: " + id)
        }
        const current = await readCurrentFile(resolveInside(root, hostEvidence.source))
        if (current.sha256 !== expected) throw new Error("host file evidence changed: " + hostEvidence.source)
        hostFileSnapshots.push({ path: hostEvidence.source, sha256: expected })
      }
    }
    if (result.verdict === "proven" && evidence.length === 0 && normalizedHostEvidenceIDs.length === 0) {
      throw new Error("proven semantic requirement lacks current corroborated evidence")
    }
    output.push({ ...result, evidence, hostEvidenceIDs: normalizedHostEvidenceIDs, hostFileSnapshots })
  }
  return output
}

/** Re-read every current verifier file/absence snapshot just before native
 * completion. A changed or unreadable artifact triggers a fresh audit, not done.
 * Non-file proofs (for example host-observed runtime counts) remain supported.
 */
export async function semanticFileSnapshotsCurrent(root: string, goal: GoalState): Promise<boolean> {
  const checked = new Map<string, string>()
  try {
    for (const requirement of goal.requirements) {
      if (!requirement.required || requirement.verification !== "semantic" || requirement.status !== "proven") continue
      for (const id of requirement.evidenceIDs) {
        const evidence = goal.evidence.find((item) => item.id === id)
        if (!evidence || evidence.goalRevision !== goal.revision || evidence.trust !== "verifier" ||
            evidence.passed !== true || !evidence.requirementIDs.includes(requirement.id)) continue
        const encoded = evidence.metadata?.fileSnapshots
        if (typeof encoded !== "string") return false
        const snapshots: unknown = JSON.parse(encoded)
        if (!Array.isArray(snapshots)) return false
        for (const item of snapshots) {
          if (!item || typeof item.path !== "string") return false
          if (item.absent === true) {
            if (!await hostVerifiedAbsence(root, item.path)) return false
            continue
          }
          if (typeof item.sha256 !== "string" || !/^[a-f0-9]{64}$/i.test(item.sha256)) return false
          const absolute = resolveInside(root, item.path)
          let digest = checked.get(absolute)
          if (!digest) {
            digest = (await readArtifactSnapshot(root,absolute)).sha256
            checked.set(absolute, digest)
          }
          if (digest !== item.sha256) return false
        }
      }
    }
    return true
  } catch {
    return false
  }
}
