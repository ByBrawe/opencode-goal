import { lstat, readFile } from "node:fs/promises"
import path from "node:path"

type PeerHost = {
  app?: { version?: string }
  location?: { directory?: string }
  rpc?: unknown
}
type PeerClient = Record<string, (input: {sessionID:string}, options?: {signal:AbortSignal}) => Promise<unknown>>
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const input = {type:"object",additionalProperties:false,properties:{sessionID:{type:"string",minLength:1,maxLength:256}},required:["sessionID"]}
const nativeGoal = {id:"opencode.goal",methods:{get:{input,output:{anyOf:[{type:"null"},{type:"object"}]}}},events:{}}
const loopReservation = {id:"bybrawe-opencode-loop-status",methods:{reservation:{input,output:{
  type:"object",additionalProperties:false,properties:{schemaVersion:{type:"integer",const:1},sessionID:{type:"string"},directory:{type:"string"},reserved:{type:"boolean"},reason:{type:"string",maxLength:100}},
  required:["schemaVersion","sessionID","directory","reserved","reason"],
}}},events:{}}

function supportsNativeGoal(version: string): boolean {
  const match = version.match(/(?:^|[^0-9])(\d+)\.(\d+)\.(\d+)(?:$|[^0-9])/)
  if (!match) return true
  const [major,minor,patch] = match.slice(1).map(Number)
  return major! > 2 || (major === 2 && (minor! > 2 || (minor === 2 && patch! >= 1)))
}
function rpcUnavailable(error: unknown): boolean {
  const item = record(error)
  return [item?.type, record(item?.data)?.type, record(item?.error)?.type].some(type => type === "rpc.unavailable" || type === "rpc.method_not_found")
}
async function withinPeerDeadline<T>(request: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("Companion ownership query timed out"))
      controller.abort()
    }, 3000)
  })
  try {
    // Some older host implementations may not settle on abort. Still bound
    // the caller's wait; an unknown owner must block lifecycle mutation.
    const query = Promise.resolve().then(() => request(controller.signal))
    return await Promise.race([query, deadline])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function readPeer(ctx: PeerHost, definition: object, method: string, sessionID: string): Promise<unknown> {
  const rpc = ctx.rpc as (definition: object) => PeerClient
  return withinPeerDeadline(signal => rpc.call(ctx, definition)[method]!({sessionID}, {signal}))
}

/** Older Loop versions have no reservation RPC. Only inspect their exact
 * session shard, never mutate it or install/load the other plugin. Uncertain
 * admitted work is not an idle session. Ordinary inactive jobs do not block.
 */
async function legacyLoopAdmission(directory: string, sessionID: string): Promise<string | undefined> {
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(sessionID) || sessionID.startsWith("-") || sessionID.endsWith("-") || sessionID === "." || sessionID === "..") return "Loop session identity could not be checked."
  let file = path.resolve(directory)
  try {
    const parts = [".opencode","opencode-loop",sessionID+".json"]
    for (const [index, part] of parts.entries()) {
      file = path.join(file, part)
      const stat = await lstat(file)
      if (stat.isSymbolicLink() || (index < 2 ? !stat.isDirectory() : !stat.isFile() || stat.size > 8_000_000)) {
        return "Loop admission storage could not be verified."
      }
    }
    const value = record(JSON.parse(await readFile(file,"utf8")))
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

export function actionNeedsCompanionCheck(action: string): boolean {
  // Pause/edit/clear may interrupt a native execution. A budget patch or
  // queue activation can re-arm a previously stopped Goal.
  return ["create","edit","resume","pause","clear","next","budget","restore"].includes(action)
}

export async function companionReservation(ctx: PeerHost, directory: string, sessionID: string): Promise<string | undefined> {
  if (!path.isAbsolute(directory) || !sessionID || sessionID.length > 256) return "Companion session location could not be verified."
  const rpc = typeof ctx.rpc === "function"
  const knownVersion = typeof ctx.app?.version === "string" ? ctx.app.version : ""
  if (rpc && ctx.location?.directory && path.relative(path.resolve(ctx.location.directory), path.resolve(directory)) !== "") {
    return "This plugin instance cannot verify companion ownership in the session's current location."
  }
  if ((rpc || knownVersion) && supportsNativeGoal(knownVersion)) {
    if (!rpc) return "Native Goal ownership could not be checked."
    try {
      const goal = await readPeer(ctx,nativeGoal,"get",sessionID)
      const native = record(goal)
      if (goal !== null && (!native || (native.sessionID !== undefined && native.sessionID !== sessionID))) {
        return "Native /goal ownership response could not be verified."
      }
      if (goal !== null && native?.status !== "complete") return "OpenCode's built-in /goal reserves this session."
    } catch {
      // The 2.4 catalog can be partial while plugins activate. Unknown or
      // unavailable native RPC is not proof that /goal is absent.
      return "Native /goal ownership is unavailable; check the server plugin state."
    }
  }
  if (rpc) {
    try {
      const result = record(await readPeer(ctx,loopReservation,"reservation",sessionID))
      if (result?.schemaVersion !== 1 || result.sessionID !== sessionID ||
          typeof result.directory !== "string" || !path.isAbsolute(result.directory) || path.relative(path.resolve(directory),path.resolve(result.directory)) !== "" ||
          typeof result.reserved !== "boolean" || typeof result.reason !== "string" || (!result.reserved && result.reason !== "none")) return "Loop admission status could not be verified."
      return result.reserved ? "Loop owns or has unresolved work in this session." : undefined
    } catch (error) {
      if (!rpcUnavailable(error)) return "Loop admission status could not be verified."
      // An optional, independently installed plugin may not exist, or may
      // still be an older version without this RPC. Inspect the durable shard.
    }
  }
  try {
    return await withinPeerDeadline(() => legacyLoopAdmission(directory,sessionID))
  } catch {
    return "Loop admission storage could not be verified."
  }
}

export async function requireCompanionIdle(ctx: PeerHost, directory: string, sessionID: string): Promise<void> {
  const reason = await companionReservation(ctx,directory,sessionID)
  if (reason) throw new Error(reason+" Stop/review the other owner first or use a separate session. No GoalX lifecycle command was dispatched.")
}
