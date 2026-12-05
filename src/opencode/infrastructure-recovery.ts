import type CorePlugin from "./plugin.js"
import type { GoalInfrastructureRecoveryKind, GoalState } from "../domain/types.js"
import { scanRecoverableGoalStates } from "../persistence/diagnostics.js"
import { GoalStore, GoalStoreConcurrencyError, mutateGoal } from "../persistence/store.js"
import {
  clearInfrastructureRecovery,
  enterInfrastructureRecovery,
  isTransientInfrastructureError,
  legacyInfrastructureRecovery,
  markInfrastructureRecoveryDispatched,
} from "../runtime/infrastructure-recovery.js"

type PluginInput = Parameters<typeof CorePlugin>[0]
type PluginHooks = Awaited<ReturnType<typeof CorePlugin>>
type TransientListener = (sessionID: string, error: unknown) => void

const INFRA_EVENT_MARKER = "__opencodeGoalInfrastructureRecovery"
const DEFAULT_RETRY_POLL_MS = 5_000
const MAX_PERSIST_RETRIES = 4
const CORE_CLEANUP_POLL_MS = 10
const CORE_CLEANUP_POLLS = 30

function sessionIDFromPromptArgs(args: any[]): string | undefined {
  const first = args[0] ?? {}
  const value = first?.path?.id ?? first?.path?.sessionID ?? first?.sessionID
  return typeof value === "string" && value ? value : undefined
}

function eventSessionID(input: any): string | undefined {
  const properties = input?.event?.properties ?? {}
  const value = properties.sessionID ?? properties.info?.sessionID ?? properties.part?.sessionID
  return typeof value === "string" && value ? value : undefined
}

function eventStatusType(input: any): string | undefined {
  const value = input?.event?.properties?.status?.type
  return typeof value === "string" ? value : undefined
}

function eventError(input: any): unknown {
  return input?.event?.properties?.error
}

function isCompletedAssistantEvent(input: any): boolean {
  const info = input?.event?.properties?.info
  return input?.event?.type === "message.updated" && info?.role === "assistant" && Boolean(info?.time?.completed)
}

function isInfrastructureWaiting(goal: GoalState): boolean {
  return goal.status === "active" && Boolean(goal.infrastructureRecovery?.nextRetryAt && goal.infrastructureRecovery.nextRetryAt > 0)
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    ;(timer as any).unref?.()
  })
}

/** Observe transient failures without changing SDK behavior. */
export function createGoalInfrastructureTransport(client: any) {
  const listeners = new Set<TransientListener>()
  const session = client?.session
  if (!session || typeof session !== "object") {
    return { client, subscribe(listener: TransientListener) { listeners.add(listener); return () => listeners.delete(listener) } }
  }

  const sessionProxy = new Proxy(session, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver)
      if ((property !== "prompt" && property !== "promptAsync") || typeof value !== "function") {
        return typeof value === "function" ? value.bind(target) : value
      }
      return async (...args: any[]) => {
        try {
          return await value.apply(target, args)
        } catch (error) {
          const sessionID = sessionIDFromPromptArgs(args)
          if (sessionID && isTransientInfrastructureError(error)) {
            for (const listener of listeners) listener(sessionID, error)
          }
          throw error
        }
      }
    },
  })

  const proxy = new Proxy(client, {
    get(target, property, receiver) {
      if (property === "session") return sessionProxy
      const value = Reflect.get(target, property, receiver)
      return typeof value === "function" ? value.bind(target) : value
    },
  })

  return {
    client: proxy,
    subscribe(listener: TransientListener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

export function installGoalInfrastructureRecovery(
  input: PluginInput,
  hooks: PluginHooks,
  transport?: ReturnType<typeof createGoalInfrastructureTransport>,
  options: { retryBaseMs?: number; retryMaxMs?: number; retryPollMs?: number; retryWatchdogMs?: number } = {},
): void {
  const store = new GoalStore(input.directory)
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const completionWins = new Set<string>()
  const retryBaseMs = options.retryBaseMs
  const retryMaxMs = options.retryMaxMs
  const retryPollMs = Math.max(10, Number(options.retryPollMs) || DEFAULT_RETRY_POLL_MS)
  // Keep the historical retryWatchdogMs option accepted, but do not abort
  // an entire host session from a session-level retry observation.

  function cancelTimer(sessionID: string) {
    const timer = timers.get(sessionID)
    if (timer) clearTimeout(timer)
    timers.delete(sessionID)
  }

  function armTimer(sessionID: string, delayMs: number, failures = 0) {
    cancelTimer(sessionID)
    if (completionWins.has(sessionID)) return
    const timer = setTimeout(() => {
      if (timers.get(sessionID) !== timer) return
      void wake(sessionID, timer, failures)
    }, Math.min(2_147_483_647, Math.max(0, delayMs)))
    ;(timer as any).unref?.()
    timers.set(sessionID, timer)
  }

  async function liveSessionStatus(sessionID: string): Promise<string> {
    const status = input.client?.session?.status
    if (typeof status !== "function") return "unknown"
    for (const args of [{ query: { directory: input.directory } }, {}]) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const raw: unknown = await Promise.race([
          Promise.resolve().then(() => status.call(input.client.session, args)),
          new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("Goal host status timed out")),5000)}),
        ])
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue
        const envelope=raw as Record<string,unknown>
        if (envelope.error) continue
        const data=Object.hasOwn(envelope,"data")?envelope.data:envelope
        if (!data || typeof data !== "object" || Array.isArray(data) || ("error" in data && data.error)) continue
        const entry = (data as Record<string, any>)[sessionID]
        // V1 omits idle sessions from its status map. A malformed present
        // status is unknown, not evidence of an idle boundary.
        if (!Object.hasOwn(data,sessionID)) return "idle"
        const type = entry && typeof entry === "object" ? entry.type : undefined
        if (type==="idle"||type==="busy"||type==="retry") return type
      } catch {
        // Unknown never authorizes dispatch.
      } finally { if (timer!==undefined) clearTimeout(timer) }
    }
    return "unknown"
  }

  function sameRecoveryWindow(latest: GoalState | null, expected: GoalState): boolean {
    const a=latest?.infrastructureRecovery, b=expected.infrastructureRecovery
    return Boolean(latest && latest.status==="active" && latest.id===expected.id &&
      latest.revision===expected.revision && latest.sessionID===expected.sessionID &&
      a && b && a.kind===b.kind && a.startedAt===b.startedAt &&
      a.attempt===b.attempt && a.nextRetryAt===b.nextRetryAt && a.nextRetryAt>0)
  }

  async function schedule(sessionID: string): Promise<void> {
    // Reserve a token before loading. A concurrent schedule/cancel owns
    // the next decision; this older load must not replace its timer.
    cancelTimer(sessionID)
    if (completionWins.has(sessionID)) return
    const token=setTimeout(()=>{},2_147_483_647)
    ;(token as any).unref?.()
    timers.set(sessionID,token)
    try {
      const goal=await store.load(sessionID)
      if (timers.get(sessionID)!==token || completionWins.has(sessionID) || !goal || !isInfrastructureWaiting(goal)) return
      armTimer(sessionID,goal.infrastructureRecovery!.nextRetryAt-Date.now())
    } finally {
      if(timers.get(sessionID)===token)cancelTimer(sessionID)
    }
  }

  async function wake(sessionID: string, timer: ReturnType<typeof setTimeout>, failures: number): Promise<void> {
    const current=()=>timers.get(sessionID)===timer&&!completionWins.has(sessionID)
    if (!current()) return
    try {
      const goal=await store.load(sessionID)
      if (!current() || !goal || !isInfrastructureWaiting(goal)) return
      const now=Date.now()
      if(goal.infrastructureRecovery!.nextRetryAt>now) {
        armTimer(sessionID,goal.infrastructureRecovery!.nextRetryAt-now)
        return
      }
      const live=await liveSessionStatus(sessionID)
      if(!current())return
      if(live!=="idle") {
        // Never abort a user/host retry based solely on session-level status.
        armTimer(sessionID,retryPollMs)
        return
      }
      const hook=hooks.event
      if(typeof hook!=="function")return
      const result=await mutateGoal(store,sessionID,latest=>{
        if(!current()||!sameRecoveryWindow(latest,goal))return null
        return markInfrastructureRecoveryDispatched(latest,now)
      })
      // Only the writer that consumed this positive retry window may emit
      // the synthetic idle event. A concurrent writer's zero is not ours.
      if(!current()||!result?.wrote)return
      const latest=await store.load(sessionID)
      if(!current()||!latest||latest.status!=="active"||latest.id!==goal.id||
         latest.revision!==goal.revision||latest.infrastructureRecovery?.kind!==goal.infrastructureRecovery?.kind||
         latest.infrastructureRecovery?.startedAt!==goal.infrastructureRecovery?.startedAt||
         latest.infrastructureRecovery?.attempt!==goal.infrastructureRecovery?.attempt||
         latest.infrastructureRecovery?.nextRetryAt!==0)return
      await hook({event:{type:"session.idle",properties:{sessionID,[INFRA_EVENT_MARKER]:true}}})
    } catch {
      // Retry observations only. A consumed marker cannot replay on wake.
      if(current()&&failures<6)armTimer(sessionID,retryPollMs,failures+1)
    } finally {
      if(timers.get(sessionID)===timer)cancelTimer(sessionID)
    }
  }

  async function enter(
    sessionID: string,
    kind: GoalInfrastructureRecoveryKind,
    reason: string,
    allowStatuses: GoalState["status"][] = ["active", "paused", "blocked"],
  ): Promise<GoalState | undefined> {
    if (completionWins.has(sessionID)) return undefined
    for (let attempt = 0; attempt < MAX_PERSIST_RETRIES; attempt += 1) {
      if (completionWins.has(sessionID)) return undefined
      const latest = await store.load(sessionID)
      if (!latest || !allowStatuses.includes(latest.status) || latest.status === "completed") return undefined
      const next = enterInfrastructureRecovery(latest, {
        kind,
        reason,
        ...(retryBaseMs === undefined ? {} : { baseMs: retryBaseMs }),
        ...(retryMaxMs === undefined ? {} : { maxMs: retryMaxMs }),
      })
      try {
        await store.save(next)
        await schedule(sessionID)
        return next
      } catch (error) {
        if (!(error instanceof GoalStoreConcurrencyError) || attempt === MAX_PERSIST_RETRIES - 1) throw error
      }
    }
    return undefined
  }

  async function clearRecoveryAfterAssistantCompletion(sessionID: string): Promise<void> {
    cancelTimer(sessionID)
    for (let attempt = 0; attempt < MAX_PERSIST_RETRIES; attempt += 1) {
      const goal = await store.load(sessionID)
      if (!goal || goal.status !== "active" || !goal.infrastructureRecovery) return
      if (goal.infrastructureRecovery.kind !== "provider_retry" && goal.infrastructureRecovery.nextRetryAt !== 0) return
      const cleared = clearInfrastructureRecovery(goal)
      try {
        await store.save(cleared)
        return
      } catch (error) {
        if (!(error instanceof GoalStoreConcurrencyError) || attempt === MAX_PERSIST_RETRIES - 1) throw error
      }
    }
  }

  async function inspectLegacyOrCorePause(sessionID: string): Promise<boolean> {
    const goal = await store.load(sessionID)
    if (!goal) return false
    const legacy = legacyInfrastructureRecovery(goal)
    if (!legacy) return false
    return Boolean(await enter(sessionID, legacy.kind, legacy.reason))
  }

  async function ensureProviderRetryRecovery(sessionID: string): Promise<void> {
    if (completionWins.has(sessionID)) return
    const goal = await store.load(sessionID)
    if (!goal || goal.status !== "active" || goal.infrastructureRecovery) return
    await enter(sessionID, "provider_retry", "OpenCode reported session.status=retry for an active Goal turn.", ["active"])
  }

  async function recoverTransientPromptAfterCoreCleanup(sessionID: string): Promise<void> {
    // Transport listeners run inside the rejecting promise before the stable
    // core's `.catch()` necessarily persists `Continuation dispatch failed`.
    // Wait briefly for that authoritative cleanup instead of racing it with an
    // `active -> recovery` write that the later core pause could overwrite.
    for (let attempt = 0; attempt < CORE_CLEANUP_POLLS; attempt += 1) {
      if (completionWins.has(sessionID)) return
      const goal = await store.load(sessionID)
      if (!goal || goal.status === "completed") return
      const legacy = legacyInfrastructureRecovery(goal)
      if (legacy?.kind === "continuation_dispatch") {
        await enter(sessionID, legacy.kind, legacy.reason, ["paused"])
        return
      }
      if (goal.status !== "active") return
      await delay(CORE_CLEANUP_POLL_MS)
    }
  }

  const completeTool: any = (hooks as any).tool?.opencode_goal_complete
  if (completeTool && typeof completeTool.execute === "function") {
    const originalComplete = completeTool.execute.bind(completeTool)
    completeTool.execute = async (args: any, context: any) => {
      const result = await originalComplete(args, context)
      if (typeof context?.sessionID !== "string") return result
      if (await inspectLegacyOrCorePause(context.sessionID)) {
        const goal = await store.load(context.sessionID)
        const retryAt = goal?.infrastructureRecovery?.nextRetryAt
        const seconds = retryAt ? Math.max(1, Math.ceil((retryAt - Date.now()) / 1000)) : 1
        return `Completion not verified because verifier/provider infrastructure is unavailable. Goal remains active and will retry automatically in about ${seconds}s; no manual /goal resume is required.`
      }
      return result
    }
  }

  transport?.subscribe((sessionID) => {
    const timer = setTimeout(() => {
      void recoverTransientPromptAfterCoreCleanup(sessionID).catch(() => undefined)
    }, 0)
    ;(timer as any).unref?.()
  })

  const originalEvent = hooks.event
  if (typeof originalEvent === "function") {
    hooks.event = async (eventInput: any) => {
      const sessionID = eventSessionID(eventInput)
      const type = String(eventInput?.event?.type ?? "")
      const marked = eventInput?.event?.properties?.[INFRA_EVENT_MARKER] === true
      const completionEvent = Boolean(sessionID && isCompletedAssistantEvent(eventInput))

      // Completion of the original retrying assistant turn must beat a fallback
      // deadline even if both arrive in the same event-loop slice. Block wake()
      // before any await, then clear the persisted fallback after core accounting.
      if (sessionID && completionEvent) {
        completionWins.add(sessionID)
        cancelTimer(sessionID)
      }

      try {
        if (sessionID && type === "session.status") {
          const status = eventStatusType(eventInput)
          if (status === "retry") {
            await ensureProviderRetryRecovery(sessionID)
          }
        }

        if (sessionID && type === "session.error" && isTransientInfrastructureError(eventError(eventInput))) {
          const goal = await store.load(sessionID)
          if (goal?.status === "active" && !goal.infrastructureRecovery) {
            await enter(sessionID, "provider_retry", JSON.stringify(eventError(eventInput)), ["active"])
          }
        }

        if (sessionID && type === "session.idle" && !marked) {
          const goal = await store.load(sessionID)
          if (goal && isInfrastructureWaiting(goal)) {
            await schedule(sessionID)
            return
          }
        }

        await originalEvent(eventInput)

        if (sessionID && type === "session.idle" && !marked) {
          const timer = setTimeout(() => { void inspectLegacyOrCorePause(sessionID).catch(() => undefined) }, 0)
          ;(timer as any).unref?.()
        }

        if (sessionID && completionEvent) await clearRecoveryAfterAssistantCompletion(sessionID)

        if (sessionID && type === "session.deleted") {
          cancelTimer(sessionID)
        }
      } finally {
        if (sessionID && completionEvent) completionWins.delete(sessionID)
      }
    }
  }

  const originalConfig = hooks.config
  let startupScheduled = false
  hooks.config = async (config: any) => {
    await originalConfig?.(config)
    if (startupScheduled) return
    startupScheduled = true
    queueMicrotask(() => {
      void (async () => {
        const states = await scanRecoverableGoalStates(input.directory)
        for (const state of states) {
          const legacy = legacyInfrastructureRecovery(state)
          if (legacy) {
            await enter(state.sessionID, legacy.kind, legacy.reason)
            continue
          }
          if (isInfrastructureWaiting(state)) await schedule(state.sessionID)
        }
      })().catch(() => undefined)
    })
  }
}
