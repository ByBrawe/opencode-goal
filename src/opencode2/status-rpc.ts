import path from 'node:path'
import { createHash } from 'node:crypto'
import type { GoalLifecycleHealth } from './experimental.js'
import { GoalStatusRpc } from '../status-rpc.js'
import { formatGoalSidebar, readGoalPanel } from '../tui/format.js'

export type GoalStatusHost = {
  location?: { directory?: string; workspaceID?: string }
  session: { get(input: { sessionID: string }): Promise<unknown> }
  rpc?: { register(definition: unknown, implementation: Record<string, (input: unknown, context: { signal?: AbortSignal }) => Promise<unknown>>): Promise<{ dispose(): unknown }> }
}

const unavailable = () => new Error('Goal status is unavailable for this session location.')
const record = (value: unknown): Record<string, any> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : undefined

// Do not leave a status RPC pending because a host lookup ignores the
// caller's cancellation. No state is read until the exact session resolves.
async function resolveStatusSession(ctx: GoalStatusHost, sessionID: string, signal?: AbortSignal, lifetime?: AbortSignal): Promise<unknown> {
  if (signal?.aborted || lifetime?.aborted) throw unavailable()
  let timer: ReturnType<typeof setTimeout> | undefined
  let rejectWait: (reason: Error) => void = () => {}
  const stop = () => rejectWait(unavailable())
  const cancelled = new Promise<never>((_, reject) => {
    rejectWait = reject
    timer = setTimeout(stop, 5000)
  })
  signal?.addEventListener('abort', stop, {once:true})
  lifetime?.addEventListener('abort', stop, {once:true})
  try {
    return await Promise.race([
      cancelled,
      Promise.resolve().then(() => {
        if (signal?.aborted || lifetime?.aborted) throw unavailable()
        return ctx.session.get({sessionID})
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    signal?.removeEventListener('abort', stop)
    lifetime?.removeEventListener('abort', stop)
  }
}

export async function registerGoalStatusRpc(ctx: GoalStatusHost, lifecycleHealth?: () => GoalLifecycleHealth): Promise<() => Promise<void>> {
  // Historical prototype hosts remain usable for lifecycle tests;
  // their missing RPC is not emulated by client-local filesystem reads.
  if (typeof ctx.rpc?.register !== 'function') return async () => {}
  const directory = ctx.location?.directory
  if (!directory || !path.isAbsolute(directory) || typeof ctx.session?.get !== 'function') throw unavailable()
  let closed = false
  const lifetime = new AbortController()
  let disposal: Promise<void> | undefined
  const resolve = async (input: unknown, context: { signal?: AbortSignal }) => {
      const request = record(input)
      const sessionID = request?.sessionID
      if (!request || Object.keys(request).some((key) => key !== 'sessionID') || typeof sessionID !== 'string' || !sessionID || sessionID.length > 256) throw unavailable()
      if (closed || context?.signal?.aborted) throw unavailable()
      const session = record(await resolveStatusSession(ctx, sessionID, context?.signal, lifetime.signal))
      if (closed || context?.signal?.aborted || session?.id !== sessionID) throw unavailable()
      const location = record(session?.location)
      const actual = location?.directory
      if (typeof actual !== 'string' || !path.isAbsolute(actual) || path.relative(path.resolve(directory), path.resolve(actual)) !== '') throw unavailable()
      if ((location?.workspaceID ?? '') !== (ctx.location?.workspaceID ?? '')) throw unavailable()
      return { sessionID, actual }
  }
  const registration = await ctx.rpc.register(GoalStatusRpc, {
    read: async (input, context) => {
      const { sessionID, actual } = await resolve(input, context)
      // Only this server instance reads its own verified location.
      // The formatter neither saves state nor takes continuation ownership.
      let text: string
      try { text = formatGoalSidebar(actual, sessionID) }
      catch { text = 'OpenCode Goals\n! Goal storage unavailable' }
      if (closed || context?.signal?.aborted) throw unavailable()
      if (lifecycleHealth) text = "Lifecycle: " + lifecycleHealth() + "\n" + text
      text = text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '').slice(0, 4096)
      return { schemaVersion: 1, sessionID, directory: actual, text }
    },
    dashboard: async (input, context) => {
      const { sessionID, actual } = await resolve(input, context)
      let panel: ReturnType<typeof readGoalPanel>
      try { panel = readGoalPanel(actual, sessionID) }
      catch { panel = { ready: false, token: "", metrics: [], items: [], text: "Goal storage unavailable" } }
      let { text, ...snapshot } = panel
      if (closed || context?.signal?.aborted) throw unavailable()
      if (lifecycleHealth) {
        const health = lifecycleHealth()
        text = "Lifecycle: " + health + "\n" + text
        snapshot = {
          ...snapshot,
          // The RPC permits ten metrics total. Keep the complete queue count
          // and requirement overflow count; the sidebar still reports stalls.
          metrics: [{label: "Lifecycle", value: health}, ...(snapshot.metrics.length > 9 ? snapshot.metrics.filter(metric => metric.label !== "Stalled turns") : snapshot.metrics).slice(0,9)],
          items: health === "Connected" ? snapshot.items : snapshot.items.map(item => ({...item, actions: []})),
          token: createHash("sha256").update(JSON.stringify([snapshot.token,health])).digest("hex"),
        }
      }
      return { schemaVersion: 2, sessionID, directory: actual, text: text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "").slice(0,4096), ...snapshot }
    },
  })
  return () => {
    if (disposal) return disposal
    closed = true
    lifetime.abort()
    disposal = Promise.resolve().then(async () => { await registration.dispose() })
    return disposal
  }
}
