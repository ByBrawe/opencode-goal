import type { FileRequirementInput, GoalCompletionMode } from "../domain/types.js"

export interface ParsedGoalCommand {
  action: "create" | "status" | "contract" | "audit" | "pause" | "resume" | "clear" | "edit" | "budget" | "history" | "history_prune" | "restore" | "doctor" | "list" | "add" | "queue" | "queue_remove" | "queue_move" | "queue_clear" | "next"
  objective: string
  acceptance: string[]
  constraints: string[]
  checks: string[]
  files: FileRequirementInput[]
  completionMode?: GoalCompletionMode
  notifyCommand?: string
  unitCommand?: string
  freshSessionPerUnit?: boolean
  goalIDPrefix?: string
  historyKeep?: number
  queuePosition?: number
  maxTurns?: number
  maxTokens?: number
  maxRuntimeMs?: number
  maxCost?: number
}

function tokens(input: string): string[] {
  const result: string[] = []
  const re = /"([^"\\]*(?:\\.[^"\\]*)*)"|'([^'\\]*(?:\\.[^'\\]*)*)'|(\S+)/g
  for (const match of input.matchAll(re)) result.push((match[1] ?? match[2] ?? match[3] ?? "").replace(/\\(["'\\])/g, "$1"))
  return result
}

function empty(action: ParsedGoalCommand["action"]): ParsedGoalCommand {
  return { action, objective: "", acceptance: [], constraints: [], checks: [], files: [] }
}

/**
 * OpenCode renders a large terminal paste as one slash-command argument while
 * preserving its embedded newlines. Treat that shape as literal work text.
 *
 * This deliberately disables inline Goal option parsing for meaningful
 * multiline create/edit/add input. Long specifications routinely contain
 * markdown/code/CLI examples such as `--watch`, `--accept`, or `--max-turns`;
 * interpreting those tokens as Goal control flags can throw from the plugin
 * hook and leave the TUI on an apparently blank command turn.
 *
 * Structured Goal flags remain available on the normal single-line command
 * surface. Explicit `edit`/`add` prefixes keep their established meaning.
 */
function parseMultilineWorkCommand(input: string): ParsedGoalCommand | null {
  const trimmed = input.trim()
  if (!/[\r\n]/.test(trimmed)) return null

  if (/^opencode\s+run\b/i.test(trimmed)) {
    throw new Error("Do not paste an outer 'opencode run ...' command inside /goal. You are already in the OpenCode TUI: remove the opencode run / @' ... '@ wrapper and paste only the Goal text after /goal.")
  }

  const prefixed = /^(edit|add)\b/i.exec(trimmed)
  if (prefixed) {
    const action = prefixed[1]!.toLowerCase() as "edit" | "add"
    return {
      ...empty(action),
      objective: trimmed.slice(prefixed[0].length).trim(),
    }
  }

  return {
    ...empty("create"),
    objective: trimmed,
  }
}

function parseContainsContract(value: string): FileRequirementInput {
  const split = value.indexOf("::")
  if (split <= 0 || split === value.length - 2) throw new Error('--contains expects "path::exact text"')
  return { file: value.slice(0, split), contains: value.slice(split + 2) }
}

function parseLimit(option: string, raw: string | undefined, integer = false): number {
  if (raw === undefined) throw new Error(`${option} expects a non-negative number`)
  const value = Number(raw)
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw.trim()) || !Number.isFinite(value) || value < 0 || (integer && !Number.isSafeInteger(value))) {
    throw new Error(`${option} expects a non-negative ${integer ? "integer" : "number"}`)
  }
  return value
}

function parseHistoryKeep(raw: string | undefined): number {
  const value = Number(raw)
  if (raw === undefined || !/^\d+$/.test(raw.trim()) || !Number.isSafeInteger(value) || value < 1) {
    throw new Error("/goal history prune --keep expects a positive integer")
  }
  return value
}

function parsePositivePosition(raw: string | undefined): number {
  const value = Number(raw)
  if (raw === undefined || !/^\d+$/.test(raw.trim()) || !Number.isSafeInteger(value) || value < 1) throw new Error("/goal queue move expects a positive position")
  return value
}

function parseOptionalGoalSelector(list: string[], command: string): ParsedGoalCommand {
  const goalIDPrefix = list[1]?.trim()
  if (list.length > 2) throw new Error(`/goal ${command} accepts at most one goal id prefix`)
  if (goalIDPrefix?.startsWith("--")) throw new Error(`unknown goal option: ${goalIDPrefix}`)
  return {
    ...empty(command === "list" ? "list" : "history"),
    ...(goalIDPrefix ? { goalIDPrefix } : {}),
  }
}

function parseQueueCommand(list: string[]): ParsedGoalCommand {
  const operation = (list[1] ?? "").toLowerCase()
  if (!operation) {
    if (list.length !== 1) throw new Error("/goal queue does not accept extra arguments")
    return empty("queue")
  }
  if (operation === "clear") {
    if (list.length !== 2) throw new Error("/goal queue clear does not accept arguments")
    return empty("queue_clear")
  }
  if (operation === "remove") {
    const goalIDPrefix = list[2]?.trim()
    if (list.length !== 3 || !goalIDPrefix) throw new Error("/goal queue remove expects exactly one queued goal id prefix")
    if (goalIDPrefix.startsWith("--")) throw new Error(`unknown goal option: ${goalIDPrefix}`)
    return { ...empty("queue_remove"), goalIDPrefix }
  }
  if (operation === "move") {
    const goalIDPrefix = list[2]?.trim()
    if (list.length !== 4 || !goalIDPrefix) throw new Error("/goal queue move expects <goal-id-prefix> <position>")
    if (goalIDPrefix.startsWith("--")) throw new Error(`unknown goal option: ${goalIDPrefix}`)
    return { ...empty("queue_move"), goalIDPrefix, queuePosition: parsePositivePosition(list[3]) }
  }
  throw new Error(`unknown /goal queue operation: ${operation}`)
}

export function parseGoalCommand(input: string): ParsedGoalCommand {
  const multiline = parseMultilineWorkCommand(input)
  if (multiline) return multiline

  const list = tokens(input.trim())
  const sub = (list[0] ?? "").toLowerCase()
  if (sub === "doctor") {
    if (list.length !== 1) throw new Error("/goal doctor does not accept arguments")
    return empty("doctor")
  }
  if (sub === "contract") {
    if (list.length !== 1) throw new Error("/goal contract does not accept arguments")
    return empty("contract")
  }
  if (sub === "audit") {
    if (list.length !== 1) throw new Error("/goal audit does not accept arguments")
    return empty("audit")
  }
  if (sub === "queue") return parseQueueCommand(list)
  if (sub === "next") {
    if (list.length !== 1) throw new Error("/goal next does not accept arguments")
    return empty("next")
  }
  if (["status", "pause", "resume", "clear"].includes(sub)) {
    if (list.length !== 1) throw new Error(`/goal ${sub} does not accept arguments`)
    return empty(sub as ParsedGoalCommand["action"])
  }
  if (sub === "list") return parseOptionalGoalSelector(list, "list")
  if (sub === "history") {
    if ((list[1] ?? "").toLowerCase() === "prune") {
      if (list.length !== 4 || list[2] !== "--keep") {
        throw new Error("/goal history prune expects --keep <positive-integer>")
      }
      return {
        ...empty("history_prune"),
        historyKeep: parseHistoryKeep(list[3]),
      }
    }
    return parseOptionalGoalSelector(list, "history")
  }
  if (sub === "restore") {
    const goalIDPrefix = list[1]?.trim()
    if (list.length !== 2) throw new Error("/goal restore expects exactly one goal id prefix")
    if (goalIDPrefix?.startsWith("--")) throw new Error(`unknown goal option: ${goalIDPrefix}`)
    return {
      ...empty("restore"),
      ...(goalIDPrefix ? { goalIDPrefix } : {}),
    }
  }

  let action: ParsedGoalCommand["action"] = "create"
  if (sub === "edit" || sub === "budget" || sub === "add") {
    action = sub
    list.shift()
  }

  const acceptance: string[] = []
  const constraints: string[] = []
  const checks: string[] = []
  const files: FileRequirementInput[] = []
  const objective: string[] = []
  let completionMode: GoalCompletionMode | undefined
  let maxTurns: number | undefined
  let maxTokens: number | undefined
  let maxRuntimeMs: number | undefined
  let maxCost: number | undefined
  let notifyCommand: string | undefined
  let unitCommand: string | undefined
  let freshSessionPerUnit = false

  for (let i = 0; i < list.length; i += 1) {
    const current = list[i]!
    // An explicit end-of-options marker makes the remaining objective literal,
    // including flag-shaped examples and words reserved for lifecycle commands.
    if (current === "--") {
      if (action === "budget") throw new Error("/goal budget does not accept an objective")
      objective.push(...list.slice(i + 1))
      break
    }
    const next = list[i + 1]
    if ((current === "--accept" || current === "--acceptance" || current === "--success") && next) { acceptance.push(next); i += 1; continue }
    if (["--constraint", "--constraints", "--non-goal", "--non-goals"].includes(current) && next) { constraints.push(next); i += 1; continue }
    if (current === "--check" && next) { checks.push(next); i += 1; continue }
    if (current === "--notify" && next) { notifyCommand = next; i += 1; continue }
    if (current === "--unit") {
      if (next === undefined) throw new Error("--unit requires <host command>")
      unitCommand = next
      i += 1
      continue
    }
    if (current === "--fresh-session-per-unit") { freshSessionPerUnit = true; continue }
    if (current === "--continuous" || current === "--infinite") {
      if (completionMode === "verified") throw new Error("--continuous/--infinite conflicts with --verified")
      completionMode = "continuous"
      continue
    }
    if (current === "--verified") {
      if (completionMode === "continuous") throw new Error("--verified conflicts with --continuous/--infinite")
      completionMode = "verified"
      continue
    }
    if (current === "--file" && next) { files.push({ file: next }); i += 1; continue }
    if (current === "--contains" && next) { files.push(parseContainsContract(next)); i += 1; continue }
    if (current === "--max-turns") { maxTurns = parseLimit(current, next, true); i += 1; continue }
    if (current === "--max-tokens") { maxTokens = parseLimit(current, next, true); i += 1; continue }
    if (current === "--max-minutes") {
      const milliseconds = parseLimit(current, next) * 60_000
      if (!Number.isFinite(milliseconds) || milliseconds > Number.MAX_SAFE_INTEGER) throw new Error("--max-minutes exceeds the supported runtime limit")
      maxRuntimeMs = milliseconds
      i += 1
      continue
    }
    if (current === "--max-cost") { maxCost = parseLimit(current, next); i += 1; continue }
    if (current.startsWith("--")) throw new Error(`unknown goal option: ${current}`)
    objective.push(current)
  }

  if (action === "budget" && (objective.length || acceptance.length || constraints.length || checks.length || files.length || completionMode !== undefined || notifyCommand !== undefined || unitCommand !== undefined || freshSessionPerUnit)) {
    throw new Error("/goal budget accepts only --max-turns, --max-tokens, --max-minutes, and --max-cost")
  }
  if ((action === "add") && (unitCommand !== undefined || freshSessionPerUnit)) {
    throw new Error("/goal add does not support per-unit session rotation; configure it on the live Goal")
  }
  if (unitCommand !== undefined && !unitCommand.trim()) {
    throw new Error("--unit requires a non-empty host command")
  }
  if (unitCommand !== undefined && !freshSessionPerUnit) {
    throw new Error("--unit requires --fresh-session-per-unit")
  }
  if (freshSessionPerUnit && unitCommand === undefined) {
    throw new Error("--fresh-session-per-unit requires --unit <host command>")
  }
  if ((unitCommand !== undefined || freshSessionPerUnit) && action !== "create" && action !== "edit") {
    throw new Error(`/goal ${action} does not support per-unit session rotation; use create or edit`)
  }

  const parsed: ParsedGoalCommand = { action, objective: objective.join(" ").trim(), acceptance, constraints, checks, files }
  if (completionMode !== undefined) parsed.completionMode = completionMode
  if (maxTurns !== undefined) parsed.maxTurns = maxTurns
  if (maxTokens !== undefined) parsed.maxTokens = maxTokens
  if (maxRuntimeMs !== undefined) parsed.maxRuntimeMs = maxRuntimeMs
  if (maxCost !== undefined) parsed.maxCost = maxCost
  if (notifyCommand !== undefined) parsed.notifyCommand = notifyCommand
  if (unitCommand !== undefined) parsed.unitCommand = unitCommand
  if (freshSessionPerUnit) parsed.freshSessionPerUnit = true
  return parsed
}
