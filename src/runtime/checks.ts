import { spawn, type ChildProcess } from "node:child_process"
import type { GoalState } from "../domain/types.js"
import { proveRequirementsFromEvidence, recordCommandEvidence } from "../verification/evidence.js"

export const DEFAULT_CONFIGURED_CHECK_TIMEOUT_MS = 60 * 60_000
// Node clamps delays above this limit to 1 ms, not to the largest timer.
const MAX_CONFIGURED_CHECK_TIMEOUT_MS = 2_147_483_647

function boundedTimeoutMs(value: number): number {
  return Math.min(MAX_CONFIGURED_CHECK_TIMEOUT_MS, Math.max(1, Math.ceil(value)))
}

function configuredCheckTimeoutMs(explicit?: number): number {
  if (Number.isFinite(explicit) && Number(explicit) > 0) return boundedTimeoutMs(Number(explicit))
  const env = Number(process.env.OPENCODE_GOAL_CHECK_TIMEOUT_MS)
  if (Number.isFinite(env) && env > 0) return boundedTimeoutMs(env)
  return DEFAULT_CONFIGURED_CHECK_TIMEOUT_MS
}

// Stop only the explicitly configured command tree. A close event from the
// shell is not proof that its pipe-detached descendants have stopped.
function terminateCheckTree(child: ChildProcess): Promise<void> {
  const pid = child.pid
  const signalChild = (signal: NodeJS.Signals) => {
    try { child.kill(signal) } catch { /* best effort; wait for close */ }
  }
  if (!pid) { signalChild("SIGTERM"); return Promise.resolve() }
  return new Promise((done) => {
    if (process.platform !== "win32") {
      try { process.kill(-pid, "SIGTERM") } catch { signalChild("SIGTERM") }
      setTimeout(() => {
        try { process.kill(-pid, "SIGKILL") } catch { signalChild("SIGKILL") }
        done()
      }, 1_000)
      return
    }
    // Match native unit-command cleanup on Windows. Bound the helper itself
    // and allow a short drain window before returning the failed check.
    let killer: ChildProcess | undefined
    let finished = false
    let watchdog: ReturnType<typeof setTimeout> | undefined
    const finish = (fallback: boolean) => {
      if (finished) return
      finished = true
      if (watchdog) clearTimeout(watchdog)
      if (fallback) signalChild("SIGTERM")
      setTimeout(done, 300)
    }
    try {
      killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" })
      watchdog = setTimeout(() => {
        try { killer?.kill() } catch { /* best effort */ }
        finish(true)
      }, 5_000)
      killer.once("error", () => finish(true))
      killer.once("close", (code) => finish(code !== 0))
    } catch { finish(true) }
  })
}

function run(command: string, cwd: string, timeoutMs: number): Promise<{ code: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, {
      cwd, shell: true, env: process.env,
      detached: process.platform !== "win32", windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    const append = (chunk: Buffer | string) => { output = (output + String(chunk)).slice(-64_000) }
    child.stdout?.on("data", append)
    child.stderr?.on("data", append)
    let timedOut = false
    let settled = false
    const timeoutOutcome = () => ({ code: 124, output: `${output}\nConfigured check timed out after ${timeoutMs} ms.` })
    // Descendants can escape a process group or keep stdout/stderr open
    // after the shell has exited. Never make completion of the timeout
    // depend on a future child close event.
    const settle = (result: { code: number; output: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const finishTimeout = () => {
      if (settled) return
      // Abandon only our local read ends; this is not proof that a descendant
      // outside the owned process group has stopped.
      try { child.stdout?.destroy() } catch {}
      try { child.stderr?.destroy() } catch {}
      try { child.unref() } catch {}
      settle(timeoutOutcome())
    }
    const timer = setTimeout(() => {
      timedOut = true
      // The termination helper is itself bounded (POSIX escalation or
      // Windows taskkill watchdog). Use one settlement path even when close
      // or error races with the cleanup. A synchronous helper error must not
      // leave verification waiting either.
      void Promise.resolve().then(() => terminateCheckTree(child)).then(finishTimeout, finishTimeout)
    }, timeoutMs)
    child.once("error", (error: Error) => {
      if (timedOut) return // cleanup owns the terminal outcome
      settle({ code: 1, output: `${output}\n${error.message}` })
    })
    child.once("close", (code: number | null) => {
      if (timedOut) return
      settle({ code: typeof code === "number" ? code : 1, output })
    })
  })
}

export async function runConfiguredChecks(goal: GoalState, cwd: string, options: { timeoutMs?: number } = {}): Promise<GoalState> {
  const timeoutMs = configuredCheckTimeoutMs(options.timeoutMs)
  let next = goal
  for (const requirement of next.requirements.filter((item) => item.verification === "command" && item.command)) {
    const result = await run(requirement.command!, cwd, timeoutMs)
    next = recordCommandEvidence(next, {
      command: requirement.command!,
      exitCode: result.code,
      output: result.output,
      requirementIDs: [requirement.id],
    })
    const evidence = next.evidence.at(-1)!
    if (result.code === 0) next = proveRequirementsFromEvidence(next, evidence.id)
    else {
      next = {
        ...next,
        requirements: next.requirements.map((item) => item.id === requirement.id ? { ...item, status: "failed" as const, updatedAt: Date.now() } : item),
      }
    }
  }
  return next
}
