import { lstat, realpath } from "node:fs/promises"
import type { Stats } from "node:fs"
import { MAX_LOOP_RESERVATION_BYTES, readBoundedStorageBytes } from "./bounded-read.js"
import path from "node:path"
import { GoalStoreConcurrencyError } from "./process-lock.js"

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined

/** Older Loop versions have no reservation RPC. Only inspect their exact
 * session shard, never mutate it or install/load the other plugin. Uncertain
 * admitted work is not an idle session. Ordinary inactive jobs do not block.
 */
const UNVERIFIED_LOOP_RESERVATION = "Loop admission storage could not be verified."

async function readLoopReservation(directory: string, sessionID: string): Promise<string | undefined> {
  // Match the companion's existing safeID shard naming. Any reservation
  // in an aliased shard is conservatively treated as occupied.
  const shard = String(sessionID || "job").replace(/[^a-zA-Z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "job"
  const root = path.resolve(directory)
  try {
    const rootReal = await realpath(root)
    let file = rootReal
    const rootInfo = await lstat(rootReal)
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return UNVERIFIED_LOOP_RESERVATION
    const observed: Array<{file: string; info: Stats; directory: boolean}> = [{file:rootReal,info:rootInfo,directory:true}]
    const stable = async () => {
      if (path.relative(rootReal,await realpath(root)) !== "") return false
      for (const entry of observed) {
        const live = await lstat(entry.file)
        if (live.isSymbolicLink() || live.dev !== entry.info.dev || live.ino !== entry.info.ino ||
            (entry.directory ? !live.isDirectory() : !live.isFile() ||
              live.size !== entry.info.size || live.mtimeMs !== entry.info.mtimeMs || live.ctimeMs !== entry.info.ctimeMs)) return false
      }
      return true
    }
    const parts = [".opencode","opencode-loop",shard+".json"]
    for (const [index, part] of parts.entries()) {
      file = path.join(file, part)
      let info: Stats
      try { info = await lstat(file) }
      catch (error) {
        // Only an initially absent component under the same workspace and
        // storage directories can mean no peer reservation. In particular a
        // leaf that disappears between the two lstat calls is not idle.
        if (record(error)?.code !== "ENOENT" || !await stable()) return UNVERIFIED_LOOP_RESERVATION
        try { await lstat(file); return UNVERIFIED_LOOP_RESERVATION }
        catch (missing) { return record(missing)?.code === "ENOENT" ? undefined : UNVERIFIED_LOOP_RESERVATION }
      }
      const directory = index < 2
      if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile() || info.size > MAX_LOOP_RESERVATION_BYTES)) {
        return UNVERIFIED_LOOP_RESERVATION
      }
      observed.push({file,info,directory})
    }
    const raw = await readBoundedStorageBytes(file, MAX_LOOP_RESERVATION_BYTES)
    if (!await stable()) return UNVERIFIED_LOOP_RESERVATION
    const value = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)))
    if (!Array.isArray(value?.jobs)) return UNVERIFIED_LOOP_RESERVATION
    const ids = new Set<string>()
    let reserved = false
    for (const raw of value.jobs) {
      const job = record(raw)
      if (!job || typeof job.id !== "string" || !job.id.trim() || ids.has(job.id)) return UNVERIFIED_LOOP_RESERVATION
      ids.add(job.id)
      if (job.v2Run != null) {
        const run = record(job.v2Run)
        if (!run || typeof run.id !== "string" || !run.id.trim()) return UNVERIFIED_LOOP_RESERVATION
        reserved = true
      }
    }
    if (reserved) return "Loop has an unresolved admission in this session."
    return undefined
  } catch {
    return UNVERIFIED_LOOP_RESERVATION
  }
}

/** Pure read-only observation. A stalled read is not permission to acquire
 * an autonomous owner. This function never acquires the companion's lock. */
export async function persistedLoopReservation(directory: string, sessionID: string): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      readLoopReservation(directory,sessionID),
      new Promise<string>(resolve => {
        timer = setTimeout(() => resolve("Loop admission storage could not be verified."),3000)
      }),
    ])
  } finally { if (timer !== undefined) clearTimeout(timer) }
}

/** Call while the canonical Goal session process lease is held. A new native
 * Loop reservation uses that same lease before publishing its own shard. */
export async function assertNoPersistedLoopAdmission(directory: string, sessionID: string): Promise<void> {
  const reason = await persistedLoopReservation(directory,sessionID)
  if (reason) throw new GoalStoreConcurrencyError("live_replacement", reason + " Resolve the Loop admission or use a separate session.")
}
