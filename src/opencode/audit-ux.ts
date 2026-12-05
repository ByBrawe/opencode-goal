import type CorePlugin from "./plugin.js"
import type { EvidenceRecord, GoalRequirement, GoalState } from "../domain/types.js"
import { GoalStore } from "../persistence/store.js"
import { formatGoalBudget } from "../runtime/accounting.js"
import { formatModelContext } from "../runtime/model-context.js"
import { formatTodoPlan } from "../runtime/todo-plan.js"
import { auditCompletion } from "../verification/audit.js"
import { parseGoalCommand } from "./command.js"

type PluginInput = Parameters<typeof CorePlugin>[0]
type PluginHooks = Awaited<ReturnType<typeof CorePlugin>>
type PromptTranslation = { shown: string; owned: string }

function textFromParts(parts: any[]): string {
  return parts.filter((part) => part?.type === "text" && typeof part.text === "string").map((part) => part.text).join("\n")
}

function replaceParts(parts: any[], text: string) {
  parts.splice(0, parts.length, { type: "text", text })
}

function shortID(value: string): string {
  return value.slice(0, 12)
}

function requirementSource(requirement: GoalRequirement): string {
  return requirement.source ?? requirement.verification
}

function requirementLine(requirement: GoalRequirement, index: number): string {
  const required = requirement.required ? "required" : "optional"
  const evidence = requirement.evidenceIDs.length ? requirement.evidenceIDs.map(shortID).join(", ") : "none"
  return `${index + 1}. [${requirement.status}; ${required}; ${requirementSource(requirement)}/${requirement.verification}] ${requirement.text}\n   Evidence refs: ${evidence}`
}

function evidenceLine(goal: GoalState, evidence: EvidenceRecord): string {
  const verdict = evidence.passed === true ? "PASS" : evidence.passed === false ? "FAIL" : "INFO"
  const revision = evidence.goalRevision === goal.revision ? `current r${evidence.goalRevision}` : `STALE r${evidence.goalRevision}`
  const requirements = evidence.requirementIDs.length ? evidence.requirementIDs.map(shortID).join(",") : "none"
  const source = evidence.source ? ` source:${evidence.source}` : ""
  return `- ${shortID(evidence.id)} [${verdict} ${evidence.trust}/${evidence.kind}; ${revision}; req:${requirements}] ${new Date(evidence.createdAt).toISOString()}${source} — ${evidence.summary}`
}

function executionLine(goal: GoalState): string {
  if (!goal.execution) return "unbound"
  const parts = []
  if (goal.execution.agent) parts.push(`agent=${goal.execution.agent}`)
  if (goal.execution.model) parts.push(`model=${goal.execution.model.providerID}/${goal.execution.model.modelID}`)
  if (goal.execution.variant) parts.push(`variant=${goal.execution.variant}`)
  return parts.length ? parts.join(" | ") : "unbound"
}

function closureReceiptSection(goal: GoalState): string {
  const receipt = goal.closureReceipt
  if (!receipt || receipt.schemaVersion !== 1 || receipt.goalID !== goal.id || receipt.revision !== goal.revision ||
      !Array.isArray(receipt.requirements) || !Array.isArray(receipt.observations)) {
    return "\nClosure receipt: unavailable (legacy or invalid record); no new verification was performed."
  }

  // This is a historical presentation surface, not a second completion
  // authority. Do not throw on malformed older records or echo unbounded data.
  const digest = (value: unknown): string | undefined =>
    typeof value === "string" && /^[a-f0-9]{64}$/i.test(value) ? value : undefined
  const id = (value: unknown): string =>
    typeof value === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(value) ? value : "[invalid ID]"
  const date = (value: unknown): string =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 8.64e15 ? new Date(value).toISOString() : "[invalid timestamp]"
  const cap = 40
  const rows: string[] = [
    `Closure receipt: recorded for r${receipt.revision}; ${receipt.requirements.length} required contracts, ${receipt.observations.length} evidence observations. Historical, not a fresh verification.`,
    `Completed at: ${date(receipt.completedAt)}`,
    `Audit snapshot SHA-256: ${digest(receipt.auditSnapshotSha256) ?? "[invalid digest]"}`,
    "Accepted requirement proof:"
  ]
  for (const entry of receipt.requirements.slice(0, cap)) {
    if (!entry || !Array.isArray(entry.evidenceIDs)) { rows.push("- [invalid requirement record]"); continue }
    const kind = ["semantic", "command", "file"].includes(entry.verification) ? entry.verification : "[invalid verification]"
    rows.push(`- ${id(entry.requirementID)} [${kind}]: ${entry.evidenceIDs.slice(0, 12).map(id).join(", ") || "none"}${entry.evidenceIDs.length > 12 ? " (more in saved receipt)" : ""}`)
  }
  if (receipt.requirements.length > cap) rows.push(`- ... ${receipt.requirements.length - cap} more requirements in saved receipt`)
  rows.push("Accepted evidence observations (host / verifier / user):")
  const present = new Set(receipt.observations.filter(item => item && typeof item.evidenceID === "string").map(item => item.evidenceID))
  for (const item of receipt.observations.slice(0, cap)) {
    if (!item || !["host", "verifier", "user"].includes(item.trust)) { rows.push("- [invalid evidence observation]"); continue }
    const kind = ["command", "file", "diff", "artifact", "runtime", "external", "manual"].includes(item.kind) ? item.kind : "[invalid kind]"
    const details = [`- ${id(item.evidenceID)} [${item.trust}/${kind}] ${date(item.createdAt)}`]
    if (digest(item.sourceSha256)) details.push("source SHA-256 " + item.sourceSha256)
    if (typeof item.exitCode === "number" && Number.isSafeInteger(item.exitCode)) details.push("exit " + item.exitCode)
    if (digest(item.outputSha256)) details.push("output SHA-256 " + item.outputSha256)
    rows.push(details.join(" | "))
    if (Array.isArray(item.artifacts)) {
      for (const artifact of item.artifacts.slice(0, 8)) {
        if (!artifact || !digest(artifact.pathSha256)) { rows.push("  - [invalid artifact observation]"); continue }
        const name = typeof artifact.path === "string" && artifact.path.length <= 512 &&
          !/^[A-Za-z]:|^[\\/]|[\x00-\x1f\x7f]/.test(artifact.path) && !artifact.path.split(/[\\/]/).includes("..")
          ? JSON.stringify(artifact.path) : "path SHA-256 " + artifact.pathSha256
        rows.push("  - " + name + " | " + (artifact.absent === true ? "observed absent" : "SHA-256 " + (digest(artifact.sha256) ?? "[invalid digest]")))
      }
      if (item.artifacts.length > 8) rows.push("  - More artifacts in saved receipt")
    }
    if (Array.isArray(item.hostEvidenceIDs)) {
      rows.push("  - Host refs: " + item.hostEvidenceIDs.slice(0, 12).map(ref => id(ref) + (present.has(ref) ? "" : " (reference only)")).join(", ") + (item.hostEvidenceIDs.length > 12 ? " (more in saved receipt)" : ""))
    }
  }
  if (receipt.observations.length > cap) rows.push(`- ... ${receipt.observations.length - cap} more observations in saved receipt`)
  return "\n" + rows.join("\n")
}

function gateSection(goal: GoalState): string {
  if ((goal.completionMode ?? "verified") === "continuous") {
    return "Completion gate: CONTINUOUS\nGate reasons:\n- automatic completion is disabled for this Goal mode"
  }
  if (goal.status === "completed") {
    const summary = goal.completionSummary ? `\nCompletion summary: ${goal.completionSummary}` : ""
    return `Completion gate: COMPLETED${summary}${closureReceiptSection(goal)}`
  }

  const audit = auditCompletion(goal)
  if (audit.ok) return "Completion gate: READY\nGate reasons:\n- none"
  return `Completion gate: NOT READY\nGate reasons:\n${audit.reasons.map((reason) => `- ${reason}`).join("\n")}`
}

export function formatGoalAudit(goal: GoalState | null): string {
  if (!goal) return "No active goal audit."

  const requirements = goal.requirements.length
    ? goal.requirements.map(requirementLine).join("\n")
    : "- none"
  const evidence = goal.evidence.length
    ? [...goal.evidence].sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id)).map((item) => evidenceLine(goal, item)).join("\n")
    : "- none"
  const stop = goal.stopReason ? `\nStop reason: ${goal.stopReason}` : ""
  const blocker = goal.blockerAudit
    ? `\nBlocker: ${goal.blockerAudit.reason} | needed: ${goal.blockerAudit.needed} | consecutive turns: ${goal.blockerAudit.consecutiveTurns}`
    : ""

  return `Goal Audit\nGoal ID: ${goal.id}\nSession: ${goal.sessionID}\nObjective: ${goal.objective}\nStatus: ${goal.status}\nMode: ${goal.completionMode ?? "verified"}\nRevision: ${goal.revision}\nStorage generation: ${goal.storageGeneration ?? 0}\nExecution: ${executionLine(goal)}\nGoal cumulative budget / usage: ${formatGoalBudget(goal)}\nModel context: ${formatModelContext(goal)}\nProgress revisions: observed ${goal.observedProgressRevision} / claimed ${goal.progressRevision}\nNative Todo plan: ${formatTodoPlan(goal)} (advisory; never completion evidence)\nStalled turns: ${goal.stalledTurns}${stop}${blocker}\n\n${gateSection(goal)}\n\nRequirement ledger:\n${requirements}\n\nEvidence records:\n${evidence}\n\nThis is a read-only snapshot. It does not run checks, invoke the verifier, or mutate Goal state.`
}

export function installGoalAuditUX(input: PluginInput, hooks: PluginHooks): void {
  const store = new GoalStore(input.directory)
  const commandHook = hooks["command.execute.before"]
  const chatHook = hooks["chat.message"]
  if (typeof commandHook !== "function" || typeof chatHook !== "function") return

  const translations = new Map<string, PromptTranslation>()

  hooks["command.execute.before"] = async (event: any, output: any) => {
    if (event.command !== "goal") {
      await commandHook(event, output)
      return
    }

    const parsed = parseGoalCommand(event.arguments ?? "")
    if (parsed.action !== "audit") {
      await commandHook(event, output)
      return
    }

    // Reuse the lower read-only status path only to seed command ownership.
    // The audit itself performs no verification and no Goal mutation.
    await commandHook({ ...event, arguments: "status" }, output)
    const ownedText = textFromParts(output.parts)
    const shown = `${formatGoalAudit(await store.load(event.sessionID))}\nRespond with this Goal audit only; do not perform work.`
    replaceParts(output.parts, shown)
    translations.set(event.sessionID, { shown, owned: ownedText })
  }

  hooks["chat.message"] = async (event: any, output: any) => {
    const translation = translations.get(event.sessionID)
    if (!translation) {
      await chatHook(event, output)
      return
    }

    translations.delete(event.sessionID)
    const shown = textFromParts(output?.parts ?? [])
    if (shown !== translation.shown) {
      await chatHook(event, output)
      return
    }

    await chatHook(event, {
      ...output,
      parts: [{ type: "text", text: translation.owned }],
    })
  }
}
