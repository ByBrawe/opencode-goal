import { randomUUID } from "node:crypto"
import { promises as fs } from "node:fs"
import path from "node:path"

export type GoalStoreConcurrencyKind =
  | "lock_timeout"
  | "lock_corrupt"
  | "lock_lost"
  | "stale_write"
  | "live_replacement"

export class GoalStoreConcurrencyError extends Error {
  readonly code = "GOAL_STORE_CONCURRENCY"

  constructor(
    readonly kind: GoalStoreConcurrencyKind,
    message: string,
    readonly file?: string,
  ) {
    super(`Goal storage concurrency error (${kind}): ${message}`)
    this.name = "GoalStoreConcurrencyError"
  }
}

interface LockOwner {
  schemaVersion: 1
  pid: number
  token: string
  acquiredAt: number
  candidateName: string
}

export interface GoalStoreProcessLease {
  token: string
  release(): Promise<void>
}

export interface GoalStoreProcessLockInput {
  lockRoot: string
  lockFile: string
  timeoutMs: number
  assertSafe(target: string): Promise<void>
}

const POLL_MS = 20
const SAFE_PATH_RACE_RETRIES = 3
const LOCK_ACCESS_RETRIES = 5

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function ownerFor(prefix: string): LockOwner {
  const token = randomUUID()
  return {
    schemaVersion: 1,
    pid: process.pid,
    token,
    acquiredAt: Date.now(),
    candidateName: `.${prefix}-${process.pid}-${token}.json`,
  }
}

function validOwner(value: unknown): value is LockOwner {
  if (!value || typeof value !== "object") return false
  const owner = value as Partial<LockOwner>
  return owner.schemaVersion === 1
    && Number.isSafeInteger(owner.pid)
    && Number(owner.pid) > 0
    && Number(owner.pid) <= 2_147_483_647
    && typeof owner.token === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(owner.token)
    && typeof owner.acquiredAt === "number"
    && Number.isFinite(owner.acquiredAt)
    && owner.acquiredAt > 0 && owner.acquiredAt <= 8.64e15
    && typeof owner.candidateName === "string"
    && (owner.candidateName === `.lock-owner-${owner.pid}-${owner.token}.json`
      || owner.candidateName === `.cleanup-owner-${owner.pid}-${owner.token}.json`)
    && path.basename(owner.candidateName) === owner.candidateName
}

function transientLockAccessError(error: unknown): boolean {
  const code = String((error as NodeJS.ErrnoException)?.code ?? "")
  return process.platform === "win32" && ["EPERM", "EACCES", "EBUSY"].includes(code)
}

async function readOwner(file: string): Promise<LockOwner | null> {
  let raw: string
  for (let attempt = 0; ; attempt += 1) {
    try {
      const stat = await fs.lstat(file)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) {
        throw new GoalStoreConcurrencyError("lock_corrupt", `unexpected lock file type or size at ${file}`, file)
      }
      raw = await fs.readFile(file, "utf8")
      if (Buffer.byteLength(raw, "utf8") > 4096) throw new GoalStoreConcurrencyError("lock_corrupt", `oversized lock owner at ${file}`, file)
      break
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOENT") return null
      // Windows can briefly deny opening a canonical hard-link while another
      // process is publishing/removing the lock. Retry only access/share errors
      // for a small bounded window. Persistent permission failures still escape
      // unchanged, and malformed owner bytes remain fail-closed below.
      if (!transientLockAccessError(error) || attempt >= LOCK_ACCESS_RETRIES) throw error
      await sleep(10 * (attempt + 1))
    }
  }

  // A link-free exclusive claim publishes an empty destination before its
  // short owner write. Do not mistake that bounded publication window for a
  // corrupt lock; a persistently empty file still fails closed.
  if (raw.length === 0) {
    for (let attempt = 0; attempt < 8 && raw.length === 0; attempt += 1) {
      await sleep(10 * (attempt + 1))
      try {
        const stat=await fs.lstat(file)
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size>4096) {
          throw new GoalStoreConcurrencyError("lock_corrupt", `unexpected lock file type or size at ${file}`, file)
        }
        raw=await fs.readFile(file,"utf8")
        if (Buffer.byteLength(raw,"utf8")>4096) throw new GoalStoreConcurrencyError("lock_corrupt", `oversized lock owner at ${file}`, file)
      }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
        throw error
      }
    }
  }

  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new GoalStoreConcurrencyError("lock_corrupt", `lock owner metadata is not valid JSON at ${file}`, file)
  }
  if (!validOwner(value)) {
    throw new GoalStoreConcurrencyError("lock_corrupt", `lock owner metadata is invalid at ${file}`, file)
  }
  return value
}

/** Read-only snapshot of the canonical lease, using the writer's owner
 * schema and safety checks. The observation grants no mutation authority. */
export async function inspectGoalStoreProcessLock(input: Pick<GoalStoreProcessLockInput, "lockFile" | "assertSafe">): Promise<{pid:number; acquiredAt:number} | null> {
  await assertSafeLockFile(input.lockFile,input.assertSafe)
  const owner=await readOwner(input.lockFile)
  return owner ? {pid:owner.pid,acquiredAt:owner.acquiredAt} : null
}

function pidAlive(pid: number): boolean {
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    return code !== "ESRCH"
  }
}

async function removeWithRetry(file: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rm(file, { force: true })
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (process.platform !== "win32" || !["EPERM", "EACCES"].includes(String(code)) || attempt >= 5) throw error
      await sleep(10 * (attempt + 1))
    }
  }
}

/**
 * The storage guard intentionally inspects existing path components. Another
 * lock contender may remove a canonical lock between the guard's lstat and
 * realpath calls. Retry only that transient ENOENT; integrity/unsafe-path
 * errors are never swallowed, and a persistently missing project root still
 * fails after the bounded retries.
 */
async function assertSafeWithRaceRetry(target: string, assertSafe: (target: string) => Promise<void>): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await assertSafe(target)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== "ENOENT" || attempt >= SAFE_PATH_RACE_RETRIES) throw error
      await Promise.resolve()
    }
  }
}

async function lstatLockFile(file: string) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fs.lstat(file)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOENT") return null
      // Windows may briefly deny metadata access to a canonical hard-link while
      // another process publishes/removes it. Bound retries to the same narrow
      // access/share errors as owner reads; persistent denials still fail closed.
      if (!transientLockAccessError(error) || attempt >= LOCK_ACCESS_RETRIES) throw error
      await sleep(10 * (attempt + 1))
    }
  }
}

/**
 * Canonical lock files are hard links to private candidate files by design.
 * On Windows, realpath() for a hard link may report a different equivalent
 * path alias (for example an 8.3 short-name ancestor), which must not be
 * mistaken for a storage escape. The parent directory remains the security
 * boundary. Existing symbolic links/junctions are still sent through the full
 * storage guard and therefore fail closed.
 */
async function assertSafeLockFile(target: string, assertSafe: (target: string) => Promise<void>): Promise<void> {
  await assertSafeWithRaceRetry(path.dirname(target), assertSafe)
  const stat = await lstatLockFile(target)
  if (!stat) return
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new GoalStoreConcurrencyError("lock_corrupt", `unexpected lock file type at ${target}`, target)
  }
}

async function createCandidate(
  lockRoot: string,
  owner: LockOwner,
  assertSafe: (target: string) => Promise<void>,
): Promise<string> {
  const candidate = path.join(lockRoot, owner.candidateName)
  await assertSafeWithRaceRetry(candidate, assertSafe)
  await fs.writeFile(candidate, `${JSON.stringify(owner)}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" })
  return candidate
}

// Some valid project volumes (exFAT/FAT/SMB) do not implement hard links.
// Keep the fully-written hard-link claim on filesystems that support it.
// O_EXCL creation is the cross-filesystem fallback: no rename or overwrite,
// and both primary locks and dead-owner cleanup elections use the same guard.
async function linkClaim(candidate: string, canonical: string, assertSafe: (target: string) => Promise<void>): Promise<boolean> {
  await assertSafeWithRaceRetry(candidate, assertSafe)
  await assertSafeLockFile(canonical, assertSafe)
  try {
    await fs.link(candidate, canonical)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "EEXIST") return false
    if (!["EISDIR", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM", "EACCES"].includes(String(code))) throw error
  }

  const contents = await fs.readFile(candidate)
  let handle: Awaited<ReturnType<typeof fs.open>>
  try {
    handle = await fs.open(canonical, "wx", 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
    throw error
  }
  try {
    await handle.writeFile(contents)
  } catch (error) {
    await handle.close().catch(() => undefined)
    await removeWithRetry(canonical).catch(() => undefined)
    throw error
  }
  await handle.close()
  return true
}

async function sameOwner(file: string, expected: LockOwner): Promise<boolean> {
  const owner = await readOwner(file)
  return owner?.token === expected.token && owner.pid === expected.pid
}

async function recoverDeadOwner(
  input: GoalStoreProcessLockInput,
  stale: LockOwner,
  depth = 0,
): Promise<boolean> {
  const cleanupFile = `${input.lockFile}.cleanup`
  const cleanup = ownerFor("cleanup-owner")
  const cleanupCandidate = await createCandidate(input.lockRoot, cleanup, input.assertSafe)
  let claimed = false
  try {
    claimed = await linkClaim(cleanupCandidate, cleanupFile, input.assertSafe)
    if (!claimed) {
      // A cleanup winner can itself crash. Recover its election through a
      // separate owner-verified election rather than unlinking a live lock.
      const existing = await readOwner(cleanupFile)
      if (existing && !pidAlive(existing.pid)) {
        if (depth >= 6) {
          throw new GoalStoreConcurrencyError("lock_timeout", "too many orphaned cleanup elections; inspect lock storage", cleanupFile)
        }
        await recoverDeadOwner({ ...input, lockFile: cleanupFile }, existing, depth + 1)
      }
      return false
    }

    // Only the process that owns the cleanup hard-link may remove a dead lock.
    // Re-read after claiming so a previously observed owner can never be used as
    // authority after the cleanup election boundary.
    await assertSafeLockFile(input.lockFile, input.assertSafe)
    const current = await readOwner(input.lockFile)
    if (!current) return true
    if (current.token !== stale.token || current.pid !== stale.pid) return false
    if (pidAlive(current.pid)) return false

    await assertSafeLockFile(input.lockFile, input.assertSafe)
    await removeWithRetry(input.lockFile)
    const staleCandidate = path.join(input.lockRoot, current.candidateName)
    await assertSafeWithRaceRetry(staleCandidate, input.assertSafe)
    await removeWithRetry(staleCandidate).catch(() => undefined)
    return true
  } finally {
    if (claimed) {
      const owner = await readOwner(cleanupFile).catch(() => null)
      if (owner?.token === cleanup.token) await removeWithRetry(cleanupFile).catch(() => undefined)
    }
    await removeWithRetry(cleanupCandidate).catch(() => undefined)
  }
}

export async function acquireGoalStoreProcessLock(input: GoalStoreProcessLockInput): Promise<GoalStoreProcessLease> {
  if (!Number.isFinite(input.timeoutMs) || input.timeoutMs < 1) throw new Error("process lock timeout must be positive")

  await assertSafeWithRaceRetry(input.lockRoot, input.assertSafe)
  await fs.mkdir(input.lockRoot, { recursive: true })
  await assertSafeWithRaceRetry(input.lockRoot, input.assertSafe)
  await assertSafeWithRaceRetry(input.lockFile, input.assertSafe)

  const owner = ownerFor("lock-owner")
  const candidate = await createCandidate(input.lockRoot, owner, input.assertSafe)
  const startedAt = performance.now()
  let acquired = false

  try {
    while (!acquired) {
      if (await linkClaim(candidate, input.lockFile, input.assertSafe)) {
        acquired = true
        break
      }

      const current = await readOwner(input.lockFile)
      if (current && !pidAlive(current.pid)) await recoverDeadOwner(input, current)

      if (performance.now() - startedAt >= input.timeoutMs) {
        throw new GoalStoreConcurrencyError(
          "lock_timeout",
          `timed out after ${input.timeoutMs}ms; another writer${current ? ` (pid ${current.pid})` : ""} may still own this Goal session's storage lease. Separate OpenCode sessions in the same project directory use independent leases.`,
          input.lockFile,
        )
      }
      await sleep(POLL_MS)
    }

    let released = false
    let releaseTask: Promise<void> | undefined
    return {
      token: owner.token,
      release: () => {
        if (released) return Promise.resolve()
        if (releaseTask) return releaseTask
        releaseTask = (async () => {
        await assertSafeLockFile(input.lockFile, input.assertSafe)
        const current = await readOwner(input.lockFile)
        if (!current || current.token !== owner.token || current.pid !== owner.pid) {
          throw new GoalStoreConcurrencyError("lock_lost", "session storage lease ownership changed before release", input.lockFile)
        }
        await assertSafeLockFile(input.lockFile, input.assertSafe)
        await removeWithRetry(input.lockFile)
        released = true
        await removeWithRetry(candidate).catch(() => undefined)
        })().finally(() => { releaseTask = undefined })
        return releaseTask
      },
    }
  } catch (error) {
    if (acquired && await sameOwner(input.lockFile, owner).catch(() => false)) {
      await removeWithRetry(input.lockFile).catch(() => undefined)
    }
    await removeWithRetry(candidate).catch(() => undefined)
    throw error
  }
}
