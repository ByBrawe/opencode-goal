import { createHash, randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { GoalRuntimeFingerprint, GoalState, GoalUnitRotation } from "../domain/types.js"
import { stampGoalRuntimeFingerprint } from "../runtime/fingerprint.js"
import { acquireGoalStoreProcessLock, GoalStoreConcurrencyError } from "./process-lock.js"
import { assertNoPersistedLoopAdmission } from "./loop-reservation.js"
import { BoundedStorageReadError, MAX_GOAL_STORAGE_BYTES, readBoundedStorageBytes } from "./bounded-read.js"

export { GoalStoreConcurrencyError }
export type { GoalStoreConcurrencyKind } from "./process-lock.js"

export type GoalArchiveReason = "cleared" | "replaced"
export type GoalStoreIntegrityKind = "invalid_json" | "invalid_state" | "invalid_archive" | "unsafe_path"
export type GoalStoreTransitionReason = "completed" | "blocked" | "paused" | "handoff"

export class GoalStoreIntegrityError extends Error {
  readonly code = "GOAL_STORE_INTEGRITY"

  constructor(
    readonly file: string,
    readonly kind: GoalStoreIntegrityKind,
    detail: string,
  ) {
    super(`Goal storage integrity error (${kind}) at ${file}: ${detail}`)
    this.name = "GoalStoreIntegrityError"
  }
}

export interface GoalArchiveRecord {
  schemaVersion: 1
  goalID: string
  sessionID: string
  reason: GoalArchiveReason
  archivedAt: number
  goal: GoalState
}

export interface GoalHistoryPruneResult {
  keep: number
  kept: GoalArchiveRecord[]
  removed: GoalArchiveRecord[]
}

export type GoalRestoreResult =
  | { ok: true; goal: GoalState; source: GoalArchiveRecord }
  | { ok: false; reason: "not_found"; matches: [] }
  | { ok: false; reason: "ambiguous"; matches: GoalArchiveRecord[] }
  | { ok: false; reason: "live_unfinished"; current: GoalState }
  | { ok: false; reason: "already_current"; current: GoalState }
  | { ok: false; reason: "completed"; source: GoalArchiveRecord }
  | { ok: false; reason: "handoff"; source: GoalArchiveRecord }

/** Expected live identity for an authorized mutation, independent of telemetry generations. */
export type ExpectedGoalIdentity = (Pick<GoalState, "id" | "revision"> & { status?: GoalState["status"]; storageGeneration?: number }) | null

export function matchesGoalIdentity(current: GoalState | null, expected: ExpectedGoalIdentity): boolean {
  return expected === null ? current === null :
    current !== null && current.id === expected.id && current.revision === expected.revision &&
    (expected.status === undefined || current.status === expected.status) &&
    (expected.storageGeneration === undefined || storageGeneration(current) === expected.storageGeneration)
}

export interface GoalStoreOptions {
  processLockTimeoutMs?: number
  onTransition?: (goal: GoalState, reason: GoalStoreTransitionReason) => void
}

function transitionReason(status: GoalState["status"]): GoalStoreTransitionReason | undefined {
  if (status === "completed") return "completed"
  if (status === "handed_off") return "handoff"
  if (status === "blocked") return "blocked"
  if (status === "paused" || status === "waiting_user" || status === "budget_limited" || status === "usage_limited") return "paused"
  return undefined
}

function shard(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32)
}

function validGeneration(value: unknown): boolean {
  return value === undefined || (Number.isSafeInteger(value) && Number(value) >= 0)
}

function validRuntimeFingerprint(value: unknown): value is GoalRuntimeFingerprint | undefined {
  if (value === undefined) return true
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const fingerprint = value as Partial<GoalRuntimeFingerprint>
  if (typeof fingerprint.goalVersion !== "string" || !fingerprint.goalVersion.trim()) return false
  for (const optional of [fingerprint.goalBuild, fingerprint.opencodeVersion, fingerprint.pluginApiVersion, fingerprint.loopVersion]) {
    if (optional !== undefined && (typeof optional !== "string" || !optional.trim())) return false
  }
  return true
}

function validUnitRotation(value: unknown): value is GoalUnitRotation | undefined {
  if (value === undefined) return true
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const rotation = value as Partial<GoalUnitRotation>
  if (typeof rotation.command !== "string" || !rotation.command.trim()) return false
  if (rotation.freshSessionPerUnit !== true) return false
  if (typeof rotation.rootSessionID !== "string" || !rotation.rootSessionID.trim()) return false
  if (!Number.isSafeInteger(rotation.chainIndex) || Number(rotation.chainIndex) < 0) return false
  for (const optional of [rotation.currentUnit, rotation.previousSessionID, rotation.nextSessionID]) {
    if (optional !== undefined && (typeof optional !== "string" || !optional.trim())) return false
  }
  if (rotation.observedAt !== undefined && (typeof rotation.observedAt !== "number" || !Number.isFinite(rotation.observedAt) || rotation.observedAt < 0)) return false
  if (rotation.handoff !== undefined) {
    const handoff = rotation.handoff
    if (!handoff || typeof handoff !== "object") return false
    if (typeof handoff.fromSessionID !== "string" || !handoff.fromSessionID.trim()) return false
    if (typeof handoff.toSessionID !== "string" || !handoff.toSessionID.trim()) return false
    if (typeof handoff.toUnit !== "string" || !handoff.toUnit.trim()) return false
    if (handoff.fromUnit !== undefined && (typeof handoff.fromUnit !== "string" || !handoff.fromUnit.trim())) return false
    if (!["prepared", "admitted", "source_terminal", "dispatch_pending", "dispatched"].includes(String(handoff.phase))) return false
    if (typeof handoff.createdAt !== "number" || !Number.isFinite(handoff.createdAt) || handoff.createdAt < 0) return false
    if (handoff.messageID !== undefined && (typeof handoff.messageID !== "string" || !handoff.messageID.trim())) return false
    if (handoff.dispatchedAt !== undefined && (typeof handoff.dispatchedAt !== "number" || !Number.isFinite(handoff.dispatchedAt) || handoff.dispatchedAt < 0)) return false
  }
  return true
}

function validUnitRotationBinding(state: Partial<GoalState>): boolean {
  const rotation = state.unitRotation
  const status = state.status
  if (!rotation) return status !== "handoff_pending" && status !== "handed_off"

  const handoff = rotation.handoff
  if (!handoff) return status !== "handoff_pending" && status !== "handed_off"
  if (handoff.fromSessionID === handoff.toSessionID) return false

  if (state.sessionID === handoff.fromSessionID) {
    return status === "handed_off"
      && handoff.phase === "source_terminal"
      && rotation.nextSessionID === handoff.toSessionID
  }

  if (state.sessionID !== handoff.toSessionID) return false
  if (rotation.previousSessionID !== handoff.fromSessionID) return false
  if (handoff.phase === "source_terminal") return false
  if (status === "handed_off") return false
  if (status === "handoff_pending") {
    return handoff.phase === "prepared" || handoff.phase === "admitted"
  }
  if (handoff.phase === "prepared" || handoff.phase === "admitted") return false
  return handoff.phase === "dispatch_pending" || handoff.phase === "dispatched"
}

function storageGeneration(goal: GoalState | null | undefined): number {
  return goal?.storageGeneration ?? 0
}

function samePersistedGoalState(left: GoalState, right: GoalState): boolean {
  const {
    storageGeneration: _leftGeneration,
    updatedAt: _leftUpdatedAt,
    ...leftSemantic
  } = left
  const {
    storageGeneration: _rightGeneration,
    updatedAt: _rightUpdatedAt,
    ...rightSemantic
  } = right
  return isDeepStrictEqual(leftSemantic, rightSemantic)
}

const STORED_GOAL_STATUSES = new Set(["active","paused","waiting_user","blocked","budget_limited","usage_limited","handoff_pending","handed_off","completed"])
function storedObject(value: unknown): value is Record<string,unknown> {
  return value!==null && typeof value==="object" && !Array.isArray(value)
}
function storedText(value: unknown): value is string {
  return typeof value==="string" && !!value.trim()
}
function storedStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item=>typeof item==="string")
}
function storedCount(value: unknown): boolean {
  return Number.isSafeInteger(value) && Number(value)>=0
}
function storedNumber(value: unknown): boolean {
  return typeof value==="number" && Number.isFinite(value) && value>=0
}
function storedTime(value: unknown): boolean {
  return storedNumber(value) && Number(value)<=8.64e15
}
function uniqueStoredIDs(value: unknown, validate: (item: Record<string,unknown>)=>boolean): boolean {
  if (!Array.isArray(value)) return false
  const ids=new Set<string>()
  for (const item of value) {
    if (!storedObject(item) || !storedText(item.id) || ids.has(item.id) || !validate(item)) return false
    ids.add(item.id)
  }
  return true
}
function validStoredRequirement(item: Record<string,unknown>): boolean {
  return storedText(item.text) && typeof item.required==="boolean" &&
    typeof item.status==="string" && ["pending","proven","failed","unknown","blocked"].includes(item.status) &&
    typeof item.verification==="string" && ["semantic","command","file"].includes(item.verification) &&
    storedStrings(item.evidenceIDs) && storedTime(item.updatedAt) &&
    (item.verification!=="command" || storedText(item.command)) &&
    (item.verification!=="file" || storedText(item.file))
}
function validStoredEvidence(item: Record<string,unknown>): boolean {
  return typeof item.kind==="string" && ["command","file","diff","artifact","runtime","external","manual","agent_note"].includes(item.kind) &&
    typeof item.trust==="string" && ["host","verifier","user","agent"].includes(item.trust) &&
    typeof item.summary==="string" && storedTime(item.createdAt) &&
    storedCount(item.goalRevision) && storedStrings(item.requirementIDs) &&
    (item.passed===undefined || typeof item.passed==="boolean")
}
function validateState(value: unknown): GoalState | null {
  if (!value || typeof value !== "object") return null
  const state = value as Partial<GoalState>
  if (state.schemaVersion !== 1 || !storedText(state.id) || !storedText(state.sessionID) || !storedText(state.objective)) return null
  if (typeof state.status!=="string" || !STORED_GOAL_STATUSES.has(state.status) ||
      !storedCount(state.revision) || Number(state.revision)<1 ||
      !storedTime(state.createdAt) || !storedTime(state.updatedAt)) return null
  if (!uniqueStoredIDs(state.requirements,validStoredRequirement) || !state.requirements?.some(item=>item.required) ||
      !uniqueStoredIDs(state.evidence,validStoredEvidence) || !validGeneration(state.storageGeneration)) return null
  const budget=state.budget
  const usage=state.usage
  if (!storedObject(budget) || ![budget.maxTurns,budget.maxTokens,budget.maxCost,budget.maxRuntimeMs].every(storedNumber) ||
      !storedObject(usage) || ![usage.turns,usage.tokens,usage.cost,usage.runtimeMs].every(storedNumber) ||
      !storedStrings(usage.seenMessageIDs)) return null
  if (!storedStrings(state.checks) || (state.constraints!==undefined && !storedStrings(state.constraints)) ||
      !storedCount(state.progressRevision) || !storedCount(state.observedProgressRevision) || !storedCount(state.stalledTurns) ||
      !Array.isArray(state.progressNotes) || !state.progressNotes.every(note=>storedObject(note) && storedTime(note.time) &&
        typeof note.summary==="string" && typeof note.next==="string")) return null
  if (state.completionMode !== undefined && state.completionMode !== "verified" && state.completionMode !== "continuous") return null
  if (state.notifyCommand !== undefined && (typeof state.notifyCommand !== "string" || !state.notifyCommand.trim())) return null
  if (!validRuntimeFingerprint(state.runtimeFingerprint)) return null
  if (!validUnitRotation(state.unitRotation) || !validUnitRotationBinding(state)) return null
  if (state.pendingContinuation !== undefined && typeof state.pendingContinuation !== "boolean") return null
  if (state.emptyTurnCount !== undefined && (!Number.isSafeInteger(state.emptyTurnCount) || Number(state.emptyTurnCount) < 0)) return null
  if (state.lastEmptyTurnAt !== undefined && (typeof state.lastEmptyTurnAt !== "number" || !Number.isFinite(state.lastEmptyTurnAt) || state.lastEmptyTurnAt < 0)) return null
  return value as GoalState
}

export function assertValidGoalSnapshot(state: unknown, file: string): asserts state is GoalState {
  if (!validateState(state)) throw new GoalStoreIntegrityError(file,"invalid_state","refused to publish an invalid Goal snapshot")
}

function validateArchive(value: unknown, sessionID: string): GoalArchiveRecord | null {
  if (!value || typeof value !== "object") return null
  const archive = value as Partial<GoalArchiveRecord>
  if (archive.schemaVersion !== 1 || archive.sessionID !== sessionID || typeof archive.goalID !== "string") return null
  if (archive.reason !== "cleared" && archive.reason !== "replaced") return null
  if (!storedTime(archive.archivedAt)) return null
  const goal = validateState(archive.goal)
  if (!goal || goal.sessionID !== sessionID || goal.id !== archive.goalID) return null
  return { ...archive, goal } as GoalArchiveRecord
}

function schemaVersionOf(value: unknown): unknown {
  if (!value || typeof value !== "object") return undefined
  return (value as { schemaVersion?: unknown }).schemaVersion
}

function parseStoredJson(raw: string, file: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    throw new GoalStoreIntegrityError(file, "invalid_json", "file is not valid JSON")
  }
}

function stateIntegrityDetail(value: unknown): string {
  const schema = schemaVersionOf(value)
  if (schema !== 1) return `unsupported schemaVersion ${String(schema)}`
  const generation = value && typeof value === "object" ? (value as { storageGeneration?: unknown }).storageGeneration : undefined
  if (!validGeneration(generation)) return `invalid storageGeneration ${String(generation)}`
  const completionMode = value && typeof value === "object" ? (value as { completionMode?: unknown }).completionMode : undefined
  if (completionMode !== undefined && completionMode !== "verified" && completionMode !== "continuous") return `invalid completionMode ${String(completionMode)}`
  const notifyCommand = value && typeof value === "object" ? (value as { notifyCommand?: unknown }).notifyCommand : undefined
  if (notifyCommand !== undefined && (typeof notifyCommand !== "string" || !notifyCommand.trim())) return "invalid notifyCommand"
  const runtimeFingerprint = value && typeof value === "object" ? (value as { runtimeFingerprint?: unknown }).runtimeFingerprint : undefined
  if (!validRuntimeFingerprint(runtimeFingerprint)) return "invalid runtimeFingerprint"
  const state = value && typeof value === "object" ? value as Partial<GoalState> : {}
  const unitRotation = state.unitRotation
  if (!validUnitRotation(unitRotation)) return "invalid unitRotation"
  if (!validUnitRotationBinding(state)) return "invalid unitRotation handoff binding"
  const pendingContinuation = state.pendingContinuation
  if (pendingContinuation !== undefined && typeof pendingContinuation !== "boolean") return `invalid pendingContinuation ${String(pendingContinuation)}`
  const emptyTurnCount = value && typeof value === "object" ? (value as { emptyTurnCount?: unknown }).emptyTurnCount : undefined
  if (emptyTurnCount !== undefined && (!Number.isSafeInteger(emptyTurnCount) || Number(emptyTurnCount) < 0)) return `invalid emptyTurnCount ${String(emptyTurnCount)}`
  const lastEmptyTurnAt = value && typeof value === "object" ? (value as { lastEmptyTurnAt?: unknown }).lastEmptyTurnAt : undefined
  if (lastEmptyTurnAt !== undefined && (typeof lastEmptyTurnAt !== "number" || !Number.isFinite(lastEmptyTurnAt) || lastEmptyTurnAt < 0)) return `invalid lastEmptyTurnAt ${String(lastEmptyTurnAt)}`
  return "stored Goal state shape is invalid"
}

function archiveIntegrityDetail(value: unknown): string {
  const schema = schemaVersionOf(value)
  if (schema !== 1) return `unsupported archive schemaVersion ${String(schema)}`
  return "stored archive shape or session binding is invalid"
}

function isWithin(base: string, candidate: string): boolean {
  const relative = path.relative(base, candidate)
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
}

async function lstatIfPresent(file: string) {
  try {
    return await fs.lstat(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

export async function assertGoalStoragePathSafe(directory: string, target: string): Promise<void> {
  const base = path.resolve(directory)
  const resolvedTarget = path.resolve(target)
  if (!isWithin(base, resolvedTarget)) {
    throw new GoalStoreIntegrityError(target, "unsafe_path", "storage path escapes the project directory")
  }

  const baseReal = await fs.realpath(base)
  const relative = path.relative(base, resolvedTarget)
  const parts = relative.split(path.sep).filter(Boolean)
  // Walk from the canonical project root, not the caller's spelling of it.
  // On Windows the temp/project path can use an 8.3 alias (RUNNER~1) while
  // realpath() returns the long form. Mixing those spellings makes a legitimate
  // child look external even though every component belongs to the same root.
  let current = baseReal

  for (const part of parts) {
    current = path.join(current, part)
    const stat = await lstatIfPresent(current)
    if (!stat) break
    if (stat.isSymbolicLink()) {
      throw new GoalStoreIntegrityError(current, "unsafe_path", "storage path contains a symbolic link or junction")
    }

    // Do not re-run lexical containment against each realpath spelling here.
    // Every traversed component starts at the canonical project root and every
    // symlink/junction is rejected above, so a non-link child cannot escape.
    // Windows may legally return an 8.3 spelling for the root and a long-name
    // spelling for a descendant (or vice versa); comparing those strings as
    // paths produces a false "outside project" result on GitHub runners.
  }
}

/** Read a regular storage file with strict UTF-8. Malformed data must never
 * become an empty contract or silently acquire replacement characters. */
export async function readGoalStorageText(file: string): Promise<string> {
  let raw: Buffer
  try { raw = await readBoundedStorageBytes(file, MAX_GOAL_STORAGE_BYTES) }
  catch (error) {
    if (error instanceof BoundedStorageReadError) throw new GoalStoreIntegrityError(file, error.kind, error.message)
    throw error
  }
  try { return new TextDecoder("utf-8",{fatal:true,ignoreBOM:false}).decode(raw) }
  catch { throw new GoalStoreIntegrityError(file,"invalid_json","storage record is not valid UTF-8") }
}

async function readStateFile(directory: string, file: string, expectedSessionID?: string): Promise<GoalState | null> {
  await assertGoalStoragePathSafe(directory, file)
  let raw: string
  try {
    raw = await readGoalStorageText(file)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT") return null
    throw error
  }

  const value = parseStoredJson(raw, file)
  const state = validateState(value)
  if (!state) throw new GoalStoreIntegrityError(file, "invalid_state", stateIntegrityDetail(value))
  if (expectedSessionID !== undefined && state.sessionID !== expectedSessionID) {
    throw new GoalStoreIntegrityError(file, "invalid_state", `stored Goal sessionID ${state.sessionID} does not match requested session ${expectedSessionID}`)
  }
  return state
}

/** Publish a fully written same-directory temporary file. Windows sharing
 * failures are retryable; unlinking the destination is never an acceptable
 * rename fallback because it destroys the previous committed snapshot. */
export async function writeGoalStorageAtomic(directory: string, target: string, value: unknown): Promise<void> {
  await assertGoalStoragePathSafe(directory, target)
  const parent = path.dirname(target)
  await fs.mkdir(parent,{recursive:true})
  await assertGoalStoragePathSafe(directory,target)
  const payload = JSON.stringify(value,null,2) + "\n"
  if (Buffer.byteLength(payload, "utf8") > MAX_GOAL_STORAGE_BYTES) {
    throw new GoalStoreIntegrityError(target, "invalid_state", "refused to publish a storage record larger than 16 MiB")
  }
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`
  await assertGoalStoragePathSafe(directory,temp)
  let created = false
  try {
    const handle = await fs.open(temp,"wx",0o600)
    created = true
    try {
      await handle.writeFile(payload,"utf8")
      await handle.sync()
    } finally { await handle.close() }
    for (let attempt=0;;attempt++) {
      try {
        await assertGoalStoragePathSafe(directory,target)
        await fs.rename(temp,target)
        break
      } catch (error) {
        const code=String((error as NodeJS.ErrnoException)?.code ?? "")
        if (error instanceof GoalStoreIntegrityError || process.platform!=="win32" ||
            !["EPERM","EACCES","EEXIST","EBUSY"].includes(code) || attempt>=5) throw error
        await new Promise(resolve=>setTimeout(resolve,10*(attempt+1)))
      }
    }
    // Rename has committed. A directory fsync is best effort on filesystems
    // that support it; never report an already published write as rejected.
    if (process.platform!=="win32") {
      try {
        const dir=await fs.open(parent,"r")
        try { await dir.sync() } finally { await dir.close() }
      } catch {}
    }
  } finally {
    if (created) await fs.rm(temp,{force:true}).catch(()=>undefined)
  }
}

async function removeStorageFile(directory: string, target: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await assertGoalStoragePathSafe(directory, target)
      await fs.rm(target, { force: true })
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (error instanceof GoalStoreIntegrityError || process.platform !== "win32" || !["EPERM", "EACCES"].includes(String(code)) || attempt >= 5) throw error
      await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)))
    }
  }
}

export class GoalStore {
  readonly directory: string
  readonly root: string
  readonly locksRoot: string
  readonly processLockTimeoutMs: number
  readonly onTransition: ((goal: GoalState, reason: GoalStoreTransitionReason) => void) | undefined
  #locks = new Map<string, Promise<unknown>>()

  constructor(directory: string, options: GoalStoreOptions = {}) {
    this.directory = path.resolve(directory)
    this.root = path.join(this.directory, ".opencode", "goals")
    this.locksRoot = path.join(this.directory, ".opencode", "goal-locks")
    this.processLockTimeoutMs = options.processLockTimeoutMs ?? 5_000
    if (!Number.isFinite(this.processLockTimeoutMs) || this.processLockTimeoutMs < 1) throw new Error("processLockTimeoutMs must be positive")
    this.onTransition = options.onTransition
  }

  fileFor(sessionID: string): string {
    return path.join(this.root, `${shard(sessionID)}.json`)
  }

  lockFileFor(sessionID: string): string {
    return path.join(this.locksRoot, `${shard(sessionID)}.lock`)
  }

  historyRootFor(sessionID: string): string {
    return path.join(this.root, "history", shard(sessionID))
  }

  archiveFileFor(sessionID: string, goalID: string): string {
    return path.join(this.historyRootFor(sessionID), `${shard(goalID)}.json`)
  }

  async load(sessionID: string): Promise<GoalState | null> {
    return await readStateFile(this.directory, this.fileFor(sessionID), sessionID)
  }

  async list(): Promise<GoalState[]> {
    await assertGoalStoragePathSafe(this.directory, this.root)
    let names: string[]
    try {
      names = await fs.readdir(this.root)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOENT") return []
      throw error
    }

    const states: GoalState[] = []
    for (const name of names) {
      if (!name.endsWith(".json")) continue
      const file = path.join(this.root, name)
      const state = await readStateFile(this.directory, file)
      if (state) {
        if (path.resolve(this.fileFor(state.sessionID)) !== path.resolve(file)) {
          throw new GoalStoreIntegrityError(file, "invalid_state", `stored Goal sessionID ${state.sessionID} does not match its shard path`)
        }
        states.push(state)
      }
    }
    return states
  }

  async history(sessionID: string, limit = 20): Promise<GoalArchiveRecord[]> {
    const records = await this.#history(sessionID)
    return records.slice(0, Math.max(0, limit))
  }

  async pruneHistory(sessionID: string, keep: number): Promise<GoalHistoryPruneResult> {
    if (!Number.isInteger(keep) || keep < 1) throw new Error("history prune keep must be a positive integer")
    return await this.#locked(sessionID, async () => {
      // An unfinished queue publication uses an archive as a replay guard.
      // Read under this same session lease; do not prune that evidence until
      // the activation is recovered or explicitly abandoned.
      const {GoalSequenceStore}=await import("./sequence-store.js")
      const queue=await new GoalSequenceStore(this.directory).load(sessionID)
      if (queue.items.some(item=>item.activating)) throw new GoalStoreConcurrencyError("live_replacement",
        "Resolve the incomplete queue activation before pruning Goal history.",this.fileFor(sessionID))
      const records = await this.#history(sessionID)
      const kept = records.slice(0, keep)
      const removed = records.slice(keep)
      for (const record of removed) {
        await removeStorageFile(this.directory, this.archiveFileFor(sessionID, record.goalID))
      }
      return { keep, kept, removed }
    })
  }

  async restore(sessionID: string, goalIDPrefix: string, now = Date.now(), options: { expectedGoal?: ExpectedGoalIdentity } = {}): Promise<GoalRestoreResult> {
    return await this.#locked(sessionID, async () => {
      const normalized = goalIDPrefix.trim().toLowerCase()
      const records = await this.#history(sessionID)
      const matches = records.filter((record) => record.goalID.toLowerCase().startsWith(normalized))
      if (!matches.length) return { ok: false, reason: "not_found", matches: [] }
      if (matches.length > 1) return { ok: false, reason: "ambiguous", matches }

      const source = matches[0]!
      const current = await readStateFile(this.directory, this.fileFor(sessionID), sessionID)
      if (options.expectedGoal !== undefined && !matchesGoalIdentity(current, options.expectedGoal)) {
        throw new GoalStoreConcurrencyError("stale_write", "authorized Goal identity changed before restore", this.fileFor(sessionID))
      }
      if (current && current.status !== "completed") return { ok: false, reason: "live_unfinished", current }
      if (current?.id === source.goalID) return { ok: false, reason: "already_current", current }
      if (source.goal.status === "completed") return { ok: false, reason: "completed", source }
      // An archive is not authority to reopen a predecessor or an unresolved
      // handoff. Its native message/session may still belong to another owner.
      const rotation = source.goal.unitRotation
      if (["handed_off", "handoff_pending"].includes(source.goal.status) || rotation?.nextSessionID
        || (rotation?.handoff && rotation.handoff.phase !== "dispatched")) {
        return { ok: false, reason: "handoff", source }
      }

      // Restore claims the same durable ownership as a newly created Goal.
      await assertNoPersistedLoopAdmission(this.directory,sessionID)
      const nextGeneration = Math.max(storageGeneration(source.goal), storageGeneration(current)) + 1
      const restored: GoalState = {
        ...source.goal,
        status: "paused",
        stopReason: "Restored from goal history. Use /goal resume to continue.",
        storageGeneration: nextGeneration,
        updatedAt: now,
      }
      stampGoalRuntimeFingerprint(restored)
      assertValidGoalSnapshot(restored,this.fileFor(sessionID))
      if (current) await this.#archive(current, "replaced")
      await writeGoalStorageAtomic(this.directory, this.fileFor(sessionID), restored)
      this.#emitTransition(current, restored)
      return { ok: true, goal: restored, source }
    })
  }

  async save(state: GoalState, options: { expectedGoal?: ExpectedGoalIdentity } = {}): Promise<void> {
    await this.#locked(state.sessionID, async () => {
      const file = this.fileFor(state.sessionID)
      assertValidGoalSnapshot(state,file)
      const previous = await readStateFile(this.directory, file, state.sessionID)
      if (options.expectedGoal !== undefined && !matchesGoalIdentity(previous, options.expectedGoal)) {
        throw new GoalStoreConcurrencyError("stale_write", "authorized Goal identity changed before save", file)
      }
      // Goal and native Loop serialize new ownership through this existing
      // session lease. Recheck the Loop shard while locked, before any
      // archive or live write; a pre-lock RPC observation is insufficient.
      if ((!previous || previous.status === "completed") && state.status !== "completed") {
        await assertNoPersistedLoopAdmission(this.directory,state.sessionID)
      }
      const expectedGeneration = storageGeneration(state)
      let nextGeneration: number

      if (!previous) {
        if (expectedGeneration !== 0) {
          throw new GoalStoreConcurrencyError(
            "stale_write",
            `expected generation ${expectedGeneration}, but the live snapshot no longer exists`,
            file,
          )
        }
        stampGoalRuntimeFingerprint(state)
        nextGeneration = 1
      } else if (previous.id === state.id) {
        const currentGeneration = storageGeneration(previous)
        if (expectedGeneration !== currentGeneration) {
          throw new GoalStoreConcurrencyError(
            "stale_write",
            `expected generation ${expectedGeneration}, but current generation is ${currentGeneration}`,
            file,
          )
        }
        stampGoalRuntimeFingerprint(state)
        if (samePersistedGoalState(previous, state)) {
          state.storageGeneration = currentGeneration
          state.updatedAt = previous.updatedAt
          return
        }
        nextGeneration = currentGeneration + 1
      } else {
        if (previous.status !== "completed") {
          throw new GoalStoreConcurrencyError(
            "live_replacement",
            `refused to replace unfinished Goal ${previous.id} with stale/concurrent Goal ${state.id}`,
            file,
          )
        }
        if (expectedGeneration !== 0) {
          throw new GoalStoreConcurrencyError(
            "stale_write",
            `new Goal ${state.id} carried unexpected generation ${expectedGeneration} while replacing ${previous.id}`,
            file,
          )
        }
        stampGoalRuntimeFingerprint(state)
        nextGeneration = storageGeneration(previous) + 1
      }

      const persisted: GoalState = { ...state, storageGeneration: nextGeneration }
      assertValidGoalSnapshot(persisted,file)
      if (previous && previous.id!==persisted.id) await this.#archive(previous,"replaced")
      await writeGoalStorageAtomic(this.directory, file, persisted)
      state.storageGeneration = nextGeneration
      this.#emitTransition(previous, persisted)
    })
  }

  async clear(sessionID: string, options: { expectedGoal?: ExpectedGoalIdentity } = {}): Promise<void> {
    await this.#locked(sessionID, async () => {
      const file = this.fileFor(sessionID)
      const current = await readStateFile(this.directory, file, sessionID)
      if (options.expectedGoal !== undefined && !matchesGoalIdentity(current, options.expectedGoal)) {
        throw new GoalStoreConcurrencyError("stale_write", "authorized Goal identity changed before clear", file)
      }
      if (current) await this.#archive(current, "cleared")
      await removeStorageFile(this.directory, this.fileFor(sessionID))
    })
  }

  #emitTransition(previous: GoalState | null, persisted: GoalState): void {
    if (!this.onTransition) return
    if (previous && previous.id === persisted.id && previous.status === persisted.status) return
    const reason = transitionReason(persisted.status)
    if (!reason) return
    try {
      this.onTransition(persisted, reason)
    } catch {
      // Advisory notification sinks cannot affect durable persistence.
    }
  }

  async #history(sessionID: string): Promise<GoalArchiveRecord[]> {
    const historyRoot = this.historyRootFor(sessionID)
    await assertGoalStoragePathSafe(this.directory, historyRoot)
    let names: string[]
    try {
      names = await fs.readdir(historyRoot)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOENT") return []
      throw error
    }

    const records: GoalArchiveRecord[] = []
    for (const name of names) {
      if (!name.endsWith(".json")) continue
      const file = path.join(historyRoot, name)
      await assertGoalStoragePathSafe(this.directory, file)
      let raw: string
      try {
        raw = await readGoalStorageText(file)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === "ENOENT") continue
        throw error
      }
      const value = parseStoredJson(raw, file)
      const record = validateArchive(value, sessionID)
      if (!record) throw new GoalStoreIntegrityError(file, "invalid_archive", archiveIntegrityDetail(value))
      if (path.relative(this.archiveFileFor(sessionID,record.goalID),file)!=="") {
        throw new GoalStoreIntegrityError(file,"invalid_archive","archive identity does not match its canonical shard")
      }
      records.push(record)
    }
    records.sort((a, b) => b.archivedAt - a.archivedAt || b.goal.updatedAt - a.goal.updatedAt || a.goalID.localeCompare(b.goalID))
    return records
  }

  async #archive(goal: GoalState, reason: GoalArchiveReason, archivedAt = Date.now()): Promise<void> {
    const record: GoalArchiveRecord = {
      schemaVersion: 1,
      goalID: goal.id,
      sessionID: goal.sessionID,
      reason,
      archivedAt,
      goal,
    }
    await writeGoalStorageAtomic(this.directory, this.archiveFileFor(goal.sessionID, goal.id), record)
  }

  async #locked<T>(sessionID: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.#locks.get(sessionID) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(async () => {
      const lease = await acquireGoalStoreProcessLock({
        lockRoot: this.locksRoot,
        lockFile: this.lockFileFor(sessionID),
        timeoutMs: this.processLockTimeoutMs,
        assertSafe: async (target) => await assertGoalStoragePathSafe(this.directory, target),
      })
      try {
        return await fn()
      } finally {
        await lease.release()
      }
    })
    this.#locks.set(sessionID, next)
    try {
      return await next
    } finally {
      if (this.#locks.get(sessionID) === next) this.#locks.delete(sessionID)
    }
  }
}

export type FreshGoalMutationResult = {
  goal: GoalState
  wrote: boolean
}

const DEFAULT_GOAL_MUTATION_ATTEMPTS = 6
const MAX_GOAL_MUTATION_ATTEMPTS = 8

function resolveGoalMutationAttempts(value: number | undefined): number {
  if (value === undefined) return DEFAULT_GOAL_MUTATION_ATTEMPTS
  if (!Number.isInteger(value) || value < 1 || value > MAX_GOAL_MUTATION_ATTEMPTS) {
    throw new RangeError(`maxAttempts must be an integer between 1 and ${MAX_GOAL_MUTATION_ATTEMPTS}`)
  }
  return value
}

/**
 * Apply a caller-owned mutation against the freshest persisted snapshot.
 *
 * Every plugin wrapper can observe host events and tool completions in
 * parallel. A writer that loaded an older snapshot must not surface a
 * GoalStoreConcurrencyError just because another wrapper committed first.
 * Re-load and re-apply the mutation (including its id/revision/status guards)
 * instead, while still propagating lock, integrity and live-replacement
 * failures unchanged. The store-level generation check remains authoritative.
 * Mutators must be pure/re-entrant: they can run once per stale collision.
 */
export async function mutateGoal(
  store: GoalStore,
  sessionID: string,
  mutate: (goal: GoalState) => GoalState | null | Promise<GoalState | null>,
  options: { maxAttempts?: number } = {},
): Promise<FreshGoalMutationResult | null> {
  const maxAttempts = resolveGoalMutationAttempts(options.maxAttempts)
  let lastStale: GoalStoreConcurrencyError | undefined
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const current = await store.load(sessionID)
    if (!current) return null
    const next = await mutate(current)
    if (!next) return { goal: current, wrote: false }
    try {
      await store.save(next)
      return { goal: next, wrote: true }
    } catch (error) {
      if (error instanceof GoalStoreConcurrencyError && error.kind === "stale_write") {
        lastStale = error
        continue
      }
      throw error
    }
  }
  throw lastStale ?? new Error("Goal state kept changing while applying a fresh mutation")
}
