import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, promises as fs, type Stats } from "node:fs"

// Keep runtime, archive, queue and advisory readers on the same boundary.
export const MAX_GOAL_STORAGE_BYTES = 16 * 1024 * 1024
export const MAX_LOOP_RESERVATION_BYTES = 8_000_000

export class BoundedStorageReadError extends Error {
  constructor(readonly kind: "unsafe_path" | "invalid_state", detail: string) {
    super(detail)
    this.name = "BoundedStorageReadError"
  }
}

// Nonblocking, no-follow opens avoid waiting on a substituted FIFO or
// following a substituted leaf symlink on hosts that support these flags.
const readFlags = constants.O_RDONLY | (process.platform === "win32" ? 0 : (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0))

function checkRegular(info: Stats, maximum: number): void {
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new BoundedStorageReadError("unsafe_path", "storage record is not a regular file")
  }
  if (info.size > maximum) {
    throw new BoundedStorageReadError("invalid_state", "storage record exceeds the " + maximum + " byte limit")
  }
}

function checkSnapshot(before: Stats, observed: Stats, maximum: number): void {
  checkRegular(observed, maximum)
  if (before.dev !== observed.dev || before.ino !== observed.ino) {
    throw new BoundedStorageReadError("unsafe_path", "storage record changed identity during read")
  }
  if (before.size !== observed.size || before.mtimeMs !== observed.mtimeMs || before.ctimeMs !== observed.ctimeMs) {
    throw new BoundedStorageReadError("invalid_state", "storage record changed during read")
  }
}

function checkLength(length: number, maximum: number, expected: number): void {
  if (length > maximum) {
    throw new BoundedStorageReadError("invalid_state", "storage record grew beyond the " + maximum + " byte limit")
  }
  if (length !== expected) {
    throw new BoundedStorageReadError("invalid_state", "storage record changed length during read")
  }
}

function rethrowAfterObservation(error: unknown): never {
  // Only the initial lstat may report an absent record. Losing a previously
  // observed record is not permission to initialize or overwrite state.
  if (error instanceof Error && "code" in error &&
      (error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === "ELOOP")) {
    throw new BoundedStorageReadError("unsafe_path", "storage record disappeared or changed path during read")
  }
  throw error
}

// Read at most maximum + 1 bytes even when the file grows after stat().
// Verify both the opened file and the current pathname before using the bytes.
export async function readBoundedStorageBytes(file: string, maximum: number): Promise<Buffer> {
  const before = await fs.lstat(file)
  checkRegular(before, maximum)
  try {
    const handle = await fs.open(file, readFlags)
    try {
      checkSnapshot(before, await handle.stat(), maximum)
      const chunks: Buffer[] = []
      let offset = 0
      while (offset <= maximum) {
        const chunk = Buffer.allocUnsafe(Math.min(65536, maximum + 1 - offset))
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset)
        if (!bytesRead) break
        chunks.push(chunk.subarray(0, bytesRead))
        offset += bytesRead
      }
      checkLength(offset, maximum, before.size)
      checkSnapshot(before, await handle.stat(), maximum)
      checkSnapshot(before, await fs.lstat(file), maximum)
      return Buffer.concat(chunks, offset)
    } finally { await handle.close() }
  } catch (error) { rethrowAfterObservation(error) }
}

export function readBoundedStorageBytesSync(file: string, maximum: number): Buffer {
  const before = lstatSync(file)
  checkRegular(before, maximum)
  try {
    const fd = openSync(file, readFlags)
    try {
      checkSnapshot(before, fstatSync(fd), maximum)
      const chunks: Buffer[] = []
      let offset = 0
      while (offset <= maximum) {
        const chunk = Buffer.allocUnsafe(Math.min(65536, maximum + 1 - offset))
        const bytesRead = readSync(fd, chunk, 0, chunk.length, offset)
        if (!bytesRead) break
        chunks.push(chunk.subarray(0, bytesRead))
        offset += bytesRead
      }
      checkLength(offset, maximum, before.size)
      checkSnapshot(before, fstatSync(fd), maximum)
      checkSnapshot(before, lstatSync(file), maximum)
      return Buffer.concat(chunks, offset)
    } finally { closeSync(fd) }
  } catch (error) { rethrowAfterObservation(error) }
}
