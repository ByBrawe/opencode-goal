import { closeSync, fstatSync, lstatSync, openSync, readSync, promises as fs, type Stats } from "node:fs"

// Keep runtime, archive, queue and advisory readers on the same boundary.
export const MAX_GOAL_STORAGE_BYTES = 16 * 1024 * 1024
export const MAX_LOOP_RESERVATION_BYTES = 8_000_000

export class BoundedStorageReadError extends Error {
  constructor(readonly kind: "unsafe_path" | "invalid_state", detail: string) {
    super(detail)
    this.name = "BoundedStorageReadError"
  }
}

function checkRegular(info: Stats, maximum: number): void {
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new BoundedStorageReadError("unsafe_path", "storage record is not a regular file")
  }
  if (info.size > maximum) {
    throw new BoundedStorageReadError("invalid_state", "storage record exceeds the " + maximum + " byte limit")
  }
}

function checkOpened(before: Stats, opened: Stats, maximum: number): void {
  checkRegular(opened, maximum)
  if (before.dev !== opened.dev || before.ino !== opened.ino) {
    throw new BoundedStorageReadError("unsafe_path", "storage record changed identity during open")
  }
}

function checkLength(length: number, maximum: number): void {
  if (length > maximum) {
    throw new BoundedStorageReadError("invalid_state", "storage record grew beyond the " + maximum + " byte limit")
  }
}

// Read at most maximum + 1 bytes even when the file grows after stat().
export async function readBoundedStorageBytes(file: string, maximum: number): Promise<Buffer> {
  const before = await fs.lstat(file)
  checkRegular(before, maximum)
  const handle = await fs.open(file, "r")
  try {
    checkOpened(before, await handle.stat(), maximum)
    const chunks: Buffer[] = []
    let offset = 0
    while (offset <= maximum) {
      const chunk = Buffer.allocUnsafe(Math.min(65536, maximum + 1 - offset))
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset)
      if (!bytesRead) break
      chunks.push(chunk.subarray(0, bytesRead))
      offset += bytesRead
    }
    checkLength(offset, maximum)
    return Buffer.concat(chunks, offset)
  } finally { await handle.close() }
}

export function readBoundedStorageBytesSync(file: string, maximum: number): Buffer {
  const before = lstatSync(file)
  checkRegular(before, maximum)
  const fd = openSync(file, "r")
  try {
    checkOpened(before, fstatSync(fd), maximum)
    const chunks: Buffer[] = []
    let offset = 0
    while (offset <= maximum) {
      const chunk = Buffer.allocUnsafe(Math.min(65536, maximum + 1 - offset))
      const bytesRead = readSync(fd, chunk, 0, chunk.length, offset)
      if (!bytesRead) break
      chunks.push(chunk.subarray(0, bytesRead))
      offset += bytesRead
    }
    checkLength(offset, maximum)
    return Buffer.concat(chunks, offset)
  } finally { closeSync(fd) }
}
