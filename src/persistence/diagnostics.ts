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
import { assertGoalStoragePathSafe, readGoalStorageText, GoalStore, GoalStoreIntegrityError, type GoalStoreIntegrityKind } from "./store.js"

export type GoalStorageDiagnosticKind = GoalStoreIntegrityKind | GoalSequenceIntegrityKind | "lock_held" | "lock_corrupt" | "lock_unavailable" | "companion_blocked" | "storage_unavailable" | "activation_pending"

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
    | { state: "valid"; count: number; generation: number; activationPending?: boolean }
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

// Read-only diagnostic deadlines do not cancel an already issued filesystem
// operation. They prevent a stalled section from hiding other observations.
async function observeStorage<T>(read: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      Promise.resolve().then(read),
      new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("Storage observation timed out")),3000)}),
    ])
  } finally {if(timer!==undefined)clearTimeout(timer)}
}

function storageIssue(directory: string, scope: GoalStorageDiagnosticIssue["scope"], file: string, error: unknown): GoalStorageDiagnosticIssue {
  if(error instanceof GoalStoreIntegrityError || error instanceof GoalSequenceIntegrityError) return diagnosticIssue(directory,scope,error)
  const detail=(error instanceof Error?error.message:String(error)).replace(/[\u0000-\u001f\u007f-\u009f]/g," ").slice(0,400)
  return {scope,kind:"storage_unavailable",file:relativeFile(directory,file),detail:detail+"; no files were modified."}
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
  // Independent, read-only observations: one inaccessible shard cannot
  // suppress the lease, companion or other storage diagnostics.
  const readLive=async ():Promise<GoalStorageDiagnosticReport["live"]>=>{
    try {
      const goal=await observeStorage(()=>store.load(sessionID))
      return goal?{state:"valid",goal}:{state:"missing"}
    } catch(error) {return {state:"invalid",issue:storageIssue(directory,"live",store.fileFor(sessionID),error)}}
  }
  const readArchives=async ():Promise<GoalStorageDiagnosticReport["archives"]>=>{
    try {
      const records=await observeStorage(()=>store.history(sessionID,Number.MAX_SAFE_INTEGER))
      return {state:"valid",count:records.length}
    } catch(error) {return {state:"invalid",issue:storageIssue(directory,"archive",store.historyRootFor(sessionID),error)}}
  }
  const readQueue=async ():Promise<GoalStorageDiagnosticReport["queue"]>=>{
    const file=sequences.fileFor(sessionID)
    try {
      return await observeStorage(async ()=>{
        if(!await fileExistsSafe(directory,file))return {state:"missing"} as const
        const sequence=await sequences.load(sessionID)
        return {state:"valid",count:sequence.items.length,generation:sequence.generation,activationPending:sequence.items.some(item=>item.activating)} as const
      })
    } catch(error) {return {state:"invalid",issue:storageIssue(directory,"queue",file,error)}}
  }
  const readLease=async ():Promise<GoalStorageDiagnosticReport["lease"]>=>{
    try {return await diagnoseSessionLease(directory,store,sessionID)}
    catch(error) {return {state:"invalid",issue:storageIssue(directory,"lease",store.lockFileFor(sessionID),error)}}
  }
  const [live,archives,queue,lease,peerReason]=await Promise.all([
    readLive(),readArchives(),readQueue(),readLease(),persistedLoopReservation(directory,sessionID)
  ])
  const issues:GoalStorageDiagnosticIssue[]=[]
  for(const section of [live,archives,queue,lease]) {
    if(section.state==="invalid" || section.state==="held")issues.push(section.issue)
  }
  if(queue.state==="valid" && queue.activationPending)issues.push({
    scope:"queue",kind:"activation_pending",file:relativeFile(directory,sequences.fileFor(sessionID)),
    detail:"Queue activation checkpoint remains unresolved. Use next to recover or remove/clear the queued entry; do not prune the history first."
  })
  const loopReservation: NonNullable<GoalStorageDiagnosticReport["loopReservation"]>=peerReason
    ?{state:"blocked",detail:peerReason}:{state:"clear"}
  if(peerReason)issues.push({scope:"companion",kind:"companion_blocked",file:".opencode/opencode-loop",detail:peerReason+" No companion files were modified."})
  return {sessionID,live,archives,queue,lease,loopReservation,issues}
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
      raw = await readGoalStorageText(file)
    } catch (error) {
      if (error instanceof GoalStoreIntegrityError || ["ENOENT","EACCES","EPERM","EBUSY","EIO","EISDIR","ENOTDIR"].includes(String((error as NodeJS.ErrnoException)?.code))) continue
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
      if (error instanceof GoalStoreIntegrityError || ["ENOENT","EACCES","EPERM","EBUSY","EIO","EISDIR","ENOTDIR"].includes(String((error as NodeJS.ErrnoException)?.code))) continue
      throw error
    }
  }
  return states
}
