import { createHash } from "node:crypto"
import { lstatSync, realpathSync } from "node:fs"
import { MAX_GOAL_STORAGE_BYTES, readBoundedStorageBytesSync } from "../persistence/bounded-read.js"
import path from "node:path"
import { translateCoreText } from "../i18n.js"
import { currentHostProgress, describeGoalHealth } from "../runtime/health.js"

function shard(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32)
}

function isWithin(base: string, candidate: string): boolean {
  const relative = path.relative(base, candidate)
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
}

type ReadResult = { state: "missing" } | { state: "invalid" } | { state: "valid"; value: unknown }

// A dashboard is advisory. Avoid parsing unbounded persisted files.
const MAX_PANEL_SHARD_BYTES = MAX_GOAL_STORAGE_BYTES

function safeReadJson(root: string, file: string): ReadResult {
  try {
    const base = path.resolve(root)
    const target = path.resolve(file)
    if (!isWithin(base, target)) return { state: "invalid" }
    const baseReal = realpathSync(base)
    const rootInfo = lstatSync(baseReal)
    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) return { state: "invalid" }
    const relative = path.relative(base, target)
    let current = baseReal
    const observed: Array<{file: string; dev: number; ino: number; directory: boolean}> = []
    const samePath = () => {
      if (realpathSync(base) !== baseReal) return false
      const rootAfter = lstatSync(baseReal)
      if (!rootAfter.isDirectory() || rootAfter.isSymbolicLink() || rootAfter.dev !== rootInfo.dev || rootAfter.ino !== rootInfo.ino) return false
      for (const before of observed) {
        const after = lstatSync(before.file)
        if (after.isSymbolicLink() || before.dev !== after.dev || before.ino !== after.ino ||
            (before.directory ? !after.isDirectory() : !after.isFile())) return false
      }
      return true
    }
    const parts = relative.split(path.sep).filter(Boolean)
    for (const [index, part] of parts.entries()) {
      current = path.join(current, part)
      let stat
      try {
        stat = lstatSync(current)
      } catch (error) {
        // Only an initially missing component under unchanged ancestors
        // is evidence of an absent shard. A changing path is unavailable.
        if ((error as NodeJS.ErrnoException).code === "ENOENT" && samePath()) return { state: "missing" }
        return { state: "invalid" }
      }
      if (stat.isSymbolicLink() || (index === parts.length - 1 ? !stat.isFile() || stat.size > MAX_PANEL_SHARD_BYTES : !stat.isDirectory())) return { state: "invalid" }
      observed.push({file: current, dev: stat.dev, ino: stat.ino, directory: stat.isDirectory()})
    }
    const raw = readBoundedStorageBytesSync(current, MAX_PANEL_SHARD_BYTES)
    // Recheck the observed path after reading. A disappeared or replaced
    // record must never produce an empty dashboard with available actions.
    if (!samePath()) return { state: "invalid" }
    return { state: "valid", value: JSON.parse(new TextDecoder("utf-8",{fatal:true,ignoreBOM:false}).decode(raw)) }
  } catch {
    return { state: "invalid" }
  }
}

function truncate(value: string, max = 48): string {
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim()
  return text.length <= max ? text : `${text.slice(0, Math.max(1, max - 1))}…`
}

function compactNumber(value: number): string {
  const n = Math.max(0, value)
  if (n < 1_000) return Math.round(n).toLocaleString("en-US")
  if (n < 1_000_000) return `${(n / 1_000).toFixed(n < 10_000 ? 1 : 0)}K`
  if (n < 1_000_000_000) return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 2 : 1)}M`
  return `${(n / 1_000_000_000).toFixed(2)}B`
}

function compactDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const remainder = minutes % 60
  if (hours < 48) return remainder ? `${hours}h ${remainder}m` : `${hours}h`
  return `${Math.floor(hours / 24)}d ${hours % 24}h`
}

function age(value: number | undefined, now: number): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > now) return "n/a"
  return `${compactDuration(Math.max(0, now - value))} ago`
}

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback
}

function observedNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

function metricValue(value: unknown, formatter: (value: number) => string): string {
  const observed = observedNumber(value)
  return observed === undefined ? "n/a" : formatter(observed)
}

function budgetValue(value: number | undefined, formatter: (value: number) => string): string {
  const observed = observedNumber(value)
  if (observed === undefined) return "n/a"
  return observed === 0 ? "∞" : formatter(observed)
}

function validOptionalMetrics(value: unknown, keys: readonly string[]): boolean {
  if (value === undefined) return true
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return keys.every(key => record[key] === undefined || observedNumber(record[key]) !== undefined)
}

function validGoal(value: unknown, sessionID: string): value is {
  sessionID: string
  id: string
  objective: string
  status: string
  completionMode?: "verified" | "continuous"
  revision?: number
  createdAt?: number
  revisionStartedAt?: number
  activeSince?: number
  hostProgressObservation?: unknown
  updatedAt?: number
  stopReason?: string
  stalledTurns?: number
  requirements: Array<{ required?: boolean; status?: string; verification?: string }>
  usage?: { turns?: number; tokens?: number; cost?: number; runtimeMs?: number }
  budget?: { maxTurns?: number; maxTokens?: number; maxCost?: number; maxRuntimeMs?: number }
  execution?: {
    agent?: string
    model?: { providerID?: string; modelID?: string }
    modelContext?: { contextLimit?: number; lastRequestTokens?: number; observedAt?: number }
  }
  progressNotes?: Array<{ time?: number; summary?: string; next?: string }>
  todoPlan?: {
    goalRevision?: number
    total?: number
    pending?: number
    inProgress?: number
    completed?: number
    cancelled?: number
    observedAt?: number
    items?: Array<{ content?: string; status?: string }>
  }
  pendingContinuation?: boolean
  infrastructureRecovery?: { kind?: string; reason?: string; attempt?: number; nextRetryAt?: number }
  unitRotation?: { chainIndex?: number; currentUnit?: string; handoff?: { phase?: string } }
} {
  if (!value || typeof value !== "object") return false
  const goal = value as any
  return goal.schemaVersion === 1 && goal.sessionID === sessionID && typeof goal.id === "string" && Boolean(goal.id.trim()) && typeof goal.objective === "string"
    && ["active","paused","waiting_user","blocked","budget_limited","usage_limited","handoff_pending","handed_off","completed"].includes(goal.status)
    && (goal.revision === undefined || (Number.isSafeInteger(goal.revision) && goal.revision >= 0))
    && (goal.completionMode === undefined || goal.completionMode === "verified" || goal.completionMode === "continuous")
    && validOptionalMetrics(goal.usage, ["turns","tokens","cost","runtimeMs"])
    && validOptionalMetrics(goal.budget, ["maxTurns","maxTokens","maxCost","maxRuntimeMs"])
    && validOptionalMetrics(goal.todoPlan, ["total","pending","inProgress","completed","cancelled","observedAt"])
    && (goal.stopReason === undefined || typeof goal.stopReason === "string")
    && (goal.stalledTurns === undefined || observedNumber(goal.stalledTurns) !== undefined)
    && Array.isArray(goal.requirements) && goal.requirements.every((item: unknown) => item !== null && typeof item === "object" && !Array.isArray(item))
    && (goal.progressNotes === undefined || (Array.isArray(goal.progressNotes) && goal.progressNotes.every((item: unknown) => item !== null && typeof item === "object" && !Array.isArray(item))))
    && (goal.todoPlan?.items === undefined || (Array.isArray(goal.todoPlan.items) && goal.todoPlan.items.every((item: any) => item !== null && typeof item === "object" && !Array.isArray(item) && (item.content === undefined || typeof item.content === "string") && (item.status === undefined || typeof item.status === "string"))))
}

function validSequence(value: unknown, sessionID: string): value is { sessionID: string; generation: number; items: Array<{ id: string; objective: string; activating?: boolean }> } {
  if (!value || typeof value !== "object") return false
  const sequence = value as any
  return sequence.schemaVersion === 1 && sequence.sessionID === sessionID && Number.isSafeInteger(sequence.generation) && sequence.generation >= 0 && Array.isArray(sequence.items)
    && sequence.items.every((item: any) => item && typeof item.id === "string" && Boolean(item.id.trim()) && typeof item.objective === "string" && (item.activating === undefined || typeof item.activating === "boolean"))
    && new Set(sequence.items.map((item: any) => item.id)).size === sequence.items.length
    // Match sequence-store: an unfinished activation may only be the head.
    && sequence.items.every((item: any, index: number) => !item.activating || index === 0)
}

function readPanelFiles(root: string, sessionID: string) {
  const key = shard(sessionID)
  return {
    goalRead: safeReadJson(root, path.join(root, ".opencode", "goals", `${key}.json`)),
    sequenceRead: safeReadJson(root, path.join(root, ".opencode", "goal-sequences", `${key}.json`)),
  }
}

export function formatGoalSidebar(root: string, sessionID: string): string {
  return formatGoalSidebarSnapshot(sessionID, readPanelFiles(root, sessionID))
}

function formatGoalSidebarSnapshot(sessionID: string, {goalRead, sequenceRead}: ReturnType<typeof readPanelFiles>): string {
  const goal = goalRead.state === "valid" && validGoal(goalRead.value, sessionID) ? goalRead.value : null
  const sequence = sequenceRead.state === "valid" && validSequence(sequenceRead.value, sessionID) ? sequenceRead.value : null

  const lines = ["OpenCode Goals"]
  if (goalRead.state === "invalid" || (goalRead.state === "valid" && !goal)) {
    lines.push("! Goal storage unavailable")
  } else if (!goal) {
    lines.push("No live Goal")
  } else {
    const now = Date.now()
    const required = goal.requirements.filter((item) => item.required !== false)
    const proven = required.filter((item) => item.status === "proven").length
    const checks = required.filter((item) => item.verification === "command")
    const files = required.filter((item) => item.verification === "file")
    const checksProven = checks.filter((item) => item.status === "proven").length
    const filesProven = files.filter((item) => item.status === "proven").length
    const continuous = goal.completionMode === "continuous"
    const revision = Number.isSafeInteger(goal.revision) ? ` · r${goal.revision}` : ""
    lines.push(`${goal.status.toUpperCase()} · ${continuous ? "CONTINUOUS" : "VERIFIED"}${revision}`)
    lines.push(`${truncate(goal.id, 12)} · ${truncate(goal.objective, 40)}`)

    const createdAt = observedNumber(goal.createdAt)
    const goalAge = createdAt !== undefined && createdAt > 0 && createdAt <= now ? compactDuration(now - createdAt) : "n/a"
    lines.push(`age ${goalAge} · model runtime ${metricValue(goal.usage?.runtimeMs, compactDuration)}`)
    lines.push(`turns ${metricValue(goal.usage?.turns, compactNumber)}/${budgetValue(goal.budget?.maxTurns, compactNumber)} · tokens ${metricValue(goal.usage?.tokens, compactNumber)}/${budgetValue(goal.budget?.maxTokens, compactNumber)}`)
    lines.push(`cost ${metricValue(goal.usage?.cost, value => value.toFixed(4))}/${budgetValue(goal.budget?.maxCost, value => value.toFixed(4))} · runtime cap ${budgetValue(goal.budget?.maxRuntimeMs, compactDuration)}`)

    const provider = typeof goal.execution?.model?.providerID === "string" ? goal.execution.model.providerID : undefined
    const modelID = typeof goal.execution?.model?.modelID === "string" ? goal.execution.model.modelID : undefined
    const model = provider && modelID ? `${provider}/${modelID}` : modelID ?? provider ?? "unbound"
    const lastRequestTokens = observedNumber(goal.execution?.modelContext?.lastRequestTokens)
    const contextLimit = observedNumber(goal.execution?.modelContext?.contextLimit)
    const context = lastRequestTokens !== undefined || contextLimit !== undefined
      ? ` · context ${metricValue(lastRequestTokens, compactNumber)}/${contextLimit ? compactNumber(contextLimit) : "n/a"}`
      : ""
    lines.push(`model ${truncate(model, 44)}${context}`)

    const verifyParts = [`req ${proven}/${required.length}`]
    if (checks.length) verifyParts.push(`checks ${checksProven}/${checks.length}`)
    if (files.length) verifyParts.push(`files ${filesProven}/${files.length}`)
    lines.push(`progress ${continuous ? "continuous" : verifyParts.join(" · ")}`)
    if (continuous && required.length) lines.push(`verification ${verifyParts.join(" · ")}`)

    const todo = goal.todoPlan
    if (todo && typeof todo.total === "number") {
      const fresh = todo.goalRevision === goal.revision ? "" : " STALE"
      lines.push(`plan${fresh} ${metricValue(todo.completed, compactNumber)}/${compactNumber(todo.total)} done · ${metricValue(todo.inProgress, compactNumber)} active · ${metricValue(todo.pending, compactNumber)} pending`)
      const current = todo.items?.find((item) => item.status === "in_progress")
      if (current?.content) lines.push(`→ ${truncate(current.content, 50)}`)
    } else {
      lines.push("plan not observed")
    }

    const hostProgress = currentHostProgress(goal,now)
    lines.push(`host progress ${age(hostProgress?.observedAt, now)} · state update ${age(goal.updatedAt, now)}`)

    let activity = goal.status.toUpperCase()
    if (goal.infrastructureRecovery?.kind) {
      activity = `recovery ${goal.infrastructureRecovery.kind} #${goal.infrastructureRecovery.attempt ?? "?"}`
    } else if (goal.unitRotation?.handoff?.phase) {
      activity = `handoff ${goal.unitRotation.handoff.phase}`
    } else if (goal.pendingContinuation) {
      activity = "continuation pending"
    } else if (goal.todoPlan?.items?.some((item) => item.status === "in_progress")) {
      activity = "todo in progress"
    } else if (goal.status === "active") {
      activity = "active; no live phase persisted"
    }
    lines.push(`current ${activity}`)
    const health = describeGoalHealth(goal, now)
    lines.push(`${health.status === "review" ? "! Review" : "Health"}: ${health.detail}`)
    if (goal.status !== "active" && goal.stopReason) lines.push(`stop ${truncate(goal.stopReason, 56)}`)
    if ((goal.stalledTurns ?? 0) > 0) lines.push(`stall guard ${goal.stalledTurns} no-progress turn(s)`)
  }

  if (sequenceRead.state === "invalid" || (sequenceRead.state === "valid" && !sequence)) {
    lines.push("! Queue storage unavailable")
    return translateCoreText(lines.join("\n"))
  }

  const items = sequence?.items ?? []
  lines.push(`Queue · ${items.length}`)
  for (const [index, item] of items.slice(0, 3).entries()) {
    lines.push(`${index + 1}. ${item.activating ? "↻ " : ""}${truncate(item.objective, 42)}`)
  }
  if (items.length > 3) lines.push(`… +${items.length - 3} more`)
  return translateCoreText(lines.join("\n"))
}


/** Read-only structured Goal dashboard, using the same safe shard reader as TUI. */
export function readGoalDashboard(root: string, sessionID: string) {
  return readGoalDashboardSnapshot(sessionID, readPanelFiles(root, sessionID))
}

// Use the same pair of file snapshots for cards and fallback text. The two
// independent shards are still not a cross-file transaction.
export function readGoalPanel(root: string, sessionID: string) {
  const files = readPanelFiles(root, sessionID)
  return { ...readGoalDashboardSnapshot(sessionID, files), text: formatGoalSidebarSnapshot(sessionID, files) }
}

function readGoalDashboardSnapshot(sessionID: string, {goalRead, sequenceRead: queueRead}: ReturnType<typeof readPanelFiles>) {
  const goal = goalRead.state === "valid" && validGoal(goalRead.value, sessionID) ? goalRead.value : null
  const queue = queueRead.state === "valid" && validSequence(queueRead.value, sessionID) ? queueRead.value : null
  const ready = goalRead.state !== "invalid" && queueRead.state !== "invalid" && (goalRead.state !== "valid" || !!goal) && (queueRead.state !== "valid" || !!queue)
  const clean = (v: unknown, n = 500) => String(v ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim().slice(0,n)
  const num = (v: unknown) => Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(finiteNumber(v))))
  const metrics: Array<{ label: string; value: string }> = []
  const items: Array<{ id: string; kind: string; title: string; status: string; detail: string; meta: string; current: number; total: number; actions: string[] }> = []
  const queued = queue?.items ?? []
  // Queue generation includes edits to criteria, budgets and ordering even
  // when the objective and queued IDs did not change. Keep live usage out of
  // the token so background telemetry alone does not invalidate a confirmation.
  const token = createHash("sha256").update(JSON.stringify([ready, goal?.id, goal?.revision, goal?.status, goal?.objective, goal?.completionMode, goal?.budget, goal?.unitRotation?.handoff?.phase, queue?.generation, queued])).digest("hex")
  if (!ready) return {ready,token,metrics,items}
  if (goal) {
    const required = goal.requirements.filter(item => item && item.required !== false)
    const proven = required.filter(item => item.status === "proven").length
    const actions: string[] = []
    if (goal.status === "active") actions.push("pause")
    if (["paused","waiting_user","blocked","usage_limited"].includes(goal.status)) actions.push("resume")
    if (!["handoff_pending","handed_off"].includes(goal.status)) actions.push("clear")
    const model = [goal.execution?.model?.providerID,goal.execution?.model?.modelID].filter(Boolean).join("/")
    metrics.push({label:"State",value:clean(goal.status,120)},{label:"Requirements",value:proven+"/"+required.length},
      {label:"Turns",value:metricValue(goal.usage?.turns,compactNumber)+"/"+budgetValue(goal.budget?.maxTurns,compactNumber)},
      {label:"Tokens",value:metricValue(goal.usage?.tokens,compactNumber)+"/"+budgetValue(goal.budget?.maxTokens,compactNumber)},
      {label:"Cost",value:metricValue(goal.usage?.cost,v=>v.toFixed(4))+"/"+budgetValue(goal.budget?.maxCost,v=>v.toFixed(4))},
      {label:"Runtime",value:metricValue(goal.usage?.runtimeMs,compactDuration)+"/"+budgetValue(goal.budget?.maxRuntimeMs,compactDuration)})
    const now = Date.now()
    const notes = goal.progressNotes ?? []
    const latest = notes.at(-1)
    const hostProgress = currentHostProgress(goal,now)
    const timestamp = (value: unknown) => typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 8.64e15 ? new Date(value).toISOString() : ""
    metrics.push({label:"Last host progress",value:age(hostProgress?.observedAt,now)},{label:"Stalled turns",value:metricValue(goal.stalledTurns,compactNumber)})
    items.push({id:clean(goal.id,256),kind:"goal",title:clean(goal.objective),status:clean(goal.status,40),
      detail:clean(goal.stopReason||goal.progressNotes?.at(-1)?.summary||""),meta:clean((goal.completionMode??"verified")+" · r"+(goal.revision??"?")+(model?" · "+model:"")),
      current:proven,total:required.length,actions})
    // At most four advisory cards, leaving room for 50 requirements and 25 queued goals.
    // These are persisted observations, not live execution state or new proof.
    const activity = (id: string,title: string,status: string,detail: unknown,meta: unknown) =>
      items.push({id,kind:"activity",title,status,detail:clean(detail),meta:clean(meta),current:0,total:0,actions:[]})
    const health = describeGoalHealth(goal, now)
    // Keep the 80-card RPC limit: a health warning takes priority over the
    // secondary progress-note card, not the queue or acceptance requirements.
    if (health.status !== "recorded") activity("activity:health","Goal health",health.status,health.detail,"Read-only · not live execution")
    if (hostProgress) activity("activity:host","Last host progress","recorded","Host-observed change: "+hostProgress.source,timestamp(hostProgress.observedAt))
    if (health.status === "recorded" && latest && !hostProgress) activity("activity:note","Last progress note","recorded",latest.summary,[timestamp(latest.time),latest.next && "Next: "+latest.next].filter(Boolean).join(" · "))
    const recovery = goal.infrastructureRecovery
    if (recovery?.kind) activity("activity:recovery","Retry recovery",goal.status !== "active" ? "recorded" : health.status === "review" ? "review" : "waiting",recovery.reason,[recovery.kind,"Attempt "+num(recovery.attempt),Number(recovery.nextRetryAt) > 0 && timestamp(recovery.nextRetryAt) && "Retry at "+timestamp(recovery.nextRetryAt)].filter(Boolean).join(" · "))
    else if (goal.pendingContinuation) activity("activity:continuation","Continuation pending","pending","Persisted continuation marker; not proof of a running model.","")
    const todo = goal.todoPlan
    if (todo && typeof todo.total === "number") {
      const fresh = todo.goalRevision === goal.revision
      const active = todo.items?.find(item => item.status === "in_progress")
      activity("activity:todo","Recorded Todo plan",fresh?"recorded":"stale",active?.content??"",metricValue(todo.completed,compactNumber)+"/"+compactNumber(todo.total)+" done · "+metricValue(todo.inProgress,compactNumber)+" active · "+metricValue(todo.pending,compactNumber)+" pending · "+timestamp(todo.observedAt))
    }
    for (const [index,raw] of goal.requirements.slice(0,50).entries()) {
      if (!raw || typeof raw !== "object") continue
      const item = raw as {text?:unknown;status?:unknown;required?:boolean;verification?:unknown}
      items.push({id:"requirement:"+index,kind:"requirement",title:clean(item.text??("Requirement "+(index+1))),status:clean(item.status,40),
        detail:item.required===false?"Optional":"Required",meta:clean(item.verification),current:0,total:0,actions:[]})
    }
    if(goal.requirements.length>50)metrics.push({label:"More requirements",value:String(goal.requirements.length-50)})
  } else metrics.push({label:"State",value:"No live Goal"})
  metrics.push({label:"Queued",value:String(queued.length)})
  for(const item of queued.slice(0,25)) items.push({id:clean(item.id,256),kind:"queue",title:clean(item.objective),status:item.activating?"activating":"queued",detail:"",meta:"",current:0,total:0,actions:[]})
  return {ready,token,metrics,items}
}
