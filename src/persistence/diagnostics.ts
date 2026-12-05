import { promises as fs } from "node:fs"
import path from "node:path"
import type { GoalState } from "../domain/types.js"
import { GoalStoreConcurrencyError, inspectGoalStoreProcessLock } from "./process-lock.js"
import { persistedLoopReservation } from "./loop-reservation.js"
import {
  GoalSequenceIntegrityError,
  GoalSequenceStore,
  type GoalSequenceIntegrityKind,
} from "./sequence-store.js"
import { assertGoalStoragePathSafe, GoalStore, GoalStoreIntegrityError, type GoalStoreIntegrityKind } from "./store.js"

export type GoalStorageDiagnosticKind = GoalStoreIntegrityKind | GoalSequenceIntegrityKind | "lock_held" | "lock_corrupt" | "lock_unavailable" | "companion_blocked"

export interface GoalStorageDiagnosticIssue {
  scope: "live" | "archive" | "queue" | "lease" | "companion"
  kind: GoalStorageDiagnosticKind
  file: string
  detail: string
}

export interface GoalStorageDiagnosticReport {
  sessionID: string
  live: { state: "missing" } | { state: "valid"; goal: GoalState } | { state: "invalid"; issue: GoalStorageDiagnosticIssue }
  archives: { state: "valid"; count: number } | { state: "invalid"; issue: GoalStorageDiagnosticIssue }
  queue:
    | { state: "missing" }
    | { state: "valid"; count: number; generation: number }
    | { state: "invalid"; issue: GoalStorageDiagnosticIssue }
  lease:
    | { state: "free" }
    | { state: "held"; pid: number; acquiredAt: number; issue: GoalStorageDiagnosticIssue }
    | { state: "invalid"; issue: GoalStorageDiagnosticIssue }
  loopReservation?: {state:"clear" | "blocked";detail?:string}
  issues: GoalStorageDiagnosticIssue[]
}

function relativeFile(directory: string, file: string): string {
  const value = path.relative(directory, file) || path.basename(file)
  return value.split(path.sep).join("/")
}

function diagnosticIssue(
  directory: string,
  scope: GoalStorageDiagnosticIssue["scope"],
  error: GoalStoreIntegrityError | GoalSequenceIntegrityError,
): GoalStorageDiagnosticIssue {
  const marker = ` at ${error.file}: `
  const index = error.message.indexOf(marker)
  const detail = index >= 0 ? error.message.slice(index + marker.length) : error.message
  return {
    scope,
    kind: error.kind,
    file: relativeFile(directory, error.file),
    detail,
  }
}

async function fileExistsSafe(directory: string, file: string): Promise<boolean> {
  await assertGoalStoragePathSafe(directory, file)
  try {
    await fs.lstat(file)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}

async function diagnoseSessionLease(
  directory: string,
  store: GoalStore,
  sessionID: string,
): Promise<GoalStorageDiagnosticReport["lease"]> {
  const file = store.lockFileFor(sessionID)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const owner=await Promise.race([
      inspectGoalStoreProcessLock({lockFile:file,assertSafe:target=>assertGoalStoragePathSafe(directory,target)}),
      new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("Lease observation timed out")),3000)}),
    ])
    if (!owner) return {state:"free"}
    const issue:GoalStorageDiagnosticIssue={
      scope:"lease",kind:"lock_held",file:relativeFile(directory,file),
      detail:`Shared Goal/Loop session lease records pid ${owner.pid} since ${new Date(owner.acquiredAt).toISOString()}; owner liveness was not established. Other sessions use independent leases.`,
    }
    return {state:"held",pid:owner.pid,acquiredAt:owner.acquiredAt,issue}
  } catch(error) {
    if (error instanceof GoalStoreIntegrityError) throw error
    const corrupt=error instanceof GoalStoreConcurrencyError && error.kind==="lock_corrupt"
    return {state:"invalid",issue:{
      scope:"lease",kind:corrupt?"lock_corrupt":"lock_unavailable",file:relativeFile(directory,file),
      detail:corrupt?"Shared lease metadata is invalid; no lock was removed.":"Shared lease could not be observed safely; retry the diagnostic. No lock was removed.",
    }}
  } finally { if(timer!==undefined) clearTimeout(timer) }
}

export async function diagnoseGoalStorage(directory: string, sessionID: string): Promise<GoalStorageDiagnosticReport> {
  const store = new GoalStore(directory)
  const sequences = new GoalSequenceStore(directory)
  const issues: GoalStorageDiagnosticIssue[] = []

  let live: GoalStorageDiagnosticReport["live"]
  try {
    const goal = await store.load(sessionID)
    live = goal ? { state: "valid", goal } : { state: "missing" }
  } catch (error) {
    if (!(error instanceof GoalStoreIntegrityError)) throw error
    const issue = diagnosticIssue(directory, "live", error)
    issues.push(issue)
    live = { state: "invalid", issue }
  }

  let archives: GoalStorageDiagnosticReport["archives"]
  try {
    const records = await store.history(sessionID, Number.MAX_SAFE_INTEGER)
    archives = { state: "valid", count: records.length }
  } catch (error) {
    if (!(error instanceof GoalStoreIntegrityError)) throw error
    const issue = diagnosticIssue(directory, "archive", error)
    issues.push(issue)
    archives = { state: "invalid", issue }
  }

  let queue: GoalStorageDiagnosticReport["queue"]
  try {
    const file = sequences.fileFor(sessionID)
    if (!(await fileExistsSafe(directory, file))) {
      queue = { state: "missing" }
    } else {
      const sequence = await sequences.load(sessionID)
      queue = { state: "valid", count: sequence.items.length, generation: sequence.generation }
    }
  } catch (error) {
    if (!(error instanceof GoalStoreIntegrityError) && !(error instanceof GoalSequenceIntegrityError)) throw error
    const issue = diagnosticIssue(directory, "queue", error)
    issues.push(issue)
    queue = { state: "invalid", issue }
  }

  let lease: GoalStorageDiagnosticReport["lease"]
  try {
    lease = await diagnoseSessionLease(directory, store, sessionID)
  } catch (error) {
    if (!(error instanceof GoalStoreIntegrityError)) throw error
    const issue = diagnosticIssue(directory, "lease", error)
    issues.push(issue)
    lease = { state: "invalid", issue }
  }
  if (lease.state === "held" || (lease.state === "invalid" && !issues.includes(lease.issue))) issues.push(lease.issue)

  const peerReason=await persistedLoopReservation(directory,sessionID)
  const loopReservation: NonNullable<GoalStorageDiagnosticReport["loopReservation"]> = peerReason
    ? {state:"blocked",detail:peerReason} : {state:"clear"}
  if (peerReason) issues.push({
    scope:"companion",kind:"companion_blocked",file:".opencode/opencode-loop",
    detail:peerReason+" No companion files were modified.",
  })
  return { sessionID, live, archives, queue, lease, loopReservation, issues }
}

export async function scanRecoverableGoalStates(directory: string): Promise<GoalState[]> {
  const store = new GoalStore(directory)
  let names: string[]
  try {
    await assertGoalStoragePathSafe(store.directory, store.root)
    names = await fs.readdir(store.root)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    if (error instanceof GoalStoreIntegrityError) return []
    throw error
  }

  const states: GoalState[] = []
  for (const name of names) {
    if (!name.endsWith(".json")) continue
    const file = path.join(store.root, name)
    let raw: string
    try {
      await assertGoalStoragePathSafe(store.directory, file)
      raw = await fs.readFile(file, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
      if (error instanceof GoalStoreIntegrityError) continue
      throw error
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== "object") continue
    const sessionID = (parsed as { sessionID?: unknown }).sessionID
    if (typeof sessionID !== "string" || !sessionID) continue
    if (path.resolve(store.fileFor(sessionID)) !== path.resolve(file)) continue

    try {
      const goal = await store.load(sessionID)
      if (goal) states.push(goal)
    } catch (error) {
      if (error instanceof GoalStoreIntegrityError) continue
      throw error
    }
  }
  return states
}
