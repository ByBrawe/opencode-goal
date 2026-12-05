import { createHash } from "node:crypto"
import { constants, promises as fs, type Stats } from "node:fs"
import path from "node:path"

// Artifact reads are separate from the Goal store limit. Large or changing
// artifacts are review conditions, never fabricated passing evidence.
export const MAX_ARTIFACT_BYTES = 16 * 1024 * 1024

export class ArtifactSnapshotError extends Error {
  constructor(message: string, readonly directory = false) {
    super(message)
    this.name = "ArtifactSnapshotError"
  }
}

function sameFile(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && b.isFile()
}

function sameIdentity(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

// The workspace root itself may be a symlink selected by the user. Resolve
// it once, then reject links/junctions underneath that resolved directory.
// Recheck path components after reading. This is a snapshot check, not a
// sandbox or an atomic transaction with another filesystem writer.
export async function readArtifactSnapshot(root: string, candidate: string): Promise<{ bytes: Buffer; sha256: string }> {
  const base = path.resolve(root)
  const relative = path.relative(base, path.resolve(base,candidate))
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) {
    throw new ArtifactSnapshotError("artifact must reference a file inside the project root")
  }
  const realRoot = await fs.realpath(base)
  const segments = relative.split(path.sep)
  const observe = async (): Promise<Array<{ file: string; info: Stats }>> => {
    const components: Array<{ file: string; info: Stats }> = []
    let file = realRoot
    const rootInfo = await fs.lstat(file)
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw new ArtifactSnapshotError("artifact root changed")
    components.push({file,info:rootInfo})
    for (const [index,segment] of segments.entries()) {
      file=path.join(file,segment)
      const info=await fs.lstat(file)
      if (info.isSymbolicLink()) throw new ArtifactSnapshotError("artifact path contains a symbolic link or junction")
      if(index===segments.length-1) {
        if(!info.isFile()) throw new ArtifactSnapshotError("artifact is not a regular file",info.isDirectory())
        if(info.size>MAX_ARTIFACT_BYTES) throw new ArtifactSnapshotError("artifact exceeds the 16 MiB verification limit")
      } else if(!info.isDirectory()) throw new ArtifactSnapshotError("artifact parent is not a directory")
      components.push({file,info})
    }
    return components
  }
  const before = await observe()
  const target = before[before.length-1]
  if (!target) throw new ArtifactSnapshotError("artifact observation is empty")
  const flags = constants.O_RDONLY | (process.platform==="win32" ? 0 : (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0))
  const handle = await fs.open(target.file,flags)
  try {
    if(!sameFile(target.info,await handle.stat())) throw new ArtifactSnapshotError("artifact changed before verification")
    const chunks: Buffer[]=[]
    let offset=0
    while(offset<=target.info.size) {
      const chunk=Buffer.allocUnsafe(Math.min(65536,target.info.size+1-offset))
      const {bytesRead}=await handle.read(chunk,0,chunk.length,offset)
      if(!bytesRead)break
      chunks.push(chunk.subarray(0,bytesRead))
      offset+=bytesRead
    }
    if(offset!==target.info.size || !sameFile(target.info,await handle.stat())) {
      throw new ArtifactSnapshotError("artifact changed during verification")
    }
    if(path.relative(realRoot,await fs.realpath(base))!=="")throw new ArtifactSnapshotError("artifact workspace changed")
    const after=await observe()
    const finalTarget=after[after.length-1]
    if(!finalTarget||before.length!==after.length||before.some((entry,index)=>{
      const observed=after[index]
      return !observed||!sameIdentity(entry.info,observed.info)
    })||!sameFile(target.info,finalTarget.info))throw new ArtifactSnapshotError("artifact path changed during verification")
    const bytes=Buffer.concat(chunks,offset)
    return {bytes,sha256:createHash("sha256").update(bytes).digest("hex")}
  } finally { await handle.close() }
}

export function artifactText(bytes: Buffer): string {
  // Match Node's previous UTF-8 string behavior for BOMs while refusing
  // replacement-character matches on malformed/binary input.
  try { return new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes) }
  catch { throw new ArtifactSnapshotError("artifact is not valid UTF-8 text") }
}
