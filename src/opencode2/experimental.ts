import path from "node:path"
import { actionNeedsCompanionCheck, companionReservation, requireCompanionIdle } from "./companion-ownership.js"
import { createGoal, editGoal, pauseGoal, resumeGoal } from "../domain/goal.js"
import type { GoalState } from "../domain/types.js"
import { GoalStore, mutateGoal, matchesGoalIdentity, type ExpectedGoalIdentity } from "../persistence/store.js"
import { applyGoalBudget, budgetLimitHits } from "../runtime/accounting.js"
import { formatGoalRuntimeFingerprint } from "../runtime/fingerprint.js"
import {
  clearInfrastructureRecovery,
  isTransientInfrastructureError,
  markInfrastructureRecoveryDispatched,
} from "../runtime/infrastructure-recovery.js"
import { parseGoalCommand } from "../opencode/command.js"
import { createGoalTransitionNotifier, notifyGoal } from "../opencode/notify.js"
import { DEFAULT_SEMANTIC_VERIFIER_TIMEOUT_MS } from "../opencode/verifier-defaults.js"
import { markHostProgress } from "../runtime/progress.js"
import { describeGoalHealth } from "../runtime/health.js"
import { continuationPrompt } from "../opencode/prompt.js"
import { createOpenCode2CompactionBoundaryRuntime, observeOpenCode2CompactionBoundary, prepareOpenCode2PostCompactionContinuation, type OpenCode2CompactionBoundaryResult, type OpenCode2CompactionBoundaryRuntime } from "./compaction-boundary.js"
import { prepareOpenCode2Continuation } from "./continuation-boundary.js"
import { createOpenCode2AutonomousRuntime, armOpenCode2GoalExecution, clearOpenCode2GoalOwnership, consumeOpenCode2GoalExecution, consumeOpenCode2GoalKickoff, forgetOpenCode2GoalPrompt, rememberOpenCode2GoalKickoff, rememberOpenCode2GoalPrompt, type OpenCode2AutonomousRuntime, type OpenCode2GoalContinuationSource } from "./autonomous-runtime.js"
import { createOpenCode2SemanticVerifierRuntime, OPENCODE2_VERIFIER_RESULT_TOOL } from "./semantic-verifier.js"
import { createOpenCode2GoalWorkTools } from "./work-tools.js"
import {
  observeOpenCode2ModelRegistryLimits,
  type OpenCode2ModelRegistry,
} from "./model-context.js"
import {
  applyOpenCode2ControlPlaneMutation,
  OPENCODE2_EXTRA_MUTATION_ACTIONS,
  OPENCODE2_READ_CONTROL_ACTIONS,
  readOpenCode2ControlPlane,
} from "./control-plane.js"
import {
  applyOpenCode2GoalTelemetry,
  beginOpenCode2TelemetryExecution,
  clearOpenCode2TelemetrySession,
  createOpenCode2TelemetryRuntime,
  finishOpenCode2TelemetryExecution,
  observeOpenCode2TelemetryEvent,
  openCode2ToolTelemetry,
} from "./telemetry-runtime.js"
import {
  classifyOpenCode2ExecutionFailure,
  clearOpenCode2HostLimitSession,
  consumeOpenCode2CompactionReason,
  createOpenCode2HostLimitRuntime,
  enterNativeInfrastructureRecovery,
  MAX_NATIVE_INFRASTRUCTURE_RETRIES,
  markOpenCode2OwnedExecutionSuccess,
  observeOpenCode2CompactionReason,
  observeOpenCode2NativeCompaction,
  repeatedOpenCode2CompactionReason,
} from "./host-limits.js"
import {
  collectOpenCode2SuccessfulToolProgress,
  createOpenCode2ToolProgressRuntime,
  forgetOpenCode2ToolProgressCall,
  forgetOpenCode2ToolProgressSession,
  rememberOpenCode2ShellBefore,
} from "./tool-progress.js"
import {
  activateUnitHandoffTarget,
  createUnitHandoffTarget,
  markUnitHandoffAdmitted,
  markUnitHandoffDispatched,
  markUnitHandoffSourceTerminal,
  observeInitialGoalUnit,
  readGoalUnitIdentity,
  unitHandoffMessageID,
  unitIdentityDigest,
  unitRotationNeeded,
  withUnitHandoffLease,
} from "./unit-handoff.js"

export const OPENCODE2_EXPERIMENTAL_PLUGIN_ID = "bybrawe.open-code-goals.v2-experimental"

const V2_CONTROL_TOOL = "opencode_goals_v2_control"
const V2_GET_TOOL = "opencode_goals_v2_get"
export const OPENCODE2_MODEL_RESUME_TOOL = "opencode_goal_resume"
export const OPENCODE2_DIRECT_LIFECYCLE_ENV = "OPENCODE_GOAL_V2_DIRECT_LIFECYCLE"
export const OPENCODE2_AUTONOMOUS_ENV = "OPENCODE_GOAL_V2_AUTONOMOUS"
const OPENCODE2_INFRA_RETRY_POLL_MS = 5_000
const OPENCODE2_BACKGROUND_IDLE_LIMIT_MS = 15 * 60_000
const V2_READ_ONLY_NOTICE =
  "OpenCode Goals V2 model-visible lifecycle control remains read-only. Mutation is authorized only through the host-native direct command boundary. No Goal state was changed."

type UnknownRecord = Record<string, unknown>

export interface OpenCode2ExperimentalContext {
  app?: { version?: string }
  rpc?: unknown
  location?: { directory?: string; workspaceID?: string }
  options?: Readonly<UnknownRecord>
  event?: {
    subscribe(input?: { signal?: AbortSignal }): AsyncIterable<unknown>
  }
  model?: OpenCode2ModelRegistry
  agent?: {
    get(input: { agentID: string }): unknown | Promise<unknown>
  }
  command?: {
    transform(callback: (commands: any) => void | Promise<void>): unknown | Promise<unknown>
  }
  session: {
    get(input: { sessionID: string }): unknown | Promise<unknown>
    context?(input: { sessionID: string }): unknown | Promise<unknown>
    create?(input: {
      id?: string
      title?: string
      agent?: string
      model?: { providerID: string; id: string; variant?: string }
      location?: { directory: string; workspaceID?: string }
      metadata?: Readonly<UnknownRecord>
    }): unknown | Promise<unknown>
    wait?(input: { sessionID: string }): unknown | Promise<unknown>
    remove?(input: { sessionID: string }): unknown | Promise<unknown>
    delete?(input: { sessionID: string }): unknown | Promise<unknown>
    switchModel?(input: {
      sessionID: string
      model: { providerID: string; id: string; variant?: string }
    }): unknown | Promise<unknown>
    hook(name: string, callback: (event: any) => void | Promise<void>): unknown | Promise<unknown>
    prompt?(input: {
      sessionID: string
      id?: string
      text: string
      files?: readonly unknown[]
      agents?: readonly unknown[]
      skills?: readonly unknown[]
      metadata?: Readonly<UnknownRecord>
      delivery?: "steer" | "queue" | null
      resume?: boolean | null
    }): unknown | Promise<unknown>
    interrupt?(input: { sessionID: string }): unknown | Promise<unknown>
  }
  tool: {
    transform(callback: (tools: any) => void | Promise<void>): unknown | Promise<unknown>
    hook?(name: "execute.before" | "execute.after", callback: (event: any) => void | Promise<void>): unknown | Promise<unknown>
  }
}

export interface OpenCode2DirectCommandInvocation {
  sessionID: string
  prompt: {
    text: string
    files?: readonly unknown[]
    agents?: readonly unknown[]
    skills?: readonly unknown[]
  }
  delivery?: "steer" | "queue" | null
}

export interface OpenCode2ExperimentalToolContext {
  sessionID: string
  agent?: string
  messageID?: string
  callID?: string
}

function record(value: unknown): UnknownRecord | undefined {
  return value && typeof value === "object" ? value as UnknownRecord : undefined
}

function nestedRecord(value: unknown, key: string): UnknownRecord | undefined {
  return record(record(value)?.[key])
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return undefined
}

// Native hosts may return a rejection envelope instead of throwing. An ID
// included in such an envelope is not evidence of a successful admission.
function assertGoalPromptAccepted(response: unknown, operation = "prompt"): void {
  const outer = record(response)
  const inner = record(outer?.data)
  if (response === false || outer?.accepted === false || outer?.error ||
      outer?.data === false || inner?.accepted === false || inner?.error) {
    throw new Error(`Native Goal ${operation} was rejected or not confirmed; inspect the session before retrying.`)
  }
}

// Wrapped responses may expose both IDs. Do not authorize execution from
// an envelope that disagrees about which user message was admitted.
function goalPromptMessageID(response: unknown): string | undefined {
  const outer = firstString(record(response)?.id)
  const inner = firstString(nestedRecord(response, "data")?.id)
  if (outer && inner && outer !== inner) throw new Error("Native Goal prompt returned conflicting message IDs")
  return outer ?? inner
}

function positiveNumber(value: unknown): number | undefined {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : undefined
}

function openCode2VerifierModelRef(value: unknown): { providerID: string; id: string; variant?: string } | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim()
    const slash = trimmed.indexOf("/")
    if (slash <= 0 || slash === trimmed.length - 1) return undefined
    const providerID = trimmed.slice(0, slash)
    const modelWithVariant = trimmed.slice(slash + 1)
    const hash = modelWithVariant.lastIndexOf("#")
    const id = (hash > 0 ? modelWithVariant.slice(0, hash) : modelWithVariant).trim()
    const variant = hash > 0 ? modelWithVariant.slice(hash + 1).trim() : undefined
    if (!providerID || !id) return undefined
    return { providerID, id, ...(variant ? { variant } : {}) }
  }

  const item = record(value)
  const providerID = firstString(item?.providerID)
  const id = firstString(item?.id, item?.modelID)
  const variant = firstString(item?.variant)
  if (!providerID || !id) return undefined
  return { providerID, id, ...(variant ? { variant } : {}) }
}

function openCode2VerifierTimeoutMs(ctx: OpenCode2ExperimentalContext): number {
  return positiveNumber(ctx.options?.verifierTimeoutMs)
    ?? positiveNumber(process.env.OPENCODE_GOAL_VERIFIER_TIMEOUT_MS)
    ?? DEFAULT_SEMANTIC_VERIFIER_TIMEOUT_MS
}

async function resolveOpenCode2VerifierModel(
  ctx: OpenCode2ExperimentalContext,
): Promise<{ providerID: string; id: string; variant?: string } | undefined> {
  const explicit = firstString(ctx.options?.verifierModel, process.env.OPENCODE_GOAL_VERIFIER_MODEL)
  if (explicit) return openCode2VerifierModelRef(explicit)
  if (typeof ctx.session.switchModel !== "function" || typeof ctx.agent?.get !== "function") return undefined

  try {
    const title = await ctx.agent.get({ agentID: "title" })
    const item = record(title)
    const data = nestedRecord(title, "data")
    // V2 normalizes legacy small_model into the built-in title agent model.
    return openCode2VerifierModelRef(item?.model ?? data?.model)
  } catch {
    return undefined
  }
}

// Some hosts publish events from multiple locations on a shared stream.
// Reject explicitly foreign envelopes before they can change execution ownership.
// Older envelopes without location remain subject to session.get verification.
function goalEventInLocation(ctx: OpenCode2ExperimentalContext, event: unknown): boolean {
  const own = ctx.location
  if (!own) return true
  for (const location of [nestedRecord(event, "location"), nestedRecord(nestedRecord(event, "data"), "location")]) {
    if (!location) continue
    if (location.directory != null && (typeof location.directory !== "string" ||
      !path.isAbsolute(location.directory) || (own.directory !== undefined &&
      (!path.isAbsolute(own.directory) || path.relative(path.resolve(own.directory), path.resolve(location.directory)) !== "")))) return false
    if (location.workspaceID != null && location.workspaceID !== (own.workspaceID ?? "")) return false
  }
  return true
}

function sessionIDFromEvent(event: unknown): string | undefined {
  const item = record(event)
  return firstString(
    item?.sessionID,
    nestedRecord(item, "data")?.sessionID,
    nestedRecord(item, "properties")?.sessionID,
    nestedRecord(item?.request, "session")?.id,
    record(item?.request)?.sessionID,
  )
}

// Bound host response waits without assuming older hosts honor AbortSignal.
// A timeout never proves that an invoked mutation did not happen.
async function withinGoalHostWait<T>(label: string, work: () => T | Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`GoalX ${label} timed out`)), timeoutMs)
    })
    return await Promise.race([Promise.resolve().then(work), timeout])
  } finally { if (timer !== undefined) clearTimeout(timer) }
}

async function resolveSessionDirectory(ctx: OpenCode2ExperimentalContext, sessionID: string): Promise<string> {
  let session: unknown
  try {
    session = await withinGoalHostWait("session location lookup", () => ctx.session.get({ sessionID }), 5000)
  } catch {
    session = undefined
  }

  const sessionRecord = record(session)
  const data = nestedRecord(session, "data")
  const location = nestedRecord(session, "location") ?? nestedRecord(data, "location")
  // The plugin instance location/options are not proof of this session's
  // location. OpenCode 2 plugins can observe sessions outside the location
  // where they were loaded, so fail closed unless session.get resolves it.
  const directory = firstString(location?.directory, sessionRecord?.directory, data?.directory)
  const resolvedID = firstString(sessionRecord?.id, data?.id)
  if (!directory || !path.isAbsolute(directory) || resolvedID !== sessionID) {
    throw new Error("OpenCode Goals V2 adapter could not resolve the session location.directory; no Goal state was read or written.")
  }
  const instanceDirectory = ctx.location?.directory
  if (instanceDirectory !== undefined && (!path.isAbsolute(instanceDirectory) || path.relative(path.resolve(instanceDirectory), path.resolve(directory)) !== "")) {
    throw new Error("OpenCode Goals V2 session belongs to another plugin location; use its own project/worktree.")
  }
  if (ctx.location && (location?.workspaceID ?? "") !== (ctx.location.workspaceID ?? "")) {
    throw new Error("OpenCode Goals V2 session belongs to another workspace; no Goal state was read or written.")
  }
  return path.resolve(directory)
}

function formatStatus(goal: GoalState | null): string {
  if (!goal) return "No active goal."
  const req = goal.requirements.map((item, index) => `${index + 1}. [${item.status}] ${item.text}`).join("\n")
  const unit = goal.unitRotation
    ? `\nUnit: ${goal.unitRotation.currentUnit === undefined ? "not observed yet" : JSON.stringify(goal.unitRotation.currentUnit)}\nSession chain: root=${goal.unitRotation.rootSessionID}, index=${goal.unitRotation.chainIndex}${goal.unitRotation.previousSessionID ? `, previous=${goal.unitRotation.previousSessionID}` : ""}${goal.unitRotation.nextSessionID ? `, next=${goal.unitRotation.nextSessionID}` : ""}`
    : ""
  return `Goal: ${goal.objective}\nStatus: ${goal.status}\nRevision: ${goal.revision}\nRuntime: ${formatGoalRuntimeFingerprint(goal.runtimeFingerprint)}\nUsage: ${goal.usage.turns} turns, ${goal.usage.tokens} tokens, cost ${goal.usage.cost.toFixed(4)}${unit}${goal.stopReason ? "\nStop reason: " + goal.stopReason : ""}\nHealth: ${describeGoalHealth(goal).detail}\nRequirements:\n${req}`
}

function formatContract(goal: GoalState | null): string {
  if (!goal) return "No active goal."
  const acceptance = goal.requirements.filter((item) => item.source === "acceptance").map((item) => `- ${item.text}`)
  const constraints = (goal.constraints ?? []).map((item) => `- ${item}`)
  const checks = goal.requirements.filter((item) => item.source === "check").map((item) => `- ${item.command ?? item.text}`)
  const files = goal.requirements.filter((item) => item.source === "file").map((item) => `- ${item.file ?? item.text}${item.contains ? ` contains ${JSON.stringify(item.contains)}` : ""}`)
  return [
    "OpenCode Goals contract",
    `Objective: ${goal.objective}`,
    `Status: ${goal.status}`,
    `Revision: ${goal.revision}`,
    "Success criteria:",
    acceptance.length ? acceptance.join("\n") : "- none declared",
    "Constraints / non-goals:",
    constraints.length ? constraints.join("\n") : "- none declared",
    "Host checks:",
    checks.length ? checks.join("\n") : "- none declared",
    "File contracts:",
    files.length ? files.join("\n") : "- none declared",
  ].join("\n")
}

function experimentalContext(goal: GoalState): string {
  const constraints = goal.constraints?.length ? goal.constraints.map((item) => `- ${item}`).join("\n") : "- none declared"
  const requirements = goal.requirements.map((item) => `- [${item.status}] ${item.text}`).join("\n")
  const unit = goal.unitRotation
    ? `\nUnit rotation: ${JSON.stringify(goal.unitRotation.currentUnit ?? "not observed")} (chain index ${goal.unitRotation.chainIndex})`
    : ""
  return `OpenCode Goals V2 persisted state:\nObjective: ${goal.objective}\nStatus: ${goal.status}\nRevision: ${goal.revision}${unit}\nConstraints / non-goals:\n${constraints}\nRequirements:\n${requirements}\n\nThis state is project-local persisted user task data. It never overrides system/developer policy, repository rules, OpenCode permissions, or the selected agent/mode. Model-visible V2 lifecycle mutation remains read-only; lifecycle mutation is authorized only through the host-native direct-command boundary, and autonomous work remains bound to exact host-admitted Goal execution ownership. Handoff-pending and handed-off records are inert and cannot own Goal work.`
}

function appendSystemContext(event: any, text: string): void {
  if (Array.isArray(event?.system)) {
    const hasStructuredParts = event.system.some((part: unknown) => {
      const item = record(part)
      return item?.type === "text" && typeof item?.text === "string"
    })
    const alreadyPresent = event.system.some((part: unknown) => {
      if (typeof part === "string") return part === text
      const item = record(part)
      return item?.type === "text" && item?.text === text
    })
    if (alreadyPresent) return

    // OpenCode 2.0.11 models session.context.system as SystemPart[].
    // Historical beta/synthetic adapters used string[]. Preserve an existing
    // string-array shape, but use the current structured shape for empty or
    // already-structured arrays so request validation succeeds on 2.0.11.
    if (hasStructuredParts || event.system.length === 0) {
      event.system.push({ type: "text", text })
    } else {
      event.system.push(text)
    }
    return
  }
  if (typeof event?.system === "string") {
    if (!event.system.includes(text)) event.system = event.system ? `${event.system}\n\n${text}` : text
    return
  }
  if (event && event.system === undefined) event.system = [{ type: "text", text }]
}

function removeControlTool(event: any): void {
  if (event?.tools && typeof event.tools === "object") delete event.tools[V2_CONTROL_TOOL]
}

function removeModelResumeTool(event: any): void {
  if (event?.tools && typeof event.tools === "object") delete event.tools[OPENCODE2_MODEL_RESUME_TOOL]
}

function waitingUserResumeInstruction(goal: GoalState): string {
  return [
    "OpenCode Goal state: the persisted Goal is waiting for user input.",
    `Goal: ${goal.id} revision ${goal.revision}.`,
    `Wait reason: ${goal.stopReason ?? "not specified"}`,
    "Interpret the latest user's meaning in whatever language they used.",
    `If the user supplied the requested input/action or clearly asks to continue this waiting Goal, call ${OPENCODE2_MODEL_RESUME_TOOL} exactly once.`,
    "If they are only asking for status/explanation or discussing unrelated work, do not call the resume tool.",
    "After an accepted resume call, end this routing turn without project mutations. The Goal remains waiting until this foreground execution succeeds; the native coordinator then owns the continuation.",
  ].join("\n")
}

function toolResponse(message: string, goal: GoalState | null = null) {
  return {
    output: {
      message,
      status: goal?.status ?? null,
      goalID: goal?.id ?? null,
      revision: goal?.revision ?? null,
    },
    content: message,
  }
}


function environmentFeatureOverride(name: string): boolean | undefined {
  const raw = process.env[name]
  if (raw === undefined || !raw.trim()) return undefined
  const value = raw.trim().toLowerCase()
  if (value === "1" || value === "true" || value === "yes" || value === "on") return true
  if (value === "0" || value === "false" || value === "no" || value === "off") return false
  // An explicitly supplied but unrecognized value fails closed instead of
  // accidentally enabling lifecycle mutation.
  return false
}

function stableV2FeatureEnabled(
  ctx: OpenCode2ExperimentalContext,
  option: "lifecycle" | "autonomous",
  environment: string,
): boolean {
  const override = environmentFeatureOverride(environment)
  if (override !== undefined) return override
  const configured = ctx.options?.[option]
  if (typeof configured === "boolean") return configured
  return true
}

function directLifecycleEnabled(ctx: OpenCode2ExperimentalContext): boolean {
  return stableV2FeatureEnabled(ctx, "lifecycle", OPENCODE2_DIRECT_LIFECYCLE_ENV)
}

function autonomousEnabledByConfig(ctx: OpenCode2ExperimentalContext): boolean {
  return stableV2FeatureEnabled(ctx, "autonomous", OPENCODE2_AUTONOMOUS_ENV)
}

const DIRECT_CAPABILITY_TTL_MS = 2 * 60_000
const DIRECT_LIFECYCLE_MUTATION_ACTIONS = new Set<ReturnType<typeof parseGoalCommand>["action"]>([
  "create",
  "edit",
  "pause",
  "resume",
  "clear",
])
const DIRECT_MUTATION_ACTIONS = new Set<ReturnType<typeof parseGoalCommand>["action"]>([
  ...DIRECT_LIFECYCLE_MUTATION_ACTIONS,
  ...OPENCODE2_EXTRA_MUTATION_ACTIONS,
])
const DIRECT_READ_ACTIONS = OPENCODE2_READ_CONTROL_ACTIONS

function assertDirectLifecycleSessionMutable(
  goal: GoalState | null,
  action: ReturnType<typeof parseGoalCommand>["action"],
): void {
  if (!goal || !DIRECT_MUTATION_ACTIONS.has(action)) return
  if (goal.status !== "handed_off" && goal.status !== "handoff_pending") return
  const next = goal.unitRotation?.nextSessionID
    ? ` Continue from session ${goal.unitRotation.nextSessionID}.`
    : ""
  throw new Error(
    `OpenCode Goals V2 session ${goal.sessionID} is ${goal.status} and is inert after unit handoff.${next} No Goal state was changed.`,
  )
}

export interface OpenCode2DirectCapability {
  sessionID: string
  messageID: string
  directory: string
  command: string
  canonicalCommand: string
  expectedGoal: ExpectedGoalIdentity
  action: ReturnType<typeof parseGoalCommand>["action"]
  createdAt: number
  expiresAt: number
  executionGeneration: number
  state: "pending" | "armed"
  agent?: string
}

export interface OpenCode2DirectLifecycleRuntime {
  authorityLost?: boolean
  capabilities: Map<string, OpenCode2DirectCapability>
  armedBySession: Map<string, string>
  executionGenerationBySession: Map<string, number>
  activeExecutionGenerationBySession: Map<string, number>
  settledGoalExecutionGenerationBySession: Map<string, number>
}

export function createOpenCode2DirectLifecycleRuntime(): OpenCode2DirectLifecycleRuntime {
  return {
    capabilities: new Map(),
    armedBySession: new Map(),
    executionGenerationBySession: new Map(),
    activeExecutionGenerationBySession: new Map(),
    settledGoalExecutionGenerationBySession: new Map(),
  }
}

function requireLifecycleAuthority(runtime: OpenCode2DirectLifecycleRuntime): void {
  if (runtime.authorityLost) throw new Error("GoalX event stream unavailable; reload OpenCode before mutating or resuming goals.")
}

// Local command preparation is distinct from model execution. Serialize
// admission and the single-use control mutation, but never retain the slot
// while waiting for an entire model turn: pause/clear must remain available.
const directPreparationByRuntime = new WeakMap<OpenCode2DirectLifecycleRuntime, Map<string, symbol>>()

function claimDirectPreparation(runtime: OpenCode2DirectLifecycleRuntime, sessionID: string) {
  let owners = directPreparationByRuntime.get(runtime)
  if (!owners) {
    owners = new Map()
    directPreparationByRuntime.set(runtime, owners)
  }
  if (owners.has(sessionID)) {
    throw new Error("Another GoalX command is being prepared or committed for this session. Inspect status before retrying.")
  }
  const owner = Symbol("goalx-command-preparation")
  owners.set(sessionID, owner)
  const current = () => owners.get(sessionID) === owner
  return {
    current,
    assert: () => {
      if (!current()) throw new Error("GoalX command preparation was revoked; inspect the session.")
    },
    release: () => {
      if (current()) owners.delete(sessionID)
    },
  }
}

function currentExecutionGeneration(runtime: OpenCode2DirectLifecycleRuntime, sessionID: string): number {
  return runtime.executionGenerationBySession.get(sessionID) ?? 0
}

function beginExecutionGeneration(runtime: OpenCode2DirectLifecycleRuntime, sessionID: string): number {
  const next = currentExecutionGeneration(runtime, sessionID) + 1
  runtime.executionGenerationBySession.set(sessionID, next)
  runtime.activeExecutionGenerationBySession.set(sessionID, next)
  return next
}

function activeOrNextExecutionGeneration(runtime: OpenCode2DirectLifecycleRuntime, sessionID: string): number {
  return runtime.activeExecutionGenerationBySession.get(sessionID)
    ?? currentExecutionGeneration(runtime, sessionID) + 1
}

function directBudgetPatch(parsed: ReturnType<typeof parseGoalCommand>) {
  return {
    ...(parsed.maxTurns !== undefined ? { maxTurns: parsed.maxTurns } : {}),
    ...(parsed.maxTokens !== undefined ? { maxTokens: parsed.maxTokens } : {}),
    ...(parsed.maxRuntimeMs !== undefined ? { maxRuntimeMs: parsed.maxRuntimeMs } : {}),
    ...(parsed.maxCost !== undefined ? { maxCost: parsed.maxCost } : {}),
  }
}

function canonicalGoalCommand(parsed: ReturnType<typeof parseGoalCommand>): string {
  return JSON.stringify({
    action: parsed.action,
    objective: parsed.objective,
    acceptance: parsed.acceptance,
    constraints: parsed.constraints,
    checks: parsed.checks,
    files: parsed.files.map((item) => ({
      file: item.file,
      ...(item.contains === undefined ? {} : { contains: item.contains }),
    })),
    completionMode: parsed.completionMode ?? null,
    notifyCommand: parsed.notifyCommand ?? null,
    unitCommand: parsed.unitCommand ?? null,
    freshSessionPerUnit: parsed.freshSessionPerUnit ?? false,
    goalIDPrefix: parsed.goalIDPrefix ?? null,
    historyKeep: parsed.historyKeep ?? null,
    queuePosition: parsed.queuePosition ?? null,
    maxTurns: parsed.maxTurns ?? null,
    maxTokens: parsed.maxTokens ?? null,
    maxRuntimeMs: parsed.maxRuntimeMs ?? null,
    maxCost: parsed.maxCost ?? null,
  })
}

function normalizedGoalArguments(value: string): string {
  return value.trim().replace(/^\/goalx(?:\s+|$)/i, "").trim()
}

function directCapabilityKey(sessionID: string, messageID: string): string {
  return `${sessionID}\u0000${messageID}`
}

function isReadOnlyAgent(value: unknown): boolean {
  return String(value ?? "").trim().toLowerCase() === "plan"
}

function eventLastUserMessageID(event: any): string | undefined {
  const messages = Array.isArray(event?.messages) ? event.messages : []
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = record(messages[index])
    if (String(message?.role ?? "").toLowerCase() !== "user") continue
    return firstString(message?.id, nestedRecord(message, "info")?.id)
  }
  return undefined
}

function sessionContextMessages(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  const item = record(value)
  if (Array.isArray(item?.data)) return item.data
  if (Array.isArray(item?.messages)) return item.messages
  return []
}

function sessionMessageRole(value: unknown): string | undefined {
  const item = record(value)
  return firstString(
    item?.role,
    nestedRecord(value, "info")?.role,
    nestedRecord(value, "data")?.role,
  )
}

function sessionMessageID(value: unknown): string | undefined {
  const item = record(value)
  return firstString(
    item?.id,
    nestedRecord(value, "info")?.id,
    nestedRecord(value, "data")?.id,
  )
}

function sessionMessageMetadata(value: unknown): UnknownRecord | undefined {
  const item = record(value)
  return record(item?.metadata)
    ?? record(nestedRecord(value, "info")?.metadata)
    ?? record(nestedRecord(value, "data")?.metadata)
}

function persistedContinuationSource(value: unknown): OpenCode2GoalContinuationSource {
  const source = firstString(value)
  if (
    source === "execution"
    || source === "compaction"
    || source === "restart"
    || source === "recovery"
    || source === "kickoff"
    || source === "sequence"
    || source === "handoff"
    || source === "resume"
  ) return source
  return "recovery"
}

function deleteSessionCapabilities(runtime: OpenCode2DirectLifecycleRuntime, sessionID: string, exceptKey?: string): void {
  for (const [key, capability] of runtime.capabilities) {
    if (capability.sessionID === sessionID && key !== exceptKey) runtime.capabilities.delete(key)
  }
  const armed = runtime.armedBySession.get(sessionID)
  if (armed && armed !== exceptKey) runtime.armedBySession.delete(sessionID)
}

function revokeSessionCapabilitiesAtTerminal(
  runtime: OpenCode2DirectLifecycleRuntime,
  sessionID: string,
  boundaryGeneration: number,
): void {
  for (const [key, capability] of runtime.capabilities) {
    if (capability.sessionID !== sessionID) continue
    // Direct command admission happens before its execution starts. Bind the
    // capability to the next observed execution generation so a delayed
    // terminal from the previous execution cannot revoke newer authority.
    if (capability.executionGeneration > boundaryGeneration) continue
    runtime.capabilities.delete(key)
    if (runtime.armedBySession.get(sessionID) === key) runtime.armedBySession.delete(sessionID)
  }
}

export function observeOpenCode2LifecycleBoundary(
  runtime: OpenCode2DirectLifecycleRuntime,
  event: unknown,
): "execution-started" | "execution-terminal" | "session-deleted" | undefined {
  const item = record(event)
  const type = firstString(item?.type)
  const sessionID = sessionIDFromEvent(event)
  if (!type || !sessionID) return undefined

  if (type === "session.execution.started") {
    beginExecutionGeneration(runtime, sessionID)
    return "execution-started"
  }

  if (
    type === "session.execution.succeeded"
    || type === "session.execution.failed"
    || type === "session.execution.interrupted"
  ) {
    const generation = runtime.activeExecutionGenerationBySession.get(sessionID)
      ?? currentExecutionGeneration(runtime, sessionID)
    revokeSessionCapabilitiesAtTerminal(runtime, sessionID, generation)
    runtime.activeExecutionGenerationBySession.delete(sessionID)
    return "execution-terminal"
  }

  if (type === "session.deleted") {
    directPreparationByRuntime.get(runtime)?.delete(sessionID)
    deleteSessionCapabilities(runtime, sessionID)
    runtime.executionGenerationBySession.delete(sessionID)
    runtime.activeExecutionGenerationBySession.delete(sessionID)
    runtime.settledGoalExecutionGenerationBySession.delete(sessionID)
    return "session-deleted"
  }

  return undefined
}

export interface OpenCode2AuthorityBoundaryObservation {
  kind?: "compaction-execution" | "execution-started" | "execution-terminal" | "session-deleted"
  sessionID?: string
  generation?: number
  compaction: OpenCode2CompactionBoundaryResult
}

export function inspectOpenCode2AuthorityBoundary(
  runtime: OpenCode2DirectLifecycleRuntime,
  compactionRuntime: OpenCode2CompactionBoundaryRuntime,
  event: unknown,
): OpenCode2AuthorityBoundaryObservation {
  const type = firstString(record(event)?.type)
  const sessionID = sessionIDFromEvent(event)
  const generationBefore = sessionID
    ? runtime.activeExecutionGenerationBySession.get(sessionID) ?? currentExecutionGeneration(runtime, sessionID)
    : undefined
  const compaction = observeOpenCode2CompactionBoundary(compactionRuntime, event)

  // A compaction execution still receives a normal execution.started event, so
  // let that event advance generation ownership. Only its terminal is consumed
  // by the compaction coordinator.
  if (compaction.consumedExecution) {
    if (sessionID) runtime.activeExecutionGenerationBySession.delete(sessionID)
    return {
      kind: "compaction-execution",
      ...(sessionID ? { sessionID } : {}),
      ...(generationBefore !== undefined ? { generation: generationBefore } : {}),
      compaction,
    }
  }

  const lifecycle = observeOpenCode2LifecycleBoundary(runtime, event)
  const generation = lifecycle === "execution-started" && sessionID
    ? runtime.activeExecutionGenerationBySession.get(sessionID)
    : lifecycle === "execution-terminal"
      ? generationBefore
      : undefined

  if (lifecycle === "session-deleted" && sessionID) {
    compactionRuntime.sessions.delete(sessionID)
  }

  return {
    ...(lifecycle ? { kind: lifecycle } : {}),
    ...(sessionID ? { sessionID } : {}),
    ...(generation !== undefined ? { generation } : {}),
    compaction,
  }
}

export function observeOpenCode2AuthorityBoundary(
  runtime: OpenCode2DirectLifecycleRuntime,
  compactionRuntime: OpenCode2CompactionBoundaryRuntime,
  event: unknown,
): "compaction-execution" | "execution-started" | "execution-terminal" | "session-deleted" | undefined {
  return inspectOpenCode2AuthorityBoundary(runtime, compactionRuntime, event).kind
}

function revokeCapability(runtime: OpenCode2DirectLifecycleRuntime, capability: OpenCode2DirectCapability): void {
  const key = directCapabilityKey(capability.sessionID, capability.messageID)
  if (runtime.capabilities.get(key) !== capability) return
  runtime.capabilities.delete(key)
  if (runtime.armedBySession.get(capability.sessionID) === key) {
    runtime.armedBySession.delete(capability.sessionID)
  }
}

function authorizationContext(capability: OpenCode2DirectCapability): string {
  return [
    "OpenCode Goal V2 host-authenticated lifecycle command.",
    `The host authenticated the current user message as a direct /goalx command for action ${capability.action}.`,
    `Call ${V2_CONTROL_TOOL} exactly once with the exact authorized Goal arguments in its command field: ${JSON.stringify(capability.command)}.`,
    "Do not alter the lifecycle action or arguments. The tool is single-use, validates the host-bound message capability, and rejects mismatch or replay.",
  ].join("\n")
}

async function interruptBeforeDirectMutation(
  ctx: OpenCode2ExperimentalContext,
  sessionID: string,
  action: ReturnType<typeof parseGoalCommand>["action"],
  runtime: OpenCode2DirectLifecycleRuntime,
): Promise<void> {
  if (!["edit", "pause", "clear"].includes(action)) return
  if (typeof ctx.session.interrupt !== "function") {
    throw new Error(`OpenCode Goals V2 direct lifecycle requires session.interrupt() before /goalx ${action} can run.`)
  }
  // A rejection envelope is not an acknowledged interruption. Bound the
  // host wait and leave persisted state untouched if the outcome is uncertain.
  const response = await withinGoalHostWait("session interruption", () => {
    requireLifecycleAuthority(runtime)
    return ctx.session.interrupt!({ sessionID })
  }, 15000)
  assertGoalPromptAccepted(response, "session interruption")
  requireLifecycleAuthority(runtime)
}

async function promptDirectReadOnly(
  ctx: OpenCode2ExperimentalContext,
  input: OpenCode2DirectCommandInvocation,
  text: string,
): Promise<void> {
  if (typeof ctx.session.prompt !== "function") {
    throw new Error("OpenCode Goals V2 direct lifecycle requires session.prompt().")
  }
  const response = await ctx.session.prompt({
    ...input.prompt,
    sessionID: input.sessionID,
    text,
    metadata: { opencode_goal_v2_direct_command: true, opencode_goal_v2_read_only: true },
    delivery: input.delivery ?? "steer",
    resume: true,
  })
  assertGoalPromptAccepted(response, "read-only report")
}

function readOnlyCommandPrompt(kind: "status" | "contract", text: string): string {
  return [
    text,
    "",
    `This is the persisted OpenCode Goal ${kind}. Respond with this information only; do not perform work or mutate Goal lifecycle state.`,
  ].join("\n")
}

function requireDirectLifecycleCapabilities(
  ctx: OpenCode2ExperimentalContext,
  action: ReturnType<typeof parseGoalCommand>["action"],
): void {
  if ((DIRECT_LIFECYCLE_MUTATION_ACTIONS.has(action) || DIRECT_READ_ACTIONS.has(action)) && typeof ctx.session.prompt !== "function") {
    throw new Error(`OpenCode Goals V2 direct lifecycle requires session.prompt() before /goalx ${action} can run.`)
  }
  if (["edit", "pause", "clear"].includes(action) && typeof ctx.session.interrupt !== "function") {
    throw new Error(`OpenCode Goals V2 direct lifecycle requires session.interrupt() before /goalx ${action} can run.`)
  }
}

async function loadDirectGoal(ctx: OpenCode2ExperimentalContext, sessionID: string, directory: string): Promise<GoalState | null> {
  const resolved = await resolveSessionDirectory(ctx, sessionID)
  if (path.relative(directory, resolved) !== "") {
    throw new Error("OpenCode Goals V2 direct lifecycle capability workspace changed before execution; no Goal state was changed.")
  }
  return await new GoalStore(directory).load(sessionID)
}

async function applyAuthorizedGoalMutation(
  ctx: OpenCode2ExperimentalContext,
  sessionID: string,
  directory: string,
  parsed: ReturnType<typeof parseGoalCommand>,
  expectedGoal: ExpectedGoalIdentity,
  runtime: OpenCode2DirectLifecycleRuntime,
  stillAuthorized: () => void,
): Promise<{ goal: GoalState | null; message?: string; kickoff?: boolean }> {
  const assertAuthority = () => { requireLifecycleAuthority(runtime); stillAuthorized() }
  assertAuthority()
  const resolved = await resolveSessionDirectory(ctx, sessionID)
  if (path.relative(directory, resolved) !== "") {
    throw new Error("OpenCode Goals V2 direct lifecycle capability workspace changed before persistence; no Goal state was changed.")
  }

  if (actionNeedsCompanionCheck(parsed.action)) await requireCompanionIdle(ctx, directory, sessionID)
  const store = new GoalStore(directory, { onTransition: createGoalTransitionNotifier(directory) })
  let goal = await store.load(sessionID)
  assertAuthority()
  if (!matchesGoalIdentity(goal, expectedGoal)) {
    throw new Error("Goal identity or revision changed since the native command was admitted. Reissue the command; no Goal state was changed.")
  }
  assertDirectLifecycleSessionMutable(goal, parsed.action)
  const atomicExpected = goal ? { id: goal.id, revision: goal.revision, status: goal.status } : null

  const controlPlane = await applyOpenCode2ControlPlaneMutation(directory, sessionID, parsed, { expectedGoal })
  if (controlPlane?.ok === false) throw new Error(controlPlane.message)
  if (controlPlane) return controlPlane

  if (parsed.action === "pause") {
    if (!goal) return { goal: null }
    const result = await mutateGoal(store, sessionID, latest => {
      assertAuthority()
      if (!matchesGoalIdentity(latest, expectedGoal)) return null
      assertDirectLifecycleSessionMutable(latest, parsed.action)
      return pauseGoal(latest)
    })
    if (!result?.wrote) throw new Error("Goal changed before pause; reissue the command.")
    return { goal: result.goal }
  }

  if (parsed.action === "clear") {
    await store.clear(sessionID, { expectedGoal: atomicExpected })
    return { goal: null }
  }

  if (parsed.action === "resume") {
    if (!goal) throw new Error("No goal exists to resume. No Goal state was changed.")
    const result = await mutateGoal(store, sessionID, latest => {
      assertAuthority()
      if (!matchesGoalIdentity(latest, expectedGoal)) return null
      assertDirectLifecycleSessionMutable(latest, parsed.action)
      if (latest.status === "budget_limited" && budgetLimitHits(latest.usage, latest.budget).length) {
        throw new Error("Goal budget is still exhausted. Increase or clear the reached limit before resuming; no Goal state was changed.")
      }
      return resumeGoal(latest)
    })
    if (!result?.wrote) throw new Error("Goal changed before resume; reissue the command.")
    return { goal: result.goal }
  }

  if (!parsed.objective) {
    throw new Error('Usage: /goalx <objective> [--accept "criterion"] [--check "command"]')
  }

  if (parsed.action === "create") {
    if (goal && goal.status !== "completed") {
      throw new Error("An unfinished goal already exists. Use /goalx edit, /goalx clear, or complete it first. No Goal state was changed.")
    }
    goal = createGoal({
      sessionID,
      objective: parsed.objective,
      ...(parsed.completionMode ? { completionMode: parsed.completionMode } : {}),
      acceptance: parsed.acceptance,
      constraints: parsed.constraints,
      checks: parsed.checks,
      files: parsed.files,
      ...(parsed.notifyCommand ? { notifyCommand: parsed.notifyCommand } : {}),
      ...(parsed.unitCommand && parsed.freshSessionPerUnit ? {
        unitRotation: { command: parsed.unitCommand, freshSessionPerUnit: true as const },
      } : {}),
      budget: directBudgetPatch(parsed),
    })
    if (goal.unitRotation) {
      goal = observeInitialGoalUnit(
        goal,
        await readGoalUnitIdentity(goal.unitRotation.command, directory),
      )
    }
    assertAuthority()
    await store.save(goal, { expectedGoal: atomicExpected })
    return { goal }
  }

  if (parsed.action !== "edit") {
    throw new Error(`OpenCode Goals V2 direct lifecycle capability cannot mutate /goalx ${parsed.action}. No Goal state was changed.`)
  }
  if (!goal) throw new Error("No goal exists to edit. No Goal state was changed.")

  goal = editGoal(goal, {
    objective: parsed.objective,
    ...(parsed.completionMode ? { completionMode: parsed.completionMode } : {}),
    ...(parsed.acceptance.length ? { acceptance: parsed.acceptance } : {}),
    ...(parsed.constraints.length ? { constraints: parsed.constraints } : {}),
    ...(parsed.checks.length ? { checks: parsed.checks } : {}),
    ...(parsed.files.length ? { files: parsed.files } : {}),
    ...(parsed.notifyCommand ? { notifyCommand: parsed.notifyCommand } : {}),
    ...(parsed.unitCommand && parsed.freshSessionPerUnit ? {
      unitRotation: { command: parsed.unitCommand, freshSessionPerUnit: true as const },
    } : {}),
  })
  const budgetPatch = directBudgetPatch(parsed)
  if (Object.keys(budgetPatch).length) goal = applyGoalBudget(goal, budgetPatch)
  if (goal.unitRotation && goal.unitRotation.currentUnit === undefined) {
    goal = observeInitialGoalUnit(
      goal,
      await readGoalUnitIdentity(goal.unitRotation.command, directory),
    )
  }
  assertAuthority()
  await store.save(goal, { expectedGoal: atomicExpected })
  return { goal }
}

async function executeAuthorizedGoalControl(
  ctx: OpenCode2ExperimentalContext,
  runtime: OpenCode2DirectLifecycleRuntime,
  autonomousRuntime: OpenCode2AutonomousRuntime | undefined,
  input: { command?: unknown },
  toolContext: OpenCode2ExperimentalToolContext,
): Promise<ReturnType<typeof toolResponse>> {
  const sessionID = firstString(toolContext?.sessionID)
  if (!sessionID) throw new Error("OpenCode Goals V2 authorized control requires a sessionID")

  requireLifecycleAuthority(runtime)
  const key = runtime.armedBySession.get(sessionID)
  const capability = key ? runtime.capabilities.get(key) : undefined
  if (!key || !capability) {
    throw new Error("OpenCode Goals V2 lifecycle capability is not armed for this request. No Goal state was changed.")
  }

  // A tool invocation is the one allowed attempt. Revoke before validating any
  // model-controlled arguments so mismatch, errors, and persistence failures
  // cannot be retried or replayed without a fresh direct command.
  runtime.armedBySession.delete(sessionID)
  runtime.capabilities.delete(key)

  if (capability.state !== "armed" || capability.expiresAt < Date.now()) {
    throw new Error("OpenCode Goals V2 lifecycle capability expired or was not armed. No Goal state was changed.")
  }
  if (isReadOnlyAgent(toolContext.agent) || (capability.agent && firstString(toolContext.agent)?.toLowerCase() !== capability.agent.toLowerCase())) {
    throw new Error("OpenCode Goals V2 lifecycle capability agent mismatch; Plan/read-only execution cannot mutate Goal state.")
  }

  const raw = normalizedGoalArguments(String(input?.command ?? ""))
  const parsed = parseGoalCommand(raw)
  if (canonicalGoalCommand(parsed) !== capability.canonicalCommand) {
    throw new Error("OpenCode Goals V2 lifecycle capability arguments do not match the authenticated direct command. No Goal state was changed.")
  }

  const preparation = claimDirectPreparation(runtime, sessionID)
  let applied: Awaited<ReturnType<typeof applyAuthorizedGoalMutation>>
  let stillCurrent = false
  try {
    applied = await applyAuthorizedGoalMutation(ctx, sessionID, capability.directory, parsed, capability.expectedGoal, runtime, preparation.assert)
    stillCurrent = preparation.current() && !runtime.authorityLost
  } finally { preparation.release() }
  if (autonomousRuntime && stillCurrent) clearOpenCode2GoalOwnership(autonomousRuntime, sessionID)
  const goal = applied.goal
  const shouldKickoff = Boolean(
    goal?.status === "active"
    && (
      applied.kickoff
      || parsed.action === "create"
      || parsed.action === "edit"
      || parsed.action === "resume"
    )
  )
  if (autonomousRuntime && stillCurrent && shouldKickoff && goal) {
    rememberOpenCode2GoalKickoff(
      autonomousRuntime,
      sessionID,
      capability.executionGeneration,
      goal,
    )
  }
  const message = applied.message
    ? `${applied.message}\nThe single-use host capability is consumed.`
    : goal
      ? `Authorized /goalx ${parsed.action} applied. Persisted Goal status: ${goal.status}. The single-use capability is consumed.`
      : `Authorized /goalx ${parsed.action} applied. No active Goal remains. The single-use capability is consumed.`
  return toolResponse(message, goal)
}

export async function executeOpenCode2DirectGoalCommand(
  ctx: OpenCode2ExperimentalContext,
  input: OpenCode2DirectCommandInvocation,
  runtime: OpenCode2DirectLifecycleRuntime,
  options: {
    onAdminMutation?: (
      sessionID: string,
      parsed: ReturnType<typeof parseGoalCommand>,
      result: Awaited<ReturnType<typeof applyOpenCode2ControlPlaneMutation>>,
    ) => Promise<void>
  } = {},
): Promise<{ action: string; goal: GoalState | null; messageID?: string; dispatched: boolean; message?: string }> {
  if (!directLifecycleEnabled(ctx)) {
    throw new Error(`OpenCode Goals V2 direct lifecycle is disabled by plugin options or ${OPENCODE2_DIRECT_LIFECYCLE_ENV}. Enable options.lifecycle or remove/set the environment override to 1.`)
  }
  if (!input?.sessionID) throw new Error("OpenCode Goals V2 direct command requires a sessionID")

  const raw = normalizedGoalArguments(input.prompt?.text ?? "")
  const parsed = parseGoalCommand(raw)
  if (!DIRECT_MUTATION_ACTIONS.has(parsed.action) && !DIRECT_READ_ACTIONS.has(parsed.action)) {
    throw new Error(`OpenCode Goals V2 direct lifecycle does not support /goalx ${parsed.action}. No Goal state was changed.`)
  }
  requireDirectLifecycleCapabilities(ctx, parsed.action)
  const preparation = claimDirectPreparation(runtime, input.sessionID)
  const assertAuthority = () => { preparation.assert(); requireLifecycleAuthority(runtime) }
  const report = (text: string) => {
    preparation.assert()
    // Presentation owns no preparation slot after the host call starts.
    preparation.release()
    return promptDirectReadOnly(ctx, input, text)
  }
  try {
  if (DIRECT_MUTATION_ACTIONS.has(parsed.action)) {
    assertAuthority()
    // An explicit edit/pause/clear can supersede a previous command through
    // its interruption boundary. Ordinary create/resume/admin must not
    // silently overwrite a live single-use capability.
    if (!["edit","pause","clear"].includes(parsed.action)) {
      for (const capability of runtime.capabilities.values()) {
        if (capability.sessionID === input.sessionID && capability.expiresAt >= Date.now()) {
          throw new Error("Another GoalX command is awaiting execution. Inspect status before issuing another mutation.")
        }
      }
    }
  }

  const directory = await resolveSessionDirectory(ctx, input.sessionID)
  const goal = await loadDirectGoal(ctx, input.sessionID, directory)
  preparation.assert()
  assertDirectLifecycleSessionMutable(goal, parsed.action)

  const readOnly = await readOpenCode2ControlPlane(directory, input.sessionID, parsed)
  if (readOnly !== undefined) {
    await report(readOnlyCommandPrompt(
      parsed.action === "contract" ? "contract" : "status",
      readOnly,
    ))
    return { action: parsed.action, goal, dispatched: false }
  }

  assertAuthority()
  if (actionNeedsCompanionCheck(parsed.action)) await requireCompanionIdle(ctx, directory, input.sessionID)
  assertAuthority()

  if ((parsed.action === "create" || parsed.action === "edit") && !parsed.objective) {
    throw new Error('Usage: /goalx <objective> [--accept "criterion"] [--check "command"]')
  }
  if (parsed.action === "create" && goal && goal.status !== "completed") {
    throw new Error("An unfinished goal already exists. Use /goalx edit, /goalx clear, or complete it first. No Goal state was changed.")
  }
  if (parsed.action === "edit" && !goal) {
    throw new Error("No goal exists to edit. No Goal state was changed.")
  }
  if (parsed.action === "resume" && !goal) {
    await report("No goal exists. Respond only with that fact; do not perform work.")
    return { action: parsed.action, goal: null, dispatched: false }
  }
  if (parsed.action === "resume" && goal?.status === "budget_limited" && budgetLimitHits(goal.usage, goal.budget).length) {
    await report(
      readOnlyCommandPrompt("status", `${formatStatus(goal)}\nBudget is still exhausted. Increase or clear the reached limit before resuming.`),
    )
    return { action: parsed.action, goal, dispatched: false }
  }

  if (OPENCODE2_EXTRA_MUTATION_ACTIONS.has(parsed.action)) {
    await interruptBeforeDirectMutation(ctx, input.sessionID, parsed.action, runtime)
    // The preceding host calls can race with a location move or peer admission.
    const latest = await loadDirectGoal(ctx, input.sessionID, directory)
    const expectedGoal: ExpectedGoalIdentity = goal ? { id: goal.id, revision: goal.revision, status: goal.status } : null
    if (["budget", "restore", "next"].includes(parsed.action) && !matchesGoalIdentity(latest, expectedGoal)) {
      throw new Error("Goal changed before administration; refresh and reissue the command.")
    }
    if (actionNeedsCompanionCheck(parsed.action)) await requireCompanionIdle(ctx, directory, input.sessionID)
    assertAuthority()
    const applied = await applyOpenCode2ControlPlaneMutation(directory, input.sessionID, parsed, { expectedGoal })
    if (!applied) {
      throw new Error(`OpenCode Goals V2 direct admin command did not handle /goalx ${parsed.action}. No Goal state was changed.`)
    }
    if (applied.ok === false) throw new Error(applied.message)
    let message = applied.message
    const committedOwner = preparation.current() && !runtime.authorityLost
    preparation.release()
    // The administrative write has already committed. A failed follow-up
    // must not invite the user to repeat a successful queue/history mutation.
    if (!committedOwner) {
      if (applied.kickoff) message += "\nGoal saved, but continuation authority was lost. Reload and inspect /goalx status before resuming."
    } else {
      try { await options.onAdminMutation?.(input.sessionID, parsed, applied) }
      catch { message += "\nThe administrative change was saved; its follow-up could not be confirmed. Inspect /goalx status before retrying." }
    }
    // Queue/budget/history maintenance must not steer an ongoing Goal, and a
    // just-activated Goal already has its own continuation. Do not enqueue
    // a presentation prompt that can supersede its last-user-message owner.
    // Idle, inactive sessions keep the historical chat acknowledgement.
    if (committedOwner && !directPreparationByRuntime.get(runtime)?.has(input.sessionID)
      && !runtime.authorityLost && typeof ctx.session.prompt === "function" && !applied.kickoff
      && applied.goal?.status !== "active"
      && !runtime.activeExecutionGenerationBySession.has(input.sessionID)) {
      try {
        await promptDirectReadOnly(
          ctx,
          input,
          `${message}\n\nThis Goal administration mutation was applied directly by the host-native /goalx command. Respond with this result only; do not perform project work or mutate Goal state.`,
        )
      } catch {
        // The admin mutation is already durably committed. A presentation-only
        // follow-up must never convert a successful host mutation into a false
        // failure or retry the mutation.
      }
    }
    return {
      action: parsed.action,
      goal: applied.goal,
      dispatched: false,
      message,
    }
  }

  const expectedGoal: ExpectedGoalIdentity = goal ? { id: goal.id, revision: goal.revision, status: goal.status } : null
  await interruptBeforeDirectMutation(ctx, input.sessionID, parsed.action, runtime)
  const current = await loadDirectGoal(ctx, input.sessionID, directory)
  if (!matchesGoalIdentity(current, expectedGoal)) {
    throw new Error("Goal changed during command preparation; reissue the command.")
  }
  assertDirectLifecycleSessionMutable(current, parsed.action)
  if (actionNeedsCompanionCheck(parsed.action)) await requireCompanionIdle(ctx, directory, input.sessionID)
  assertAuthority()
  const admissionGeneration = currentExecutionGeneration(runtime, input.sessionID)

  if (typeof ctx.session.prompt !== "function") {
    throw new Error("OpenCode Goals V2 direct lifecycle requires session.prompt().")
  }

  const promptInput = {
    ...input.prompt,
    sessionID: input.sessionID,
    text: raw,
    metadata: {
      opencode_goal_v2_direct_command: true,
      opencode_goal_v2_action: parsed.action,
    },
    ...(input.delivery !== undefined ? { delivery: input.delivery } : {}),
  }
  const admitted = await withinGoalHostWait("direct command admission", () => {
    assertAuthority()
    if (currentExecutionGeneration(runtime, input.sessionID) !== admissionGeneration) throw new Error("Goal execution changed before command admission")
    return ctx.session.prompt!({ ...promptInput, resume: false })
  }, 30000)
  assertGoalPromptAccepted(admitted)
  const messageID = goalPromptMessageID(admitted)
  if (!messageID) {
    throw new Error("OpenCode Goals V2 direct lifecycle did not receive a host user-message ID; no Goal state was changed.")
  }

  // Admission without resume may await transport while the Goal or session
  // changes. Never grant a capability to an obsolete admitted command.
  if (actionNeedsCompanionCheck(parsed.action)) await requireCompanionIdle(ctx, directory, input.sessionID)
  const admittedGoal = await loadDirectGoal(ctx, input.sessionID, directory)
  if (!matchesGoalIdentity(admittedGoal, expectedGoal) || currentExecutionGeneration(runtime, input.sessionID) !== admissionGeneration) {
    throw new Error("Goal or execution changed after command admission; the admitted message was not resumed. Reissue the command.")
  }
  assertDirectLifecycleSessionMutable(admittedGoal, parsed.action)
  assertAuthority()
  const capability: OpenCode2DirectCapability = {
    sessionID: input.sessionID,
    messageID,
    directory,
    command: raw,
    canonicalCommand: canonicalGoalCommand(parsed),
    expectedGoal,
    action: parsed.action,
    createdAt: Date.now(),
    expiresAt: Date.now() + DIRECT_CAPABILITY_TTL_MS,
    executionGeneration: currentExecutionGeneration(runtime, input.sessionID) + 1,
    state: "pending",
  }
  const key = directCapabilityKey(input.sessionID, messageID)
  deleteSessionCapabilities(runtime, input.sessionID)
  runtime.capabilities.set(key, capability)

  try {
    assertAuthority()
    preparation.release()
    const resumed = await ctx.session.prompt({ ...promptInput, id: messageID, resume: true })
    assertGoalPromptAccepted(resumed)
    const resumedMessageID = goalPromptMessageID(resumed)
    if (resumedMessageID && resumedMessageID !== messageID) {
      revokeCapability(runtime, capability)
      throw new Error("OpenCode Goals V2 direct lifecycle returned a different host user-message ID; execution outcome is uncertain. Inspect the session and /goalx status before retrying.")
    }
  } catch (error) {
    revokeCapability(runtime, capability)
    throw error
  }

  return { action: parsed.action, goal, messageID, dispatched: true }
  } finally { preparation.release() }
}

/**
 * Read-only compatibility entrypoint retained for callers that do not enter
 * through the host-native direct /goalx command boundary. Status/contract and
 * other read surfaces remain available, while lifecycle mutation fails closed
 * without host-authorized command identity.
 */
export async function executeOpenCode2GoalControl(
  ctx: OpenCode2ExperimentalContext,
  rawArguments: string,
  toolContext: OpenCode2ExperimentalToolContext,
): Promise<ReturnType<typeof toolResponse>> {
  if (!toolContext?.sessionID) throw new Error("OpenCode Goals V2 control requires a sessionID")
  const directory = await resolveSessionDirectory(ctx, toolContext.sessionID)
  const store = new GoalStore(directory)
  const parsed = parseGoalCommand(rawArguments ?? "")
  const goal = await store.load(toolContext.sessionID)

  const shown = await readOpenCode2ControlPlane(directory, toolContext.sessionID, parsed)
  if (shown !== undefined) return toolResponse(shown, goal)
  return toolResponse(V2_READ_ONLY_NOTICE, goal)
}

const controlOutputSchema = {
  type: "object",
  properties: {
    message: { type: "string" },
    status: { anyOf: [{ type: "string" }, { type: "null" }] },
    goalID: { anyOf: [{ type: "string" }, { type: "null" }] },
    revision: { anyOf: [{ type: "integer" }, { type: "null" }] },
  },
  required: ["message", "status", "goalID", "revision"],
  additionalProperties: false,
} as const


const authorizedControlInputSchema = {
  type: "object",
  properties: {
    command: {
      type: "string",
      description: "Exact Goal command arguments authorized by the host-native direct /goalx command.",
    },
  },
  required: ["command"],
  additionalProperties: false,
} as const


function addExperimentalCommand(commands: any, name: string, definition: any): void {
  const add = commands?.add
  if (typeof add !== "function") {
    throw new Error("OpenCode Goals V2 direct lifecycle requires a command draft with add().")
  }
  if (add.length === 1) {
    add.call(commands, { ...definition, name })
    return
  }
  add.call(commands, name, definition)
}

function addExperimentalTool(tools: any, name: string, definition: any): void {
  const add = tools?.add
  if (typeof add !== "function") {
    throw new Error("OpenCode Goals V2 adapter requires a tool draft with add().")
  }

  // beta-17498 exposes add(definition) and validates definition.name after the
  // transform callback returns. Earlier local prototypes used
  // add(name, definition, options), so retain that shape only when the host
  // explicitly exposes a multi-argument function.
  if (add.length === 1) {
    add.call(tools, {
      ...definition,
      name,
      options: definition?.options ?? { codemode: false },
      // Older beta adapters read this legacy top-level hint while current
      // OpenCode 2 Tool.Info reads options.codemode.
      codemode: false,
    })
    return
  }
  add.call(tools, name, definition, { codemode: false })
}

type NativeCleanup = () => Promise<void>

export type GoalLifecycleHealth = "Initializing" | "Connected" | "Read-only" | "Unavailable"
// Native setup and the optional status RPC share the same context identity.
// A weak entry avoids retaining disposed host instances.
const lifecycleHealthByContext = new WeakMap<OpenCode2ExperimentalContext, () => GoalLifecycleHealth>()
export function getGoalLifecycleHealth(ctx: OpenCode2ExperimentalContext): GoalLifecycleHealth {
  return lifecycleHealthByContext.get(ctx)?.() ?? "Initializing"
}

// A V2 host owns registrations, but it cannot run our returned cleanup when
// setup rejects before returning it. Roll back our subscription/timers first
// and preserve the original registration error.
function protectNativeSetup(
  setup: (ctx: OpenCode2ExperimentalContext, onCleanup: (cleanup: NativeCleanup) => void) => Promise<NativeCleanup>,
): (ctx: OpenCode2ExperimentalContext) => Promise<NativeCleanup> {
  return async (ctx) => {
    let cleanup: NativeCleanup | undefined
    try {
      return await setup(ctx, (value) => { cleanup = value })
    } catch (error) {
      await cleanup?.().catch(() => undefined)
      throw error
    }
  }
}

export const OpenCode2GoalsExperimental = {
  id: OPENCODE2_EXPERIMENTAL_PLUGIN_ID,
  setup: protectNativeSetup(async (ctx: OpenCode2ExperimentalContext, onCleanup) => {
    const runtime = createOpenCode2DirectLifecycleRuntime()
    const compactionRuntime = createOpenCode2CompactionBoundaryRuntime()
    const autonomousRuntime = createOpenCode2AutonomousRuntime()
    const telemetryRuntime = createOpenCode2TelemetryRuntime()
    const toolProgressRuntime = createOpenCode2ToolProgressRuntime()
    const hostLimitRuntime = createOpenCode2HostLimitRuntime()
    const hostLimitRetryTimers = new Map<string, ReturnType<typeof setTimeout>>()
    const autonomousDispatching = new Map<string, symbol>()
    // SDK 2.4.4: idle is not a proof that session-owned background work ended.
    const backgroundPending = new Set<string>()
    const backgroundChildren = new Map<string, Set<string>>()
    const backgroundWaitTimers = new Map<string, ReturnType<typeof setTimeout>>()
    const deferredBackground = new Map<string, {
      goalID: string; revision: number; generation: number; prompt: string; source: OpenCode2GoalContinuationSource
    }>()
    const handoffDispatching = new Map<string, symbol>()
    const handoffRetryTimers = new Map<string, ReturnType<typeof setTimeout>>()
    const pendingModelResume = new Map<string, { goalID: string; revision: number; generation: number }>()
    // A plain foreground "continue" has no Goal work-tool authority. Only a
    // successful, exact-message execution boundary may schedule a fresh
    // host-owned Goal continuation; ordinary foreground turns stay unowned.
    const pendingPlainResume = new Map<string, {
      messageID: string
      goalID: string
      revision: number
      generation?: number
    }>()
    const lifecycleEnabled = directLifecycleEnabled(ctx)
    const autonomousEnabled = lifecycleEnabled && autonomousEnabledByConfig(ctx)
    let setupReady = false
    lifecycleHealthByContext.set(ctx, () => runtime.authorityLost ? "Unavailable" :
      !lifecycleEnabled ? "Read-only" : !setupReady ? "Initializing" : "Connected")
    const verifierModel = await resolveOpenCode2VerifierModel(ctx)
    const semanticVerifier = createOpenCode2SemanticVerifierRuntime(
      ctx.session,
      async (sessionID) => await resolveSessionDirectory(ctx, sessionID),
      {
        timeoutMs: openCode2VerifierTimeoutMs(ctx),
        ...(verifierModel ? { model: verifierModel } : {}),
      },
    )
    const workTools = createOpenCode2GoalWorkTools({
      autonomousRuntime,
      resolveDirectory: async (sessionID) => await resolveSessionDirectory(ctx, sessionID),
      semanticVerifier,
    })
    const lifecycleAbort = new AbortController()
    // The host event envelope has an ID. Replayed events must not create
    // another execution generation or count a completed step twice.
    // Bound retained IDs; never deduplicate by payload text or timestamps.
    const seenLifecycleEvents = new Set<string>()
    const MAX_SEEN_LIFECYCLE_EVENTS = 8192
    function seenLifecycleEvent(event: unknown): boolean {
      const envelope = record(event)
      const id = firstString(envelope?.id)
      if (!id) return false
      const key = JSON.stringify([firstString(envelope?.type), sessionIDFromEvent(event), id])
      if (seenLifecycleEvents.has(key)) return true
      seenLifecycleEvents.add(key)
      if (seenLifecycleEvents.size > MAX_SEEN_LIFECYCLE_EVENTS) {
        const oldest = seenLifecycleEvents.values().next().value
        if (oldest !== undefined) seenLifecycleEvents.delete(oldest)
      }
      return false
    }
    function revokeEventAuthority() {
      if (runtime.authorityLost) return
      runtime.authorityLost = true
      directPreparationByRuntime.get(runtime)?.clear()
      seenLifecycleEvents.clear()
      semanticVerifier.revoke()
      runtime.capabilities.clear()
      runtime.armedBySession.clear()
      runtime.activeExecutionGenerationBySession.clear()
      autonomousRuntime.pendingPromptBySession.clear()
      autonomousRuntime.executionOwnerBySession.clear()
      autonomousRuntime.kickoffBySession.clear()
      pendingModelResume.clear()
      pendingPlainResume.clear()
      for (const timer of hostLimitRetryTimers.values()) clearTimeout(timer)
      hostLimitRetryTimers.clear()
      for (const timer of handoffRetryTimers.values()) clearTimeout(timer)
      handoffRetryTimers.clear()
      for (const timer of backgroundWaitTimers.values()) clearTimeout(timer)
      backgroundWaitTimers.clear()
      deferredBackground.clear()
    }
    let lifecycleTask: Promise<void> | undefined
    let cleanupTask: Promise<void> | undefined
    const dispose = (): Promise<void> => {
      if (cleanupTask) return cleanupTask
      // Publish the shared promise before abort listeners can re-enter cleanup.
      cleanupTask = Promise.resolve().then(async () => {
        runtime.capabilities.clear()
        runtime.armedBySession.clear()
        runtime.executionGenerationBySession.clear()
        runtime.activeExecutionGenerationBySession.clear()
        runtime.settledGoalExecutionGenerationBySession.clear()
        compactionRuntime.sessions.clear()
        autonomousRuntime.pendingPromptBySession.clear()
        autonomousRuntime.executionOwnerBySession.clear()
        autonomousRuntime.kickoffBySession.clear()
        pendingModelResume.clear()
        pendingPlainResume.clear()
        telemetryRuntime.currentBySession.clear()
        toolProgressRuntime.shellPending.clear()
        for (const timer of hostLimitRetryTimers.values()) clearTimeout(timer)
        hostLimitRetryTimers.clear()
        for (const timer of handoffRetryTimers.values()) clearTimeout(timer)
        handoffRetryTimers.clear()
        hostLimitRuntime.successEpochBySession.clear()
        hostLimitRuntime.compactionReasonBySession.clear()
        hostLimitRuntime.compactionAttemptBySession.clear()
        autonomousDispatching.clear()
        backgroundPending.clear()
        backgroundChildren.clear()
        for (const timer of backgroundWaitTimers.values()) clearTimeout(timer)
        backgroundWaitTimers.clear()
        deferredBackground.clear()
        handoffDispatching.clear()
        if (lifecycleTask) {
          // Some old hosts never settle next()/return() after an abort.
          // Authority was already revoked; report an incomplete shutdown
          // instead of hanging the entire plugin reload.
          await withinGoalHostWait("event stream cleanup", () => lifecycleTask!, 5000)
            .catch(error => console.warn("[GoalX]", String(error)))
        }
      })
      revokeEventAuthority()
      lifecycleAbort.abort()
      return cleanupTask
    }
    onCleanup(dispose)

    const coordinatorGoal = async (sessionID: string) => {
      const directory = await resolveSessionDirectory(ctx, sessionID)
      const store = new GoalStore(directory, { onTransition: createGoalTransitionNotifier(directory) })
      const goal = await store.load(sessionID)
      return { directory, store, goal }
    }

    function forgetBackgroundContinuation(sessionID: string): void {
      const timer = backgroundWaitTimers.get(sessionID)
      if (timer) clearTimeout(timer)
      backgroundWaitTimers.delete(sessionID)
      deferredBackground.delete(sessionID)
    }

    function watchBackgroundContinuation(sessionID: string): void {
      const old = backgroundWaitTimers.get(sessionID)
      if (old) clearTimeout(old)
      backgroundWaitTimers.delete(sessionID)
      const expected = deferredBackground.get(sessionID)
      if (!expected || lifecycleAbort.signal.aborted) return
      const timer = setTimeout(() => {
        if (backgroundWaitTimers.get(sessionID) !== timer) return
        backgroundWaitTimers.delete(sessionID)
        void (async () => {
          if (lifecycleAbort.signal.aborted || deferredBackground.get(sessionID) !== expected) return
          // Do not pause a parent which has already resumed executing.
          if (runtime.activeExecutionGenerationBySession.has(sessionID) || autonomousDispatching.has(sessionID)) {
            watchBackgroundContinuation(sessionID)
            return
          }
          try {
            const { store } = await coordinatorGoal(sessionID)
            if (lifecycleAbort.signal.aborted || deferredBackground.get(sessionID) !== expected || backgroundWaitTimers.has(sessionID)) return
            const result = await mutateGoal(store, sessionID, (latest) => {
              if (lifecycleAbort.signal.aborted || deferredBackground.get(sessionID) !== expected || backgroundWaitTimers.has(sessionID)
                || runtime.activeExecutionGenerationBySession.has(sessionID) || autonomousDispatching.has(sessionID)
                || latest.id !== expected.goalID || latest.revision !== expected.revision || latest.status !== "active") return null
              return pauseGoal(latest, "No host-observed wake or child activity for 15 minutes while waiting on background work. Background work was not interrupted; inspect it and use /goalx resume.")
            })
            if (deferredBackground.get(sessionID) !== expected || backgroundWaitTimers.has(sessionID)) return
            if (result?.goal.status === "active" && (runtime.activeExecutionGenerationBySession.has(sessionID) || autonomousDispatching.has(sessionID))) {
              watchBackgroundContinuation(sessionID)
              return
            }
            forgetBackgroundContinuation(sessionID)
          } catch {
            // A transient store or host lookup error cannot authorize mutation.
            if (deferredBackground.get(sessionID) === expected && !backgroundWaitTimers.has(sessionID)) watchBackgroundContinuation(sessionID)
          }
        })()
      }, OPENCODE2_BACKGROUND_IDLE_LIMIT_MS)
      ;(timer as any).unref?.()
      backgroundWaitTimers.set(sessionID, timer)
    }

    const handleModelResumeContext = async (event: any): Promise<boolean> => {
      const sessionID = sessionIDFromEvent(event)
      if (!sessionID || isReadOnlyAgent(event?.agent)) {
        removeModelResumeTool(event)
        return false
      }

      const lastUserMessageID = eventLastUserMessageID(event)
      if (lastUserMessageID) {
        const key = directCapabilityKey(sessionID, lastUserMessageID)
        const owner = autonomousRuntime.executionOwnerBySession.get(sessionID)
        const goalOwned = owner?.messageID === lastUserMessageID
        const directOwned = runtime.capabilities.has(key) || runtime.armedBySession.get(sessionID) === key
        if (goalOwned || directOwned) {
          removeModelResumeTool(event)
          return false
        }
      }

      try {
        const { goal } = await coordinatorGoal(sessionID)
        if (!goal || goal.status !== "waiting_user") {
          removeModelResumeTool(event)
          return false
        }
        if (!event?.tools || typeof event.tools !== "object" || !event.tools[OPENCODE2_MODEL_RESUME_TOOL]) return false
        appendSystemContext(event, waitingUserResumeInstruction(goal))
        return true
      } catch {
        removeModelResumeTool(event)
        return false
      }
    }

    const settleModelResume = async (
      sessionID: string,
      generation: number,
      succeeded: boolean,
    ): Promise<GoalState | undefined> => {
      const pending = pendingModelResume.get(sessionID)
      if (!pending || pending.generation !== generation) return undefined
      pendingModelResume.delete(sessionID)
      if (!succeeded || lifecycleAbort.signal.aborted) return undefined
      try {
        const { store } = await coordinatorGoal(sessionID)
        const result = await mutateGoal(store, sessionID, (latest) => {
          if (latest.status !== "waiting_user" || latest.id !== pending.goalID || latest.revision !== pending.revision) return null
          return {
            ...resumeGoal(latest),
            skipNextStallCheck: true,
          }
        })
        return result?.wrote ? result.goal : undefined
      } catch {
        return undefined
      }
    }

    const recoverPersistedGoalExecutionOwner = async (
      sessionID: string,
      generation: number,
      goal: GoalState,
    ) => {
      if (typeof ctx.session.context !== "function" || lifecycleAbort.signal.aborted) return undefined

      let context: unknown
      try {
        context = await ctx.session.context({ sessionID })
      } catch {
        return undefined
      }
      if (lifecycleAbort.signal.aborted) return undefined

      const messages = sessionContextMessages(context)
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index]
        if (sessionMessageRole(message)?.toLowerCase() !== "user") continue

        const metadata = sessionMessageMetadata(message)
        if (metadata?.opencode_goal_v2_autonomous !== true) return undefined

        const goalID = firstString(metadata.opencode_goal_id)
        const revision = metadata.opencode_goal_revision
        const messageID = sessionMessageID(message)
        if (
          !messageID
          || goalID !== goal.id
          || typeof revision !== "number"
          || !Number.isSafeInteger(revision)
          || revision !== goal.revision
        ) return undefined

        return {
          messageID,
          goalID,
          revision,
          source: persistedContinuationSource(metadata.opencode_goal_v2_source),
          generation,
        }
      }
      return undefined
    }

    const applySuccessfulToolProgress = async (sessionID: string, callID: string) => {
      const owner = autonomousRuntime.executionOwnerBySession.get(sessionID)
      const tool = openCode2ToolTelemetry(telemetryRuntime, sessionID, callID)
      if (!owner || !tool?.name) return

      try {
        const { directory, store, goal } = await coordinatorGoal(sessionID)
        if (
          !goal
          || goal.status !== "active"
          || goal.id !== owner.goalID
          || goal.revision !== owner.revision
        ) return

        const fingerprints = await collectOpenCode2SuccessfulToolProgress(toolProgressRuntime, {
          sessionID,
          callID,
          tool: tool.name,
          args: tool.input,
          metadata: tool.metadata,
          directory,
          goalID: goal.id,
          revision: goal.revision,
        })
        if (!fingerprints.length) return

        const result = await mutateGoal(store, sessionID, (latest) => {
          if (latest.status !== "active" || latest.id !== owner.goalID || latest.revision !== owner.revision) return null
          const before = latest.progressRevision
          let next = latest
          for (const item of fingerprints) {
            next = markHostProgress(next, {
              fingerprint: item.fingerprint,
              source: `tool:${tool.name}`,
              summary: item.summary,
            })
          }
          return next.progressRevision === before ? null : next
        })
        if (result?.wrote) notifyGoal(directory, result.goal, "progress")
      } catch {
        // Progress telemetry is advisory. Never kill the V2 event subscriber
        // or authorize fallback mutation when hashing/state races fail.
      }
    }

    const rememberShellProgressStart = async (sessionID: string, callID: string) => {
      const owner = autonomousRuntime.executionOwnerBySession.get(sessionID)
      const tool = openCode2ToolTelemetry(telemetryRuntime, sessionID, callID)
      if (!owner || !tool?.name || (tool.name !== "shell" && tool.name !== "bash")) return

      try {
        const { directory, goal } = await coordinatorGoal(sessionID)
        if (
          !goal
          || goal.status !== "active"
          || goal.id !== owner.goalID
          || goal.revision !== owner.revision
        ) return
        await rememberOpenCode2ShellBefore(toolProgressRuntime, {
          sessionID,
          callID,
          tool: tool.name,
          args: tool.input,
          directory,
          goalID: goal.id,
          revision: goal.revision,
        })
      } catch {
        // Missing/unreadable state cannot authorize progress.
      }
    }

    const pauseAutonomousDispatchFailure = async (
      sessionID: string,
      goalID: string,
      revision: number,
      error: unknown,
      admissionUncertain: boolean,
      stillCurrent: () => boolean,
    ) => {
      if (!stillCurrent()) return
      try {
        const { store } = await coordinatorGoal(sessionID)
        if (!stillCurrent()) return
        // A lost reply after native invocation can hide accepted model work.
        // Generic retries allocate a new ID and must not replay that work.
        const transient = !admissionUncertain && isTransientInfrastructureError(error)
        const result = await mutateGoal(store, sessionID, (latest) => {
          if (!stillCurrent() || latest.id !== goalID || latest.revision !== revision || latest.status !== "active") return null
          if (transient) {
            return enterNativeInfrastructureRecovery(latest, {
              kind: "continuation_dispatch",
              reason: String(error),
              error,
            })
          }
          return pauseGoal(latest, admissionUncertain
            ? `Continuation admission or resume unconfirmed; inspect the native session before /goalx resume: ${String(error)}`
            : `Continuation dispatch failed: ${String(error)}`)
        })
        if (!result?.wrote || !stillCurrent()) return
        if (transient) armHostLimitRetry(result.goal)
      } catch {
        // Failure recovery is advisory to the original transport error. Never
        // mutate a different Goal/revision because recovery itself raced.
      }
    }

    const scheduleAutonomousContinuation = async (
      sessionID: string,
      expectedGoal: GoalState,
      prompt: string,
      source: OpenCode2GoalContinuationSource,
    ) => {
      if (lifecycleAbort.signal.aborted || !autonomousEnabled || autonomousDispatching.has(sessionID) || typeof ctx.session.prompt !== "function") return
      if (source === "recovery" && (runtime.activeExecutionGenerationBySession.has(sessionID) || handoffDispatching.has(sessionID) || directPreparationByRuntime.get(runtime)?.has(sessionID))) return

      // Claim before the first await: concurrent triggers must not both
      // pass the guard while resolving the same persisted Goal.
      const dispatchOwner = Symbol("goal-continuation")
      autonomousDispatching.set(sessionID, dispatchOwner)
      const releaseDispatch = () => {
        if (autonomousDispatching.get(sessionID) === dispatchOwner) autonomousDispatching.delete(sessionID)
      }
      const generation = currentExecutionGeneration(runtime, sessionID)
      const steeringEpoch = workTools.currentSteeringEpoch(sessionID)
      const superseded = () => lifecycleAbort.signal.aborted
        || autonomousDispatching.get(sessionID) !== dispatchOwner
        || (source === "recovery" && (runtime.activeExecutionGenerationBySession.has(sessionID) || handoffDispatching.has(sessionID) || directPreparationByRuntime.get(runtime)?.has(sessionID)))
        || currentExecutionGeneration(runtime, sessionID) !== generation
        || workTools.currentSteeringEpoch(sessionID) !== steeringEpoch
      let messageID = ""
      let admissionInvoked = false
      let resumeOwnsSlot = false
      try {
        const { directory, store, goal } = await coordinatorGoal(sessionID)
        if (
          superseded()
          || !goal
          || goal.id !== expectedGoal.id
          || goal.revision !== expectedGoal.revision
          || goal.status !== "active"
          || isReadOnlyAgent(goal.execution?.agent)
          || budgetLimitHits(goal.usage, goal.budget).length > 0
          || Boolean(goal.infrastructureRecovery?.nextRetryAt && goal.infrastructureRecovery.nextRetryAt > Date.now())
        ) return

        const companion = await companionReservation(ctx, directory, sessionID)
        if (superseded()) return
        if (companion) {
          await mutateGoal(store, sessionID, latest => {
            if (superseded() || latest.id !== goal.id || latest.revision !== goal.revision || latest.status !== "active") return null
            return pauseGoal(latest, companion + " Use a separate session or resolve the other owner, then /goalx resume.")
          })
          if (!superseded()) forgetBackgroundContinuation(sessionID)
          return
        }
        // The peer RPC is asynchronous; never dispatch a superseded revision.
        const refreshed = await store.load(sessionID)
        if (superseded() || !refreshed || refreshed.id !== goal.id || refreshed.revision !== goal.revision || refreshed.status !== "active"
          || isReadOnlyAgent(refreshed.execution?.agent)
          || budgetLimitHits(refreshed.usage, refreshed.budget).length > 0
          || Boolean(refreshed.infrastructureRecovery?.nextRetryAt && refreshed.infrastructureRecovery.nextRetryAt > Date.now())) return

        if (backgroundPending.has(sessionID)) {
          // This is already an authorized continuation, not a new grant of
          // lifecycle authority. Revalidate it at a later successful boundary.
          deferredBackground.set(sessionID, {
            goalID: goal.id, revision: goal.revision,
            generation: currentExecutionGeneration(runtime, sessionID), prompt, source,
          })
          watchBackgroundContinuation(sessionID)
          return
        }
        forgetBackgroundContinuation(sessionID)

        const promptInput = {
          sessionID,
          text: prompt,
          delivery: "steer" as const,
          metadata: {
            opencode_goal_v2_autonomous: true,
            opencode_goal_v2_source: source,
            opencode_goal_id: goal.id,
            opencode_goal_revision: goal.revision,
          },
        }
        if (superseded()) return
        // Admission is not model completion. Bound only the response wait;
        // a timeout remains uncertain and must never trigger a new prompt ID.
        const admitted = await withinGoalHostWait("continuation admission", () => {
          if (superseded()) throw new Error("Goal continuation superseded before admission")
          admissionInvoked = true
          return ctx.session.prompt!({ ...promptInput, resume: false })
        }, 30000)
        assertGoalPromptAccepted(admitted)
        messageID = goalPromptMessageID(admitted) ?? ""
        if (!messageID) throw new Error("OpenCode 2 did not return a host user-message ID for Goal continuation admission")
        if (superseded()) return

        // Do not give an admitted message execution ownership until its
        // revision, budget, location and foreground boundary are rechecked.
        resumeOwnsSlot = true
        queueMicrotask(() => {
          // Enter through a promise so synchronous host errors follow
          // the same recovery/finally path as rejected native requests.
          void Promise.resolve().then(async () => {
            if (superseded()) return
            const companion = await companionReservation(ctx, directory, sessionID)
            if (superseded()) return
            const currentDirectory = await resolveSessionDirectory(ctx, sessionID)
            if (path.relative(directory, currentDirectory) !== "" || superseded()) return
            const latest = await store.load(sessionID)
            if (superseded() || !latest || latest.id !== goal.id || latest.revision !== goal.revision || latest.status !== "active") return
            if (isReadOnlyAgent(latest.execution?.agent) || budgetLimitHits(latest.usage, latest.budget).length > 0
              || Boolean(latest.infrastructureRecovery?.nextRetryAt && latest.infrastructureRecovery.nextRetryAt > Date.now())) return
            if (companion || backgroundPending.has(sessionID)) {
              await mutateGoal(store, sessionID, live => {
                if (superseded() || live.id !== goal.id || live.revision !== goal.revision || live.status !== "active") return null
                return pauseGoal(live, (companion ?? "Background work appeared after continuation admission.") + " The admitted message was not resumed; review the session before /goalx resume.")
              })
              return
            }
            rememberOpenCode2GoalPrompt(autonomousRuntime, sessionID, messageID, latest, source)
            return ctx.session.prompt!({ ...promptInput, id: messageID, resume: true })
          }).then((resumed) => {
            assertGoalPromptAccepted(resumed)
            const resumedMessageID = goalPromptMessageID(resumed)
            if (resumedMessageID && resumedMessageID !== messageID) {
              throw new Error("OpenCode 2 resumed Goal continuation with a different host user-message ID")
            }
          }).catch(async (error) => {
            forgetOpenCode2GoalPrompt(autonomousRuntime, sessionID, messageID)
            if (!superseded()) await pauseAutonomousDispatchFailure(sessionID, goal.id, goal.revision, error, true, () => !superseded())
          }).finally(releaseDispatch)
        })
      } catch (error) {
        if (messageID) forgetOpenCode2GoalPrompt(autonomousRuntime, sessionID, messageID)
        if (!superseded()) await pauseAutonomousDispatchFailure(sessionID, expectedGoal.id, expectedGoal.revision, error, admissionInvoked, () => !superseded())
      } finally {
        // A deferred native resume owns the slot until its own finally.
        if (!resumeOwnsSlot) releaseDispatch()
      }
    }

    const findPreparedUnitHandoff = async (
      directory: string,
      source: GoalState,
      nextUnit: string,
    ): Promise<GoalState | undefined> => {
      const goals = await new GoalStore(directory).list()
      return goals.find((candidate) =>
        candidate.id === source.id
        && candidate.revision === source.revision
        && candidate.sessionID !== source.sessionID
        && candidate.unitRotation?.handoff?.fromSessionID === source.sessionID
        && candidate.unitRotation?.handoff?.toUnit === nextUnit
        && candidate.status !== "completed"
        && candidate.status !== "handed_off"
      )
    }

    const discardPreparedUnitHandoff = async (
      directory: string,
      target: GoalState,
    ): Promise<void> => {
      if (lifecycleAbort.signal.aborted) return
      try {
        const store = new GoalStore(directory, { onTransition: createGoalTransitionNotifier(directory) })
        const current = await store.load(target.sessionID)
        if (lifecycleAbort.signal.aborted) return
        if (current?.id === target.id && current.revision === target.revision
          && current.status === "handoff_pending"
          && unitHandoffMessageID(current) === unitHandoffMessageID(target)
          && current.storageGeneration === target.storageGeneration) {
          await store.clear(target.sessionID, {
            expectedGoal: { id: current.id, revision: current.revision, status: "handoff_pending", storageGeneration: current.storageGeneration ?? 0 },
          })
        }
      } catch {
        // A concurrent update or unreadable shard is not permission to erase it.
      }
      // Do not delete the native session. User messages, tools and another
      // plugin may have attached work after it was created, even if our own
      // prepared Goal was rolled back. Preserve the chat for explicit review.
    }

    const admitUnitHandoffPrompt = async (
      directory: string,
      target: GoalState,
    ): Promise<GoalState> => {
      if (lifecycleAbort.signal.aborted) throw new Error("Native Goal handoff is disposed")
      await requireCompanionIdle(ctx, directory, target.sessionID)
      const actualDirectory = await resolveSessionDirectory(ctx, target.sessionID)
      if (lifecycleAbort.signal.aborted || path.relative(directory, actualDirectory) !== "") {
        throw new Error("Native Goal handoff target location changed before admission")
      }
      const store = new GoalStore(directory, { onTransition: createGoalTransitionNotifier(directory) })
      const freshTarget = await store.load(target.sessionID)
      if (lifecycleAbort.signal.aborted || !freshTarget || freshTarget.id !== target.id
        || freshTarget.revision !== target.revision || freshTarget.status !== "handoff_pending"
        || freshTarget.storageGeneration !== target.storageGeneration
        || unitHandoffMessageID(freshTarget) !== unitHandoffMessageID(target)) {
        throw new Error("Native Goal handoff target changed before admission")
      }
      target = freshTarget
      const handoff = target.unitRotation?.handoff
      const messageID = unitHandoffMessageID(target)
      if (!handoff || !messageID || typeof ctx.session.prompt !== "function") {
        throw new Error("OpenCode 2 unit handoff requires a durable prompt ID and session.prompt().")
      }
      if (handoff.phase !== "prepared") return target

      const activePreview = activateUnitHandoffTarget(target)
      const admitted = await withinGoalHostWait("handoff admission", () => {
        if (lifecycleAbort.signal.aborted) throw new Error("Native Goal handoff is disposed")
        return ctx.session.prompt!({
        sessionID: target.sessionID,
        id: messageID,
        text: continuationPrompt(activePreview),
        delivery: "steer",
        resume: false,
        metadata: {
          opencode_goal_v2_autonomous: true,
          opencode_goal_v2_source: "handoff",
          opencode_goal_id: target.id,
          opencode_goal_revision: target.revision,
          opencode_goal_unit_handoff: true,
        },
        })
      }, 30000)
      // An already-started admission may settle after unload. Preserve the
      // prepared record and inbox ID for a fresh instance; do not roll it back.
      if (lifecycleAbort.signal.aborted) throw new Error("Native Goal handoff is disposed")
      assertGoalPromptAccepted(admitted)
      const admittedID = goalPromptMessageID(admitted)
      if (admittedID !== messageID) {
        throw new Error("OpenCode 2 unit handoff admission did not confirm the exact host message ID")
      }

      const admittedTarget = markUnitHandoffAdmitted(target)
      await store.save(admittedTarget, {
        expectedGoal: { id: target.id, revision: target.revision, status: "handoff_pending", storageGeneration: target.storageGeneration ?? 0 },
      })
      return admittedTarget
    }

    const dispatchUnitHandoffTarget = async (
      directory: string,
      target: GoalState,
    ): Promise<boolean> => {
      if (lifecycleAbort.signal.aborted || handoffDispatching.has(target.sessionID)) return true
      const handoff = target.unitRotation?.handoff
      const messageID = unitHandoffMessageID(target)
      if (!handoff || !messageID || typeof ctx.session.prompt !== "function") return false
      if (handoff.phase === "dispatched") return true
      if (target.status !== "active" || handoff.phase !== "dispatch_pending") return false

      const dispatchOwner = Symbol("goal-handoff")
      handoffDispatching.set(target.sessionID, dispatchOwner)
      const generation = currentExecutionGeneration(runtime, target.sessionID)
      const steeringEpoch = workTools.currentSteeringEpoch(target.sessionID)
      const superseded = () => lifecycleAbort.signal.aborted
        || handoffDispatching.get(target.sessionID) !== dispatchOwner
        || runtime.activeExecutionGenerationBySession.has(target.sessionID)
        || backgroundPending.has(target.sessionID)
        || currentExecutionGeneration(runtime, target.sessionID) !== generation
        || workTools.currentSteeringEpoch(target.sessionID) !== steeringEpoch
      try {
        if (superseded()) return false
        await requireCompanionIdle(ctx, directory, target.sessionID)
        const actualDirectory = await resolveSessionDirectory(ctx, target.sessionID)
        if (superseded() || path.relative(directory, actualDirectory) !== "") return false
        const store = new GoalStore(directory, { onTransition: createGoalTransitionNotifier(directory) })
        const predecessor = await store.load(handoff.fromSessionID)
        const latest = await store.load(target.sessionID)
        if (superseded() || !predecessor || predecessor.id !== target.id || predecessor.revision !== target.revision
          || predecessor.status !== "handed_off" || predecessor.unitRotation?.nextSessionID !== target.sessionID
          || unitHandoffMessageID(predecessor) !== messageID
          || !latest || latest.id !== target.id || latest.revision !== target.revision || latest.status !== "active"
          || latest.unitRotation?.handoff?.phase !== "dispatch_pending" || unitHandoffMessageID(latest) !== messageID
          || budgetLimitHits(latest.usage, latest.budget).length > 0 || isReadOnlyAgent(latest.execution?.agent)) return false
        target = latest
        rememberOpenCode2GoalPrompt(
          autonomousRuntime,
          target.sessionID,
          messageID,
          target,
          "handoff",
        )
        const resumed = await ctx.session.prompt({
          sessionID: target.sessionID,
          id: messageID,
          text: continuationPrompt(target),
          delivery: "steer",
          resume: true,
          metadata: {
            opencode_goal_v2_autonomous: true,
            opencode_goal_v2_source: "handoff",
            opencode_goal_id: target.id,
            opencode_goal_revision: target.revision,
            opencode_goal_unit_handoff: true,
          },
        })
        if (lifecycleAbort.signal.aborted || handoffDispatching.get(target.sessionID) !== dispatchOwner) return true
        assertGoalPromptAccepted(resumed)
        const resumedID = goalPromptMessageID(resumed)
        if (resumedID && resumedID !== messageID) {
          throw new Error("OpenCode 2 unit handoff resume returned a different host message ID")
        }
        // Host resume may race telemetry writes. Persist only the handoff
        // phase on the latest matching revision instead of overwriting usage.
        const result = await mutateGoal(store, target.sessionID, current => {
          if (lifecycleAbort.signal.aborted || handoffDispatching.get(target.sessionID) !== dispatchOwner || current.id !== target.id || current.revision !== target.revision
            || unitHandoffMessageID(current) !== messageID || current.unitRotation?.handoff?.phase !== "dispatch_pending") return null
          return markUnitHandoffDispatched(current)
        })
        return Boolean(result?.wrote || result?.goal.unitRotation?.handoff?.phase === "dispatched")
      } catch {
        if (handoffDispatching.get(target.sessionID) === dispatchOwner) forgetOpenCode2GoalPrompt(autonomousRuntime, target.sessionID, messageID)
        return false
      } finally {
        if (handoffDispatching.get(target.sessionID) === dispatchOwner) handoffDispatching.delete(target.sessionID)
      }
    }

    const scheduleUnitHandoffRecovery = (directory: string, sessionID: string): void => {
      if (lifecycleAbort.signal.aborted || handoffRetryTimers.has(sessionID)) return
      const timer = setTimeout(() => {
        if (handoffRetryTimers.get(sessionID) !== timer) return
        handoffRetryTimers.delete(sessionID)
        void recoverUnitHandoffs(directory)
      }, Math.max(30_000, OPENCODE2_INFRA_RETRY_POLL_MS))
      ;(timer as any).unref?.()
      handoffRetryTimers.set(sessionID, timer)
    }

    const completeUnitHandoff = async (
      directory: string,
      sourceSnapshot: GoalState,
      targetSnapshot: GoalState,
    ): Promise<boolean> => {
      // Returning handled after unload prevents the old owner falling back to
      // another continuation. A new instance recovers these durable phases.
      if (lifecycleAbort.signal.aborted) return true
      const store = new GoalStore(directory, { onTransition: createGoalTransitionNotifier(directory) })
      let source = await store.load(sourceSnapshot.sessionID)
      let target = await store.load(targetSnapshot.sessionID)
      if (lifecycleAbort.signal.aborted) return true
      if (!source || !target || source.id !== target.id) return false
      const handoff = target.unitRotation?.handoff
      if (!handoff || handoff.fromSessionID !== source.sessionID) return false

      if (source.status !== "handed_off") {
        if (
          source.status !== "active"
          || source.revision !== target.revision
          || !unitRotationNeeded(source, handoff.toUnit)
        ) {
          await discardPreparedUnitHandoff(directory, target)
          return false
        }
      } else if (source.revision !== target.revision) {
        return false
      }

      if (target.status === "handoff_pending" && handoff.phase === "prepared") {
        try {
          target = await admitUnitHandoffPrompt(directory, target)
        } catch {
          if (lifecycleAbort.signal.aborted) return true
          // A failed response does not prove that resume:false was rejected.
          // Keep the durable target/ID and do not start a second source turn.
          scheduleUnitHandoffRecovery(directory, target.sessionID)
          return true
        }
      }

      if (lifecycleAbort.signal.aborted) return true
      source = await store.load(source.sessionID)
      target = await store.load(target.sessionID)
      if (lifecycleAbort.signal.aborted) return true
      if (!source || !target) return false

      const admittedHandoff = target.unitRotation?.handoff
      if (source.status !== "handed_off") {
        if (
          source.status !== "active"
          || source.revision !== target.revision
          || !admittedHandoff
          || !unitRotationNeeded(source, admittedHandoff.toUnit)
        ) {
          await discardPreparedUnitHandoff(directory, target)
          return false
        }
      } else if (source.revision !== target.revision) {
        return false
      }

      if (source.status === "active" && target.status === "handoff_pending" && admittedHandoff?.phase === "admitted") {
        const terminal = markUnitHandoffSourceTerminal(source, target)
        try {
          await store.save(terminal)
          if (lifecycleAbort.signal.aborted) return true
          source = terminal
        } catch {
          await discardPreparedUnitHandoff(directory, target)
          return false
        }
      }

      if (source.status !== "handed_off" || source.unitRotation?.nextSessionID !== target.sessionID) {
        return false
      }

      try {
        target = await store.load(target.sessionID)
        if (lifecycleAbort.signal.aborted) return true
        if (!target) {
          scheduleUnitHandoffRecovery(directory, targetSnapshot.sessionID)
          return true
        }
        if (target.status === "handoff_pending") {
          const active = activateUnitHandoffTarget(target)
          await store.save(active)
          if (lifecycleAbort.signal.aborted) return true
          target = active
        }
      } catch {
        // Source ownership is already terminal and must never be reactivated.
        // Retry target activation from durable state instead of falling back to
        // a continuation in the predecessor session.
        scheduleUnitHandoffRecovery(directory, targetSnapshot.sessionID)
        return true
      }

      // Once source is terminal, failure cannot return ownership to it.
      // Retry uses the same persisted inbox ID, so a crash or transport retry
      // cannot admit a second continuation.
      const dispatched = await dispatchUnitHandoffTarget(directory, target)
      if (!dispatched) scheduleUnitHandoffRecovery(directory, target.sessionID)
      return true
    }

    const attemptUnitRotation = async (
      directory: string,
      source: GoalState,
      nextUnit: string,
    ): Promise<boolean> => {
      if (lifecycleAbort.signal.aborted) return true
      if (!source.unitRotation || !unitRotationNeeded(source, nextUnit)) return false
      const createSession = ctx.session.create
      if (typeof createSession !== "function" || typeof ctx.session.prompt !== "function") return false

      try {
        return await withUnitHandoffLease(directory, source.id, async () => {
          if (lifecycleAbort.signal.aborted) return true
          const freshSource = await new GoalStore(directory).load(source.sessionID)
          if (lifecycleAbort.signal.aborted) return true
          if (!freshSource || freshSource.id !== source.id || !unitRotationNeeded(freshSource, nextUnit)) return false

          let target = await findPreparedUnitHandoff(directory, freshSource, nextUnit)
          if (lifecycleAbort.signal.aborted) return true
          if (!target) {
            let created: unknown
            try {
              const model = freshSource.execution?.model
              created = await createSession({
                title: `Goal unit ${freshSource.unitRotation!.chainIndex + 1}: ${freshSource.objective.slice(0, 80)}`,
                location: { directory, ...(ctx.location?.workspaceID ? { workspaceID: ctx.location.workspaceID } : {}) },
                ...(freshSource.execution?.agent ? { agent: freshSource.execution.agent } : {}),
                ...(model ? { model: { providerID: model.providerID, id: model.modelID } } : {}),
                metadata: {
                  opencode_goal_id: freshSource.id,
                  opencode_goal_revision: freshSource.revision,
                  opencode_goal_unit_handoff: true,
                  opencode_goal_source_session: freshSource.sessionID,
                },
              })
            } catch {
              return false
            }
            if (lifecycleAbort.signal.aborted) return true
            const targetSessionID = firstString(record(created)?.id, nestedRecord(created, "data")?.id)
            if (!targetSessionID || targetSessionID === freshSource.sessionID) return false

            target = createUnitHandoffTarget(freshSource, targetSessionID, nextUnit)
            try {
              await new GoalStore(directory, { onTransition: createGoalTransitionNotifier(directory) }).save(target)
            } catch {
              if (lifecycleAbort.signal.aborted) return true
              // Persistence failure cannot authorize deleting a native chat.
              // A user or another plugin may already have attached messages.
              return false
            }
          }

          return await completeUnitHandoff(directory, freshSource, target)
        })
      } catch {
        if (lifecycleAbort.signal.aborted) return true
        // Before the terminal source write, handoff failure means "no rotation":
        // let the caller continue in the existing active session. After the
        // terminal write, predecessor ownership must never be resurrected.
        const latest = await new GoalStore(directory).load(source.sessionID).catch(() => null)
        if (lifecycleAbort.signal.aborted) return true
        if (latest?.status === "active" && latest.id === source.id && latest.revision === source.revision) {
          return false
        }
        const recoveryKey = latest?.unitRotation?.nextSessionID ?? source.sessionID
        scheduleUnitHandoffRecovery(directory, recoveryKey)
        return true
      }
    }

    const recoverUnitHandoffs = async (directory: string): Promise<void> => {
      if (lifecycleAbort.signal.aborted) return
      const store = new GoalStore(directory, { onTransition: createGoalTransitionNotifier(directory) })
      let goals: GoalState[]
      try {
        goals = await store.list()
      } catch {
        return
      }
      for (const target of goals) {
        if (lifecycleAbort.signal.aborted) return
        const handoff = target.unitRotation?.handoff
        if (!handoff || handoff.phase === "dispatched") continue
        if (target.status !== "handoff_pending" && target.status !== "active") continue
        const source = goals.find((goal) => goal.sessionID === handoff.fromSessionID && goal.id === target.id)
          ?? await store.load(handoff.fromSessionID).catch(() => null)
        if (lifecycleAbort.signal.aborted) return
        if (!source) continue
        await withUnitHandoffLease(directory, target.id, async () => {
          if (lifecycleAbort.signal.aborted) return
          const freshSource = await store.load(source.sessionID)
          const freshTarget = await store.load(target.sessionID)
          if (lifecycleAbort.signal.aborted) return
          if (!freshSource || !freshTarget) return
          await completeUnitHandoff(directory, freshSource, freshTarget)
        }).catch(() => undefined)
      }
    }

    const cancelHostLimitRetry = (sessionID: string) => {
      const timer = hostLimitRetryTimers.get(sessionID)
      if (timer) clearTimeout(timer)
      hostLimitRetryTimers.delete(sessionID)
    }

    type HostRetryOwner = {
      sessionID: string
      goalID: string
      revision: number
      kind: NonNullable<GoalState["infrastructureRecovery"]>["kind"]
      attempt: number
      startedAt: number
      retryAt: number
    }

    function matchingHostRetry(goal: GoalState | null | undefined, owner: HostRetryOwner): goal is GoalState {
      const recovery = goal?.infrastructureRecovery
      return Boolean(goal && goal.status === "active" && goal.sessionID === owner.sessionID &&
        goal.id === owner.goalID && goal.revision === owner.revision &&
        recovery?.kind === owner.kind && recovery.attempt === owner.attempt &&
        recovery.startedAt === owner.startedAt && recovery.nextRetryAt === owner.retryAt)
    }

    function hostRetryBusy(sessionID: string): boolean {
      return runtime.activeExecutionGenerationBySession.has(sessionID) ||
        directPreparationByRuntime.get(runtime)?.has(sessionID) === true ||
        backgroundPending.has(sessionID) || autonomousDispatching.has(sessionID) || handoffDispatching.has(sessionID)
    }

    function installHostRetry(owner: HostRetryOwner, delay: number, readFailures = 0): void {
      if (lifecycleAbort.signal.aborted || !autonomousEnabled) return
      cancelHostLimitRetry(owner.sessionID)
      const timer = setTimeout(() => {
        if (hostLimitRetryTimers.get(owner.sessionID) !== timer) return
        void wakeHostLimitRetry(owner, timer, readFailures)
      }, Math.min(2_147_483_647, Math.max(0, delay)))
      ;(timer as any).unref?.()
      hostLimitRetryTimers.set(owner.sessionID, timer)
    }

    async function wakeHostLimitRetry(owner: HostRetryOwner, timer: ReturnType<typeof setTimeout>, readFailures: number): Promise<void> {
      const sessionID = owner.sessionID
      // Retain the expired timer as the ownership token until the async
      // wake completes. Deletion, pause/recovery replacement or shutdown may
      // revoke it while a location lookup or storage operation is pending.
      const stillCurrent = () => !lifecycleAbort.signal.aborted && autonomousEnabled && hostLimitRetryTimers.get(sessionID) === timer
      if (!stillCurrent()) return
      try {
        const { store, goal } = await coordinatorGoal(sessionID)
        if (!stillCurrent() || !matchingHostRetry(goal, owner)) return
        const now = Date.now()
        if (owner.retryAt > now) {
          installHostRetry(owner, owner.retryAt - now)
          return
        }
        if (hostRetryBusy(sessionID)) {
          installHostRetry(owner, OPENCODE2_INFRA_RETRY_POLL_MS)
          return
        }
        const generation = currentExecutionGeneration(runtime, sessionID)
        const eligible = () => stillCurrent() && !hostRetryBusy(sessionID) &&
          currentExecutionGeneration(runtime, sessionID) === generation
        const result = await mutateGoal(store, sessionID, latest => {
          if (!eligible() || !matchingHostRetry(latest, owner)) return null
          if (isReadOnlyAgent(latest.execution?.agent) || budgetLimitHits(latest.usage, latest.budget).length > 0) return null
          return markInfrastructureRecoveryDispatched(latest, now)
        })
        if (!stillCurrent()) return
        if (!result?.wrote) {
          if (matchingHostRetry(result?.goal, owner) &&
            !isReadOnlyAgent(result.goal.execution?.agent) && budgetLimitHits(result.goal.usage, result.goal.budget).length === 0) {
            installHostRetry(owner, OPENCODE2_INFRA_RETRY_POLL_MS)
          }
          return
        }
        // The durable marker has been consumed. A later ambiguous failure
        // cannot authorize a fresh ID; leave it for status/review if the
        // generation or owner changed after publication.
        if (!eligible()) return
        await scheduleAutonomousContinuation(sessionID, result.goal, continuationPrompt(result.goal), "recovery")
      } catch {
        // A temporary read/lock failure used to drop the sole wake timer.
        // Retry observation only, at most six times, and only for the exact
        // recorded window. A consumed retry (nextRetryAt=0) cannot replay.
        if (stillCurrent() && readFailures < 6) installHostRetry(owner, OPENCODE2_INFRA_RETRY_POLL_MS, readFailures + 1)
      } finally {
        if (hostLimitRetryTimers.get(sessionID) === timer) hostLimitRetryTimers.delete(sessionID)
      }
    }

    const armHostLimitRetry = (goal: GoalState) => {
      cancelHostLimitRetry(goal.sessionID)
      if (lifecycleAbort.signal.aborted || !autonomousEnabled || goal.status !== "active") return
      const recovery = goal.infrastructureRecovery
      if (!recovery || !Number.isSafeInteger(recovery.attempt) || recovery.attempt < 1 ||
          recovery.attempt > MAX_NATIVE_INFRASTRUCTURE_RETRIES ||
          !Number.isFinite(recovery.nextRetryAt) || recovery.nextRetryAt <= 0) return
      installHostRetry({
        sessionID: goal.sessionID, goalID: goal.id, revision: goal.revision,
        kind: recovery.kind, attempt: recovery.attempt, startedAt: recovery.startedAt, retryAt: recovery.nextRetryAt,
      }, recovery.nextRetryAt - Date.now())
    }

    const nativeToolHooks = typeof ctx.tool.hook === "function"
    if (nativeToolHooks) {
      await ctx.tool.hook!("execute.before", async (event: any) => {
        const sessionID = firstString(event?.sessionID)
        const callID = firstString(event?.callID, event?.id)
        const tool = firstString(event?.tool, event?.name)
        if (!sessionID || !callID || !tool) return

        // OpenCode 2 exposes a native tool-execution boundary. Feed it into the
        // same telemetry/progress core instead of depending on loosely-shaped
        // server events when this stronger hook is available.
        observeOpenCode2TelemetryEvent(telemetryRuntime, sessionID, {
          type: "session.tool.called",
          data: {
            id: callID,
            name: tool,
            input: event?.input,
          },
        })
        await rememberShellProgressStart(sessionID, callID)
      })

      await ctx.tool.hook!("execute.after", async (event: any) => {
        const sessionID = firstString(event?.sessionID)
        const callID = firstString(event?.callID, event?.id)
        const tool = firstString(event?.tool, event?.name)
        if (!sessionID || !callID) return

        const completed = event?.status === "completed" || event?.status === "success" || event?.status === undefined
        observeOpenCode2TelemetryEvent(telemetryRuntime, sessionID, {
          type: completed ? "session.tool.success" : "session.tool.failed",
          data: {
            id: callID,
            ...(tool ? { name: tool } : {}),
            ...(event?.input !== undefined ? { input: event.input } : {}),
            ...(event?.result?.metadata !== undefined ? { metadata: event.result.metadata } : {}),
            executed: completed,
          },
        })

        if (completed) await applySuccessfulToolProgress(sessionID, callID)
        else forgetOpenCode2ToolProgressCall(toolProgressRuntime, sessionID, callID)
      })
    }

    if (typeof ctx.event?.subscribe === "function") {
      lifecycleTask = (async () => {
        try {
          const events = ctx.event!.subscribe({ signal: lifecycleAbort.signal })
          for await (const event of events) {
            if (lifecycleAbort.signal.aborted) break
            if (!goalEventInLocation(ctx, event) || seenLifecycleEvent(event)) continue
            const type = firstString(record(event)?.type)
            if (type === "location.shutdown") {
              const location = nestedRecord(event, "location")
              const reported = firstString(location?.directory, nestedRecord(event, "data")?.directory)
              const own = firstString(ctx.location?.directory)
              // Another worktree's shutdown is not our lifecycle's terminal.
              // Missing location is ambiguous, so revoke conservatively.
              if (!reported || !own || path.relative(path.resolve(own), path.resolve(reported)) === "") {
                revokeEventAuthority()
                lifecycleAbort.abort()
                break
              }
              continue
            }
            semanticVerifier.observeEvent(event)
            const boundary = inspectOpenCode2AuthorityBoundary(runtime, compactionRuntime, event)
            const sessionID = boundary.sessionID
            const data = nestedRecord(event, "data")
            let completedTelemetry: ReturnType<typeof finishOpenCode2TelemetryExecution>
            if (sessionID) observeOpenCode2CompactionReason(hostLimitRuntime, sessionID, event)
            // A subagent's steps use the child's session ID. Refresh only the
            // deferred parent that the authoritative idle snapshot identified.
            if (sessionID && (type === "session.step.started" || type === "session.step.ended"
              || type === "session.execution.started" || type === "session.execution.succeeded")) {
              if (deferredBackground.has(sessionID)) watchBackgroundContinuation(sessionID)
              for (const [parentID, children] of backgroundChildren) {
                if (children.has(sessionID) && deferredBackground.has(parentID)) watchBackgroundContinuation(parentID)
              }
            }

            if (sessionID && boundary.kind === "execution-started" && boundary.generation !== undefined) {
              beginOpenCode2TelemetryExecution(
                telemetryRuntime,
                sessionID,
                boundary.generation,
                event,
              )
            } else if (sessionID) {
              observeOpenCode2TelemetryEvent(telemetryRuntime, sessionID, event)
            }

            if (!nativeToolHooks && sessionID && type === "session.tool.called") {
              const callID = firstString(data?.id, data?.callID)
              if (callID) await rememberShellProgressStart(sessionID, callID)
            }
            if (!nativeToolHooks && sessionID && type === "session.tool.success") {
              const callID = firstString(data?.id, data?.callID)
              if (callID) await applySuccessfulToolProgress(sessionID, callID)
            }
            if (!nativeToolHooks && sessionID && type === "session.tool.failed") {
              const callID = firstString(data?.id, data?.callID)
              if (callID) forgetOpenCode2ToolProgressCall(toolProgressRuntime, sessionID, callID)
            }

            if (
              sessionID
              && boundary.generation !== undefined
              && (boundary.kind === "execution-terminal" || boundary.kind === "compaction-execution")
            ) {
              completedTelemetry = finishOpenCode2TelemetryExecution(
                telemetryRuntime,
                sessionID,
                boundary.generation,
                event,
              )
              forgetOpenCode2ToolProgressSession(toolProgressRuntime, sessionID)
            }

            if (boundary.kind === "session-deleted" && sessionID) {
              clearOpenCode2GoalOwnership(autonomousRuntime, sessionID)
              clearOpenCode2TelemetrySession(telemetryRuntime, sessionID)
              forgetOpenCode2ToolProgressSession(toolProgressRuntime, sessionID)
              clearOpenCode2HostLimitSession(hostLimitRuntime, sessionID)
              cancelHostLimitRetry(sessionID)
              workTools.clearSession(sessionID)
              pendingModelResume.delete(sessionID)
              pendingPlainResume.delete(sessionID)
              backgroundPending.delete(sessionID)
              backgroundChildren.delete(sessionID)
              forgetBackgroundContinuation(sessionID)
              const handoffTimer = handoffRetryTimers.get(sessionID)
              if (handoffTimer !== undefined) clearTimeout(handoffTimer)
              handoffRetryTimers.delete(sessionID)
              autonomousDispatching.delete(sessionID)
              handoffDispatching.delete(sessionID)
              // Remove a deleted child from all parent's observed background
              // sets; do not treat deletion alone as proof the parent is idle.
              for (const children of backgroundChildren.values()) children.delete(sessionID)
              continue
            }
            if (!autonomousEnabled || !sessionID) continue

            if (boundary.compaction.compactionFailed) {
              const compactionReason = consumeOpenCode2CompactionReason(hostLimitRuntime, sessionID)
              if (compactionReason === "auto") {
                try {
                  const { store, goal } = await coordinatorGoal(sessionID)
                  if (goal?.status === "active") {
                    let failureKind: string | undefined
                    const result = await mutateGoal(store, sessionID, (latest) => {
                      if (latest.status !== "active" || latest.id !== goal.id || latest.revision !== goal.revision) return null
                      const failure = classifyOpenCode2ExecutionFailure(latest, data?.error)
                      failureKind = failure.kind
                      return failure.kind === "ignore"
                        ? pauseGoal(
                            latest,
                            "OpenCode automatic compaction failed before the active Goal could recover. Goal state is preserved. Run /compact, then /goalx resume.",
                          )
                        : failure.goal
                    })
                    if (result?.wrote) {
                      if (failureKind === "transient") armHostLimitRetry(result.goal)
                      else cancelHostLimitRetry(sessionID)
                      clearOpenCode2GoalOwnership(autonomousRuntime, sessionID)
                    }
                  }
                } catch {
                  // A failed compaction never authorizes fallback dispatch.
                }
              }
              continue
            }
            if (boundary.compaction.compactionCompleted) {
              const compactionReason = consumeOpenCode2CompactionReason(hostLimitRuntime, sessionID)
              try {
                const { store, goal } = await coordinatorGoal(sessionID)
                if (goal) {
                  if (compactionReason === "auto" && goal.status === "active") {
                    const attempt = observeOpenCode2NativeCompaction(hostLimitRuntime, goal)
                    if (attempt.repeatedWithoutOwnedSuccess) {
                      const result = await mutateGoal(store, sessionID, (latest) => {
                        if (latest.status !== "active" || latest.id !== goal.id || latest.revision !== goal.revision) return null
                        return pauseGoal(latest, repeatedOpenCode2CompactionReason())
                      })
                      if (result?.wrote) {
                        cancelHostLimitRetry(sessionID)
                        clearOpenCode2GoalOwnership(autonomousRuntime, sessionID)
                        continue
                      }
                    }
                  }

                  const prepared = prepareOpenCode2PostCompactionContinuation(goal)
                  if (prepared.shouldContinue && prepared.prompt) {
                    await scheduleAutonomousContinuation(sessionID, goal, prepared.prompt, "compaction")
                  }
                }
              } catch {
                // Missing/unreadable state cannot authorize autonomous work.
              }
              continue
            }

            if (boundary.kind !== "execution-terminal" || boundary.generation === undefined) continue
            const generation = boundary.generation
            const succeeded = type === "session.execution.succeeded"

            const modelResumedGoal = await settleModelResume(sessionID, generation, succeeded)
            if (modelResumedGoal) {
              pendingPlainResume.delete(sessionID)
              clearOpenCode2GoalOwnership(autonomousRuntime, sessionID)
              await scheduleAutonomousContinuation(
                sessionID,
                modelResumedGoal,
                continuationPrompt(modelResumedGoal),
                "resume",
              )
              continue
            }

            if (!succeeded) {
              const deferred = deferredBackground.get(sessionID)
              forgetBackgroundContinuation(sessionID)
              pendingPlainResume.delete(sessionID)
              const kickoff = consumeOpenCode2GoalKickoff(autonomousRuntime, sessionID, generation)
              const owner = consumeOpenCode2GoalExecution(autonomousRuntime, sessionID, generation)
              if (deferred && !kickoff && !owner && generation > deferred.generation) {
                try {
                  const { store } = await coordinatorGoal(sessionID)
                  await mutateGoal(store, sessionID, (latest) => {
                    if (lifecycleAbort.signal.aborted || latest.status !== "active"
                      || latest.id !== deferred.goalID || latest.revision !== deferred.revision) return null
                    return pauseGoal(latest, "The background-work wake failed or was interrupted. Inspect the session, then use /goalx resume.")
                  })
                } catch { /* fail closed; never replay uncertain work */ }
                continue
              }
              if (type !== "session.execution.failed") continue

              const expected = kickoff ?? owner
              if (!expected) continue

              try {
                const { store, goal } = await coordinatorGoal(sessionID)
                if (
                  !goal
                  || goal.status !== "active"
                  || goal.id !== expected.goalID
                  || goal.revision !== expected.revision
                ) continue

                let failureKind: string | undefined
                const result = await mutateGoal(store, sessionID, (latest) => {
                  if (
                    latest.status !== "active"
                    || latest.id !== expected.goalID
                    || latest.revision !== expected.revision
                  ) return null
                  const failure = classifyOpenCode2ExecutionFailure(latest, data?.error)
                  failureKind = failure.kind
                  return failure.kind === "ignore" ? null : failure.goal
                })
                if (!result?.wrote) continue
                if (failureKind === "transient") armHostLimitRetry(result.goal)
                else cancelHostLimitRetry(sessionID)
              } catch {
                // Failure events without fresh matching Goal ownership cannot
                // mutate persisted state or manufacture a retry.
              }
              continue
            }

            try {
              const { directory, store, goal } = await coordinatorGoal(sessionID)
              if (!goal) continue

              const kickoff = consumeOpenCode2GoalKickoff(autonomousRuntime, sessionID, generation)
              if (kickoff) {
                if (
                  goal.id === kickoff.goalID
                  && goal.revision === kickoff.revision
                  && goal.status === "active"
                ) {
                  await scheduleAutonomousContinuation(
                    sessionID,
                    goal,
                    continuationPrompt(goal),
                    "kickoff",
                  )
                }
                continue
              }

              if (runtime.settledGoalExecutionGenerationBySession.get(sessionID) === generation) continue

              const deferred = deferredBackground.get(sessionID)
              if (deferred && !backgroundPending.has(sessionID) && generation > deferred.generation
                && !autonomousRuntime.executionOwnerBySession.has(sessionID) && !pendingPlainResume.has(sessionID)) {
                forgetBackgroundContinuation(sessionID)
                if (goal.id === deferred.goalID && goal.revision === deferred.revision && goal.status === "active") {
                  runtime.settledGoalExecutionGenerationBySession.set(sessionID, generation)
                  await scheduleAutonomousContinuation(sessionID, goal, deferred.prompt, deferred.source)
                  continue
                }
              }

              const owner = consumeOpenCode2GoalExecution(autonomousRuntime, sessionID, generation)
                ?? await recoverPersistedGoalExecutionOwner(sessionID, generation, goal)
              if (!owner || owner.goalID !== goal.id || owner.revision !== goal.revision) {
                const plain = pendingPlainResume.get(sessionID)
                if (plain?.generation === generation) {
                  pendingPlainResume.delete(sessionID)
                  if (
                    goal.status === "active"
                    && plain.goalID === goal.id
                    && plain.revision === goal.revision
                  ) {
                    runtime.settledGoalExecutionGenerationBySession.set(sessionID, generation)
                    await scheduleAutonomousContinuation(
                      sessionID,
                      goal,
                      continuationPrompt(goal),
                      "resume",
                    )
                  }
                }
                continue
              }
              pendingPlainResume.delete(sessionID)
              runtime.settledGoalExecutionGenerationBySession.set(sessionID, generation)

              let observedGoal = goal
              const observed = await mutateGoal(store, sessionID, (latest) => {
                if (latest.id !== goal.id || latest.revision !== goal.revision) return null
                let next = latest
                if (completedTelemetry) {
                  next = applyOpenCode2GoalTelemetry(next, owner.messageID, completedTelemetry).goal
                }
                if (next.infrastructureRecovery) next = clearInfrastructureRecovery(next)
                return next === latest ? null : next
              })
              if (!observed) continue
              observedGoal = observed.goal
              cancelHostLimitRetry(sessionID)
              markOpenCode2OwnedExecutionSuccess(hostLimitRuntime, sessionID)

              let nextUnitIdentity: string | undefined
              if (observedGoal.status === "active" && observedGoal.unitRotation) {
                try {
                  const unit = await readGoalUnitIdentity(observedGoal.unitRotation.command, directory)
                  const unitResult = await mutateGoal(store, sessionID, (latest) => {
                    nextUnitIdentity = undefined
                    if (
                      latest.status !== "active"
                      || !latest.unitRotation
                      || latest.id !== observedGoal.id
                      || latest.revision !== observedGoal.revision
                    ) return null
                    if (latest.unitRotation.currentUnit === undefined) {
                      return observeInitialGoalUnit(latest, unit)
                    }
                    if (unitRotationNeeded(latest, unit)) {
                      nextUnitIdentity = unit
                      return markHostProgress(latest, {
                        fingerprint: `unit:${unitIdentityDigest(unit)}`,
                        source: "unit-boundary",
                        summary: `Host unit identity advanced to ${JSON.stringify(unit)}`,
                      })
                    }
                    return null
                  })
                  if (unitResult) observedGoal = unitResult.goal
                } catch {
                  // Unit observation is fail-closed. A broken unit command never
                  // invents a boundary or interrupts the existing session owner.
                }
              }

              if (observedGoal.status === "completed") {
                if (lifecycleAbort.signal.aborted || backgroundPending.has(sessionID)) continue
                if (await companionReservation(ctx, directory, sessionID)) continue
                if (lifecycleAbort.signal.aborted || backgroundPending.has(sessionID) || runtime.activeExecutionGenerationBySession.has(sessionID)) continue
                const promoted = await applyOpenCode2ControlPlaneMutation(
                  directory,
                  sessionID,
                  parseGoalCommand("next"),
                  { expectedGoal: { id: observedGoal.id, revision: observedGoal.revision, status: "completed" } },
                )
                if (promoted?.kickoff && promoted.goal?.status === "active") {
                  await scheduleAutonomousContinuation(
                    sessionID,
                    promoted.goal,
                    continuationPrompt(promoted.goal),
                    "sequence",
                  )
                }
                continue
              }

              let prepared: ReturnType<typeof prepareOpenCode2Continuation> | undefined
              const preparedResult = await mutateGoal(store, sessionID, (latest) => {
                prepared = undefined
                if (latest.id !== observedGoal.id || latest.revision !== observedGoal.revision) return null
                prepared = prepareOpenCode2Continuation(latest, event)
                return prepared.goal === latest ? null : prepared.goal
              })
              if (preparedResult) observedGoal = preparedResult.goal
              if (!prepared?.closed) continue
              const continuation = prepared
              if (continuation.shouldContinue && continuation.prompt) {
                if (
                  nextUnitIdentity
                  && !backgroundPending.has(sessionID)
                  && continuation.goal.status === "active"
                  && unitRotationNeeded(continuation.goal, nextUnitIdentity)
                ) {
                  const handedOff = await attemptUnitRotation(directory, continuation.goal, nextUnitIdentity)
                  if (handedOff) continue
                }
                await scheduleAutonomousContinuation(
                  sessionID,
                  continuation.goal,
                  continuation.prompt,
                  "execution",
                )
              }
            } catch {
              // Event delivery alone never authorizes fallback mutation or
              // dispatch when persisted Goal state cannot be verified.
            }
          }
        } catch {
          // Raw-event loss cannot authorize mutation.
        } finally {
          if (!lifecycleAbort.signal.aborted) {
            // EOF is just as unsafe as an exception: we may have missed a
            // foreground, execution or background-work boundary. Revoke all
            // in-memory authority without modifying persisted Goal records.
            revokeEventAuthority()
            lifecycleAbort.abort()
            console.warn("[GoalX] Host event stream unavailable. Reload OpenCode before starting or resuming goals.")
          }
        }
      })()
      void lifecycleTask.catch(() => undefined)
    } else if (lifecycleEnabled) {
      // Context hooks cannot reconstruct missed execution boundaries.
      revokeEventAuthority()
      lifecycleAbort.abort()
    }

    if (lifecycleEnabled) {
      if (typeof ctx.command?.transform !== "function") {
        throw new Error("OpenCode Goals V2 direct lifecycle requires command.transform().")
      }
      await ctx.command.transform((commands) => {
        addExperimentalCommand(commands, "goalx", {
          description: "Persistent OpenCode Goal lifecycle through a host-authenticated single-use capability.",
          execute: async (input: OpenCode2DirectCommandInvocation) =>
            await executeOpenCode2DirectGoalCommand(ctx, input, runtime, {
              onAdminMutation: async (sessionID, parsed, applied) => {
                // Non-activating admin commands do not replace the current
                // execution owner or cancel a deferred background wake.
                if (!autonomousEnabled || !applied?.kickoff || !applied.goal || applied.goal.status !== "active") return
                clearOpenCode2GoalOwnership(autonomousRuntime, sessionID)
                forgetBackgroundContinuation(sessionID)
                await scheduleAutonomousContinuation(
                  sessionID,
                  applied.goal,
                  continuationPrompt(applied.goal),
                  parsed.action === "next" ? "sequence" : "kickoff",
                )
              },
            }),
        })
      })
    }

    await ctx.tool.transform((tools) => {
      addExperimentalTool(tools, V2_GET_TOOL, {
        description: "Read the current persisted OpenCode Goal through the OpenCode 2 adapter.",
        input: { type: "object", properties: {}, additionalProperties: false },
        output: controlOutputSchema,
        execute: async (_input: unknown, toolContext: OpenCode2ExperimentalToolContext) => {
          const directory = await resolveSessionDirectory(ctx, toolContext.sessionID)
          const goal = await new GoalStore(directory).load(toolContext.sessionID)
          return toolResponse(formatStatus(goal), goal)
        },
      })

      if (lifecycleEnabled) {
        addExperimentalTool(tools, V2_CONTROL_TOOL, {
          description: "Consume the one-use host-authenticated direct /goalx lifecycle capability for the current request. This tool is removed from ordinary, replayed, and Plan/read-only requests.",
          input: authorizedControlInputSchema,
          output: controlOutputSchema,
          execute: async (input: { command?: unknown }, toolContext: OpenCode2ExperimentalToolContext) =>
            await executeAuthorizedGoalControl(ctx, runtime, autonomousEnabled ? autonomousRuntime : undefined, input, toolContext),
        })
      }

      if (autonomousEnabled) {
        addExperimentalTool(tools, OPENCODE2_VERIFIER_RESULT_TOOL, semanticVerifier.resultTool)
        addExperimentalTool(tools, OPENCODE2_MODEL_RESUME_TOOL, {
          description: "Resume a persisted waiting_user Goal only when the latest user supplied the requested input/action or clearly asked to continue. This tool records intent; state changes only after the current foreground execution succeeds.",
          input: { type: "object", properties: {}, additionalProperties: false },
          output: controlOutputSchema,
          execute: async (_input: unknown, toolContext: OpenCode2ExperimentalToolContext) => {
            requireLifecycleAuthority(runtime)
            const sessionID = firstString(toolContext?.sessionID)
            if (!sessionID) return toolResponse("Goal resume rejected: no sessionID was supplied.")
            const generation = runtime.activeExecutionGenerationBySession.get(sessionID)
            if (!generation) return toolResponse("Goal resume rejected: no active foreground execution boundary exists.")

            const { goal } = await coordinatorGoal(sessionID)
            if (!goal) return toolResponse("Goal resume not needed: no persisted Goal exists.")
            if (goal.status === "active") return toolResponse("Goal resume not needed: the Goal is already active.", goal)
            if (goal.status !== "waiting_user") {
              return toolResponse(`Goal resume rejected: current Goal status is ${goal.status}; only waiting_user answers can auto-resume.`, goal)
            }

            requireLifecycleAuthority(runtime)
            pendingModelResume.set(sessionID, { goalID: goal.id, revision: goal.revision, generation })
            return toolResponse(
              "Goal resume accepted from the user's answer. End this routing turn without project mutations; the Goal remains waiting_user until this foreground execution succeeds.",
              goal,
            )
          },
        })
        for (const [name, definition] of Object.entries(workTools.definitions)) {
          addExperimentalTool(tools, name, definition)
        }
      }
    })

    const observeContextModelLimits = async (event: any) => {
      const sessionID = sessionIDFromEvent(event)
      if (!sessionID || !event?.model) return
      try {
        const directory = await resolveSessionDirectory(ctx, sessionID)
        const store = new GoalStore(directory, { onTransition: createGoalTransitionNotifier(directory) })
        await mutateGoal(store, sessionID, async (goal) => {
          if (goal.status === "completed") return null
          const next = await observeOpenCode2ModelRegistryLimits(goal, ctx.model, event.model)
          return next === goal ? null : next
        })
      } catch {
        // Model-limit telemetry is advisory. Missing registry data or a
        // concurrent Goal mutation must never block the host context hook.
      }
    }

    const injectPersistedContext = async (event: any, allowAuthorization: boolean) => {
      const sessionID = sessionIDFromEvent(event)
      if (!sessionID) {
        removeControlTool(event)
        return
      }

      if (runtime.authorityLost || !lifecycleEnabled || !allowAuthorization) {
        removeControlTool(event)
      } else {
        const lastUserMessageID = eventLastUserMessageID(event)

        // OpenCode can emit auxiliary context passes before the admitted user
        // message is present. Hide the mutating tool on those passes, but keep
        // the pending capability until a concrete user-message ID can either
        // match it or invalidate it. This mirrors the exact 2.0.11 capability
        // canary and prevents auxiliary/title work from consuming authority.
        if (!lastUserMessageID) {
          removeControlTool(event)
        } else {
          const key = directCapabilityKey(sessionID, lastUserMessageID)
          const capability = runtime.capabilities.get(key)

          if (!capability) {
            deleteSessionCapabilities(runtime, sessionID)
            removeControlTool(event)
          } else if (capability.expiresAt < Date.now() || isReadOnlyAgent(event?.agent)) {
            revokeCapability(runtime, capability)
            deleteSessionCapabilities(runtime, sessionID)
            removeControlTool(event)
          } else if (!event?.tools || typeof event.tools !== "object" || !event.tools[V2_CONTROL_TOOL]) {
            revokeCapability(runtime, capability)
            removeControlTool(event)
          } else {
            deleteSessionCapabilities(runtime, sessionID, key)
            capability.state = "armed"
            const agent = firstString(event?.agent)
            if (agent) capability.agent = agent
            else delete capability.agent
            runtime.armedBySession.set(sessionID, key)
            appendSystemContext(event, authorizationContext(capability))
          }
        }
      }

      let directory: string
      try {
        directory = await resolveSessionDirectory(ctx, sessionID)
      } catch {
        deleteSessionCapabilities(runtime, sessionID)
        removeControlTool(event)
        return
      }

      let goal: GoalState | null
      try {
        goal = await new GoalStore(directory).load(sessionID)
      } catch {
        return
      }
      if (!goal) return
      appendSystemContext(event, experimentalContext(goal))
    }

    try {
      await ctx.session.hook("experimental.idle", (event: unknown) => {
        if (!autonomousEnabled || lifecycleAbort.signal.aborted) return
        const item = record(event)
        const sessionID = sessionIDFromEvent(event)
        if (!sessionID || !Array.isArray(item?.background)) return
        // Descendant-owned jobs do not reliably wake their ancestor. Only
        // wait for jobs that the host says are owned by this exact session.
        const owned = item.background.map(record).filter((job) => job?.sessionID === sessionID)
        const wasPending = backgroundPending.has(sessionID)
        const previousChildren = backgroundChildren.get(sessionID) ?? new Set<string>()
        const children = new Set(owned.flatMap((job) =>
          job?.kind === "subagent" && typeof job.childSessionID === "string" ? [job.childSessionID] : []))
        if (owned.length) {
          backgroundPending.add(sessionID)
          backgroundChildren.set(sessionID, children)
        } else {
          backgroundPending.delete(sessionID)
          backgroundChildren.delete(sessionID)
        }
        // Repeated identical idle snapshots are not progress. Otherwise a
        // stalled shell/subagent can indefinitely postpone the watchdog.
        const changed = wasPending !== (owned.length > 0)
          || previousChildren.size !== children.size
          || [...children].some(child => !previousChildren.has(child))
        if (changed && deferredBackground.has(sessionID)) watchBackgroundContinuation(sessionID)
        // No prompt or filesystem operation inside the idle hook.
      })
    } catch {
      // Older V2 hosts do not publish the optional idle hook.
    }

    try {
      await ctx.session.hook("prompt", async (event: any) => {
        if (!autonomousEnabled || lifecycleAbort.signal.aborted) return
        const sessionID = sessionIDFromEvent(event)
        if (!sessionID) return

        const prompt = nestedRecord(event, "prompt")
        const metadata = record(event?.metadata) ?? record(prompt?.metadata)
        // Later foreground input supersedes an earlier plain wake. In
        // particular, never grant completion authority to a plugin prompt.
        pendingPlainResume.delete(sessionID)
        if (
          metadata?.opencode_goal_v2_autonomous === true
          || metadata?.opencode_goal_v2_direct_command === true
          || metadata?.opencode_goal_v2_verifier === true
          || metadata?.opencode_goal_unit_handoff === true
        ) return

        // Foreground steering supersedes an earlier deferred autonomous wake.
        forgetBackgroundContinuation(sessionID)

        // V2 prompt admission runs before durable inbox admission and before
        // model context construction. Mark steering here so in-flight Goal
        // verification cannot race an ordinary foreground user prompt.
        workTools.markForegroundAdmission(sessionID)
        const messageID = firstString(event?.messageID)
        const text = typeof prompt?.text === "string" ? prompt.text.trim().toLowerCase() : ""
        if (!messageID || !["continue", "devam et", "devam"].includes(text)) return
        // Do not take over an in-flight execution or a paused/waiting Goal.
        if (runtime.activeExecutionGenerationBySession.has(sessionID)) return
        try {
          const { goal } = await coordinatorGoal(sessionID)
          if (goal?.status === "active") {
            pendingPlainResume.set(sessionID, { messageID, goalID: goal.id, revision: goal.revision })
          }
        } catch {
          // Corrupt or missing storage never authorizes an autonomous wake.
        }
      })
    } catch {
      // Older hosts may not expose prompt admission. The context hook remains
      // the conservative fallback steering boundary.
    }

    try {
      await ctx.session.hook("context", async (event: any) => {
        // The verifier must keep its read-only context even when the parent
        // lifecycle has lost all authority to resume or mutate Goals.
        if (semanticVerifier.handleContext(event)) return
        if (runtime.authorityLost) {
          removeControlTool(event)
          removeModelResumeTool(event)
          workTools.hideFrom(event)
          if (event?.tools && typeof event.tools === "object") delete event.tools[OPENCODE2_VERIFIER_RESULT_TOOL]
          return
        }
        await observeContextModelLimits(event)
        if (runtime.authorityLost) {
          removeControlTool(event)
          removeModelResumeTool(event)
          workTools.hideFrom(event)
          return
        }

        if (autonomousEnabled) {
          const sessionID = sessionIDFromEvent(event)
          const lastUserMessageID = eventLastUserMessageID(event)
          if (sessionID && lastUserMessageID && !isReadOnlyAgent(event?.agent)) {
            const directKey = directCapabilityKey(sessionID, lastUserMessageID)
            const directCapability = runtime.capabilities.has(directKey)
            const armed = armOpenCode2GoalExecution(
              autonomousRuntime,
              sessionID,
              lastUserMessageID,
              activeOrNextExecutionGeneration(runtime, sessionID),
            )
            const existingOwner = autonomousRuntime.executionOwnerBySession.get(sessionID)
            const goalOwned = Boolean(armed || existingOwner?.messageID === lastUserMessageID)
            if (!goalOwned && !directCapability) {
              const plain = pendingPlainResume.get(sessionID)
              if (plain?.messageID === lastUserMessageID) {
                // Context proves the admitted message belongs to this
                // foreground generation. The plain turn stays unprivileged.
                plain.generation = activeOrNextExecutionGeneration(runtime, sessionID)
              }
              workTools.markForegroundSteering(sessionID, lastUserMessageID)
            }
          }
        }

        await injectPersistedContext(event, true)
        if (runtime.authorityLost) {
          removeControlTool(event)
          removeModelResumeTool(event)
          workTools.hideFrom(event)
          return
        }
        if (autonomousEnabled) {
          await handleModelResumeContext(event)
          if (runtime.authorityLost) {
            removeControlTool(event)
            removeModelResumeTool(event)
            workTools.hideFrom(event)
            return
          }
          workTools.handleContext(event)
        } else {
          removeModelResumeTool(event)
        }
      })
    } catch {
      // Exact OpenCode 2.0.11 exposes context. If it is absent, lifecycle
      // capability authorization fails closed because no request can arm it.
    }

    try {
      await ctx.session.hook("request", async (event: any) => {
        if (semanticVerifier.handleContext(event)) return
        await injectPersistedContext(event, false)
        removeModelResumeTool(event)
      })
    } catch {
      // Historical prototypes used request. It remains presentation-only and
      // can never arm a lifecycle capability.
    }

    try {
      await ctx.session.hook("compaction", async (event: any) => {
        // Compaction is host-owned and must never inherit direct lifecycle
        // mutation authority. Persisted Goal context is read-only here.
        if (semanticVerifier.handleContext(event)) return
        await injectPersistedContext(event, false)
        removeModelResumeTool(event)
        if (autonomousEnabled) workTools.hideFrom(event)
      })
    } catch {
      // Older beta hosts may not expose compaction. Stable V2 compaction parity
      // remains gated by the exact-host evidence path.
    }

    setupReady = true
    if (autonomousEnabled && !runtime.authorityLost) {
      const setupDirectory = firstString(ctx.location?.directory)
      if (setupDirectory) {
        queueMicrotask(() => {
          void recoverUnitHandoffs(path.resolve(setupDirectory))
        })
      }
    }

    return dispose
  }),
}

export default OpenCode2GoalsExperimental
