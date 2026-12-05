import { lstat } from "node:fs/promises"
import { MAX_LOOP_RESERVATION_BYTES, readBoundedStorageBytes } from "./bounded-read.js"
import path from "node:path"
import { GoalStoreConcurrencyError } from "./process-lock.js"

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined

/** Older Loop versions have no reservation RPC. Only inspect their exact
 * session shard, never mutate it or install/load the other plugin. Uncertain
 * admitted work is not an idle session. Ordinary inactive jobs do not block.
 */
async function readLoopReservation(directory: string, sessionID: string): Promise<string | undefined> {
  // Match the companion's existing safeID shard naming. Any reservation
  // in an aliased shard is conservatively treated as occupied.
  const shard = String(sessionID || "job").replace(/[^a-zA-Z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "job"
  let file = path.resolve(directory)
  try {
    const parts = [".opencode","opencode-loop",shard+".json"]
    for (const [index, part] of parts.entries()) {
      file = path.join(file, part)
      const stat = await lstat(file)
      if (stat.isSymbolicLink() || (index < 2 ? !stat.isDirectory() : !stat.isFile() || stat.size > MAX_LOOP_RESERVATION_BYTES)) {
        return "Loop admission storage could not be verified."
      }
    }
    const raw = await readBoundedStorageBytes(file, MAX_LOOP_RESERVATION_BYTES)
    const value = record(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw)))
    if (!Array.isArray(value?.jobs)) return "Loop admission storage could not be verified."
    const ids = new Set<string>()
    let reserved = false
    for (const raw of value.jobs) {
      const job = record(raw)
      if (!job || typeof job.id !== "string" || !job.id.trim() || ids.has(job.id)) return "Loop admission storage could not be verified."
      ids.add(job.id)
      if (job.v2Run != null) {
        const run = record(job.v2Run)
        if (!run || typeof run.id !== "string" || !run.id.trim()) return "Loop admission storage could not be verified."
        reserved = true
      }
    }
    if (reserved) return "Loop has an unresolved admission in this session."
    return undefined
  } catch (error) {
    if (record(error)?.code === "ENOENT") return undefined
    return "Loop admission storage could not be verified."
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
