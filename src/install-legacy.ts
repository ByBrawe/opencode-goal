#!/usr/bin/env node
import { isDeepStrictEqual } from "node:util"
import { parseJsonc } from "./install-jsonc.js"
import { mkdir, readFile, rm } from "node:fs/promises"
import { readInstallerConfig, readOptionalInstallerConfig, assertInstallerConfigUnchanged, writeInstallerConfig, type InstallerConfigSnapshot } from "./installer-config-io.js"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const packageName = "@bybrawe/opencode-goal"
const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const packageJSON = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) as { version?: unknown }
if (typeof packageJSON.version !== "string" || !packageJSON.version.trim()) throw new Error("package version is missing")
const packageVersion = packageJSON.version
const packageSpec = `${packageName}@${packageVersion}`
const configDir = process.env.OPENCODE_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode")
const commandDir = join(configDir, "commands")
const goalCommandPath = join(commandDir, "goal.md")
const managedCommandMarker = "<!-- managed-by:@bybrawe/opencode-goal -->"
const goalCommandContent = `---\ndescription: Set or manage a persistent evidence-verified goal\n---\n\n${managedCommandMarker}\nOpenCode Goals command bridge. The OpenCode Goals plugin should intercept this command before model execution.\nIf this text reaches the model, do not perform the requested work. Tell the user the OpenCode Goals plugin did not load, then ask them to reinstall/update with npx -y @bybrawe/opencode-goal@latest and fully restart OpenCode.\n\nRequested /goal arguments:\n$ARGUMENTS\n`
const configCandidates = ["opencode.json", "opencode.jsonc", "config.json", "config.jsonc"]
// OpenCode may also load an explicit file outside OPENCODE_CONFIG_DIR.
// Uninstall inspects that file without searching or mutating unrelated projects.
const uninstallCandidates = (): string[] => [...new Set([
  ...configCandidates.map((name) => join(configDir, name)),
  ...(process.env.OPENCODE_CONFIG?.trim() ? [resolve(process.env.OPENCODE_CONFIG.trim())] : []),
])]
const installerArgs = process.argv.slice(2)
const nativeGoalCommandMode = process.env.OPENCODE_GOAL_NATIVE_COMMANDS === "1"
const uninstallRequested = installerArgs.length === 1 && ["--uninstall", "uninstall", "--remove"].includes(installerArgs[0] ?? "")

if (installerArgs.includes("--help") || installerArgs.includes("-h")) {
  console.log(`OpenCode Goals installer/updater\n\nUsage:\n  opencode-goal\n  npx -y @bybrawe/opencode-goal@latest\n  npx -y @bybrawe/opencode-goal@latest --uninstall\n\nInstall/update adds ${packageName} to the global OpenCode config, pins the exact package version,\nand preserves an unambiguous existing plugin/plugins dialect (new configs default to V2).\nUse --legacy-v1 for V1 and its managed commands/goal.md bridge, or --native-v2 for /goalx and an intentional V2 migration.\nMixed dialects require an explicit selection. OPENCODE_GOAL_HOST_VERSION may also select the host major.\nNo host executable is launched to select the config dialect.\nUninstall removes OpenCode Goals package/local plugin registrations and the managed /goal command\nbut preserves project Goal state and any user-owned goal.md file.\n\nSet OPENCODE_CONFIG_DIR to target a non-default OpenCode config directory.`)
  process.exit(0)
}

if (installerArgs.includes("--version") || installerArgs.includes("-v")) {
  console.log(packageVersion)
  process.exit(0)
}

if (installerArgs.length && !uninstallRequested) {
  console.error(`Unknown installer option: ${installerArgs[0]}`)
  process.exit(2)
}

function skipTrivia(source: string, start: number): number {
  let index = start
  while (index < source.length) {
    const char = source[index] ?? ""
    const next = source[index + 1] ?? ""
    if (/\s/.test(char)) {
      index += 1
      continue
    }
    if (char === "/" && next === "/") {
      index += 2
      while (index < source.length && source[index] !== "\n" && source[index] !== "\r") index += 1
      continue
    }
    if (char === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2)
      if (end < 0) throw new Error("unterminated block comment in OpenCode config")
      index = end + 2
      continue
    }
    break
  }
  return index
}

function readJsonString(source: string, start: number): { value: string; end: number } {
  if (source[start] !== '"') throw new Error("expected JSON string")
  let escaped = false
  for (let index = start + 1; index < source.length; index += 1) {
    const char = source[index] ?? ""
    if (escaped) {
      escaped = false
      continue
    }
    if (char === "\\") {
      escaped = true
      continue
    }
    if (char === '"') {
      const end = index + 1
      return { value: JSON.parse(source.slice(start, end)) as string, end }
    }
  }
  throw new Error("unterminated JSON string in OpenCode config")
}

function skipJsonValue(source: string, start: number): number {
  const valueStart = skipTrivia(source, start)
  const first = source[valueStart]
  if (first === '"') return readJsonString(source, valueStart).end
  if (first === "{" || first === "[") {
    const stack: string[] = []
    let quoted = false
    let escaped = false
    let lineComment = false
    let blockComment = false
    for (let index = valueStart; index < source.length; index += 1) {
      const char = source[index] ?? ""
      const next = source[index + 1] ?? ""
      if (lineComment) {
        if (char === "\n" || char === "\r") lineComment = false
        continue
      }
      if (blockComment) {
        if (char === "*" && next === "/") {
          blockComment = false
          index += 1
        }
        continue
      }
      if (quoted) {
        if (escaped) escaped = false
        else if (char === "\\") escaped = true
        else if (char === '"') quoted = false
        continue
      }
      if (char === '"') {
        quoted = true
        continue
      }
      if (char === "/" && next === "/") {
        lineComment = true
        index += 1
        continue
      }
      if (char === "/" && next === "*") {
        blockComment = true
        index += 1
        continue
      }
      if (char === "{" || char === "[") stack.push(char)
      else if (char === "}" || char === "]") {
        const expected = char === "}" ? "{" : "["
        if (stack.at(-1) !== expected) throw new Error("mismatched JSON delimiters in OpenCode config")
        stack.pop()
        if (!stack.length) return index + 1
      }
    }
    throw new Error("unterminated JSON value in OpenCode config")
  }

  let index = valueStart
  while (index < source.length) {
    const char = source[index] ?? ""
    if (char === "," || char === "}" || char === "]") return index
    index += 1
  }
  return index
}

type RootPropertyScan = {
  property?: { valueStart: number; valueEnd: number; indent: string }
  rootClose: number
  firstIndent?: string
  lastValueEnd?: number
  lastHadComma: boolean
}

function scanRootProperty(source: string, propertyName: string): RootPropertyScan {
  let index = skipTrivia(source, 0)
  if (source[index] !== "{") throw new Error("OpenCode config must contain one root object")
  index += 1
  let firstIndent: string | undefined
  let lastValueEnd: number | undefined
  let lastHadComma = false

  while (true) {
    index = skipTrivia(source, index)
    if (source[index] === "}") {
      return {
        rootClose: index,
        lastHadComma,
        ...(firstIndent !== undefined ? { firstIndent } : {}),
        ...(lastValueEnd !== undefined ? { lastValueEnd } : {}),
      }
    }
    const keyStart = index
    const key = readJsonString(source, keyStart)
    const lineStart = Math.max(source.lastIndexOf("\n", keyStart - 1), source.lastIndexOf("\r", keyStart - 1)) + 1
    const indent = source.slice(lineStart, keyStart).match(/^[\t ]*/)?.[0] ?? "  "
    if (firstIndent === undefined) firstIndent = indent

    index = skipTrivia(source, key.end)
    if (source[index] !== ":") throw new Error(`expected ':' after config property ${key.value}`)
    const valueStart = skipTrivia(source, index + 1)
    const valueEnd = skipJsonValue(source, valueStart)
    lastValueEnd = valueEnd
    const afterValue = skipTrivia(source, valueEnd)
    const hadComma = source[afterValue] === ","
    lastHadComma = hadComma

    if (key.value === propertyName) {
      return {
        property: { valueStart, valueEnd, indent },
        rootClose: findRootClose(source, hadComma ? afterValue + 1 : afterValue),
        lastHadComma,
        ...(firstIndent !== undefined ? { firstIndent } : {}),
        ...(lastValueEnd !== undefined ? { lastValueEnd } : {}),
      }
    }

    if (hadComma) {
      index = afterValue + 1
      continue
    }
    if (source[afterValue] === "}") {
      return {
        rootClose: afterValue,
        lastHadComma: false,
        ...(firstIndent !== undefined ? { firstIndent } : {}),
        ...(lastValueEnd !== undefined ? { lastValueEnd } : {}),
      }
    }
    throw new Error(`expected ',' or '}' after config property ${key.value}`)
  }
}

function findRootClose(source: string, start: number): number {
  let index = start
  while (true) {
    index = skipTrivia(source, index)
    if (source[index] === "}") return index
    const key = readJsonString(source, index)
    index = skipTrivia(source, key.end)
    if (source[index] !== ":") throw new Error(`expected ':' after config property ${key.value}`)
    const valueEnd = skipJsonValue(source, index + 1)
    const afterValue = skipTrivia(source, valueEnd)
    if (source[afterValue] === ",") index = afterValue + 1
    else if (source[afterValue] === "}") return afterValue
    else throw new Error(`expected ',' or '}' after config property ${key.value}`)
  }
}

function removeRootProperty(source: string, propertyName: string): { content: string; changed: boolean } {
  let index = skipTrivia(source, 0)
  if (source[index] !== "{") throw new Error("OpenCode config must contain one root object")
  index += 1
  let previousComma: number | undefined

  while (true) {
    index = skipTrivia(source, index)
    if (source[index] === "}") return { content: source, changed: false }

    const keyStart = index
    const key = readJsonString(source, keyStart)
    index = skipTrivia(source, key.end)
    if (source[index] !== ":") throw new Error(`expected ':' after config property ${key.value}`)
    const valueStart = skipTrivia(source, index + 1)
    const valueEnd = skipJsonValue(source, valueStart)
    const afterValue = skipTrivia(source, valueEnd)
    const hadComma = source[afterValue] === ","

    if (key.value === propertyName) {
      if (hadComma) {
        return {
          content: `${source.slice(0, keyStart)}${source.slice(afterValue + 1)}`,
          changed: true,
        }
      }
      if (previousComma !== undefined) {
        return {
          content: `${source.slice(0, previousComma)}${source.slice(valueEnd)}`,
          changed: true,
        }
      }
      return {
        content: `${source.slice(0, keyStart)}${source.slice(valueEnd)}`,
        changed: true,
      }
    }

    if (hadComma) {
      previousComma = afterValue
      index = afterValue + 1
      continue
    }
    if (source[afterValue] === "}") return { content: source, changed: false }
    throw new Error(`expected ',' or '}' after config property ${key.value}`)
  }
}

function configuredPluginSpec(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim()
  if (Array.isArray(value)) return typeof value[0] === "string" ? value[0].trim() : undefined
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const spec = (value as { package?: unknown }).package
  return typeof spec === "string" ? spec.trim() : undefined
}

function isPackageSpec(value: unknown): boolean {
  // A native disabled registration still belongs to this package. An explicit
  // install/update enables and pins it; uninstall removes either form.
  const spec = configuredPluginSpec(value)?.replace(/^-/, "")
  return Boolean(spec && (spec === packageName || spec.startsWith(`${packageName}@`)))
}

function isKnownLocalGoalSpec(value: unknown): boolean {
  const spec = configuredPluginSpec(value)
  if (!spec) return false
  const normalized = spec.replaceAll("\\", "/")
  return normalized === "./plugins/opencode-goal.ts"
    || normalized === "./plugins/opencode-goal.js"
    || normalized.endsWith("/plugins/opencode-goal.ts")
    || normalized.endsWith("/plugins/opencode-goal.js")
}

function formatPluginArray(values: unknown[], indent: string, eol: string): string {
  if (!values.length) return "[]"
  const childIndent = `${indent}  `
  return `[${eol}${values.map((value) => `${childIndent}${JSON.stringify(value)}`).join(`,${eol}`)}${eol}${indent}]`
}

function rewritePluginArrayProperty(
  source: string,
  key: "plugin" | "plugins",
  values: unknown[],
  createIfMissing: boolean,
): { content: string; changed: boolean } {
  const scan = scanRootProperty(source, key)
  const eol = source.includes("\r\n") ? "\r\n" : "\n"

  if (scan.property) {
    const replacement = formatPluginArray(values, scan.property.indent, eol)
    const content = `${source.slice(0, scan.property.valueStart)}${replacement}${source.slice(scan.property.valueEnd)}`
    return { content, changed: content !== source }
  }
  if (!createIfMissing) return { content: source, changed: false }

  const propertyIndent = scan.firstIndent || "  "
  const lineStart = Math.max(source.lastIndexOf("\n", scan.rootClose - 1), source.lastIndexOf("\r", scan.rootClose - 1)) + 1
  const closeIndentOnly = /^[\t ]*$/.test(source.slice(lineStart, scan.rootClose))
  const insertionPoint = closeIndentOnly ? lineStart : scan.rootClose
  let content = source
  let adjustedInsertion = insertionPoint
  if (scan.lastValueEnd !== undefined && !scan.lastHadComma) {
    content = `${content.slice(0, scan.lastValueEnd)},${content.slice(scan.lastValueEnd)}`
    if (scan.lastValueEnd <= adjustedInsertion) adjustedInsertion += 1
  }
  const needsLineBreak = adjustedInsertion > 0 && !content.slice(0, adjustedInsertion).endsWith("\n") && !content.slice(0, adjustedInsertion).endsWith("\r")
  const rendered = formatPluginArray(values, propertyIndent, eol)
  const insertion = `${needsLineBreak ? eol : ""}${propertyIndent}${JSON.stringify(key)}: ${rendered}${eol}`
  content = `${content.slice(0, adjustedInsertion)}${insertion}${content.slice(adjustedInsertion)}`
  return { content, changed: content !== source }
}

function pluginArray(config: Record<string, unknown>, key: "plugin" | "plugins"): unknown[] | undefined {
  const value = config[key]
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw new Error(`OpenCode config '${key}' must be an array`)
  return value
}

function withoutGoalPlugins(values: unknown[] = []): unknown[] {
  return values.filter((value) => !isPackageSpec(value) && !isKnownLocalGoalSpec(value))
}

function migrateLegacyPluginEntry(value: unknown): unknown | undefined {
  // OpenCode 2.0.21 normalizes legacy plugin strings unchanged and legacy
  // [package, options] tuples into native { package, options } entries before
  // merging them ahead of the native plugins list. Persist the same canonical
  // representation so users do not accumulate parallel plugin/plugins blocks.
  if (typeof value === "string") return value
  if (Array.isArray(value)) {
    if (value.length !== 2 || typeof value[0] !== "string" || !value[1] || typeof value[1] !== "object" || Array.isArray(value[1])) {
      return undefined
    }
    return { package: value[0], options: value[1] }
  }
  if (value && typeof value === "object" && !Array.isArray(value) && typeof (value as { package?: unknown }).package === "string") {
    return value
  }
  return undefined
}


function rewritePluginConfig(source: string, mode: "install" | "uninstall"): { content: string; changed: boolean } {
  const targetKey: "plugin" | "plugins" = nativeGoalCommandMode ? "plugins" : "plugin"
  const legacyKey: "plugin" | "plugins" = nativeGoalCommandMode ? "plugin" : "plugins"

  const initial = parseJsonc(source) as Record<string, unknown>
  const initialTarget = pluginArray(initial, targetKey)
  const initialLegacy = pluginArray(initial, legacyKey)

  // A version update may not erase native options (including explicit false)
  // or silently choose between conflicting duplicate object registrations.
  // Validate before rewriting either property. Uninstall needs no winner.
  let pinned: unknown = packageSpec
  if (mode === "install") {
    const objects = [...(initialTarget ?? []), ...(initialLegacy ?? [])]
      .filter((entry) => isPackageSpec(entry) || isKnownLocalGoalSpec(entry))
      .map((entry) => {
        if (!Array.isArray(entry)) return entry
        if (entry.length !== 2 || !entry[1] || typeof entry[1] !== "object" || Array.isArray(entry[1])) {
          throw new Error("Invalid Goal package/options tuple; no configuration was changed")
        }
        return { package: entry[0], options: entry[1] }
      })
      .filter((entry): entry is Record<string, unknown> => Boolean(entry && typeof entry === "object" && !Array.isArray(entry)))
    const optionsOf = (entry: Record<string, unknown>) => {
      const { package: _package, ...options } = entry
      return options
    }
    const configured = objects.filter((entry) => Object.keys(optionsOf(entry)).length > 0)
    const preferred = configured[0]
    if (preferred) {
      if (configured.some((entry) => !isDeepStrictEqual(optionsOf(entry), optionsOf(preferred)))) {
        throw new Error("Conflicting Goal object registrations; reconcile their options before updating")
      }
      const legacyTuple = [...(initialTarget ?? []), ...(initialLegacy ?? [])].some((entry) =>
        Array.isArray(entry) && (isPackageSpec(entry) || isKnownLocalGoalSpec(entry)) && isDeepStrictEqual(entry[1], preferred.options))
      pinned = !nativeGoalCommandMode && legacyTuple
        ? [packageSpec, preferred.options]
        : { ...preferred, package: packageSpec }
    }
  }

  // Remove Goal-owned registrations from the inactive config dialect first.
  // On native V2 install, also persist OpenCode 2.0.21's own compatibility
  // normalization: valid legacy plugin entries become native plugins entries
  // in the same order. Invalid/unrecognized legacy values are left untouched.
  let content = source
  let changed = false
  const migratedLegacy: unknown[] = []
  if (initialLegacy) {
    const cleanedLegacy = withoutGoalPlugins(initialLegacy)
    if (nativeGoalCommandMode && mode === "install") {
      const retainedLegacy: unknown[] = []
      for (const entry of cleanedLegacy) {
        const migrated = migrateLegacyPluginEntry(entry)
        if (migrated === undefined) retainedLegacy.push(entry)
        else migratedLegacy.push(migrated)
      }
      if (retainedLegacy.length !== initialLegacy.length) {
        const updated = retainedLegacy.length
          ? rewritePluginArrayProperty(content, legacyKey, retainedLegacy, false)
          : removeRootProperty(content, legacyKey)
        content = updated.content
        changed ||= updated.changed
      }
    } else if (cleanedLegacy.length !== initialLegacy.length) {
      const updated = rewritePluginArrayProperty(content, legacyKey, cleanedLegacy, false)
      content = updated.content
      changed ||= updated.changed
    }
  }

  // Re-parse after the first property rewrite so root offsets are current.
  const current = parseJsonc(content) as Record<string, unknown>
  const currentTarget = pluginArray(current, targetKey) ?? []
  const cleanedTarget = withoutGoalPlugins(currentTarget)
  const nextTarget = mode === "install" ? [...migratedLegacy, ...cleanedTarget, pinned] : cleanedTarget
  // Preserve the original JSONC bytes when no target array change is needed.
  if (isDeepStrictEqual(currentTarget, nextTarget)) return { content, changed }
  const shouldCreateTarget = mode === "install"
  const updatedTarget = rewritePluginArrayProperty(content, targetKey, nextTarget, shouldCreateTarget)
  content = updatedTarget.content
  changed ||= updatedTarget.changed

  return { content, changed }
}

async function installManagedGoalCommand(snapshot: InstallerConfigSnapshot | undefined): Promise<void> {
  await assertInstallerConfigUnchanged(goalCommandPath, snapshot)
  if (nativeGoalCommandMode) {
    if (snapshot?.source.includes(managedCommandMarker)) await rm(goalCommandPath, { force: true })
    return
  }
  if (snapshot && !snapshot.source.includes(managedCommandMarker)) throw new Error(`Refusing to overwrite user-owned OpenCode command: ${goalCommandPath}`)
  await mkdir(commandDir, { recursive: true })
  if (snapshot?.source !== goalCommandContent) await writeInstallerConfig(goalCommandPath, goalCommandContent, snapshot)
}

async function removeManagedGoalCommand(snapshot: InstallerConfigSnapshot | undefined): Promise<boolean> {
  if (!snapshot) return false
  if (!snapshot.source.includes(managedCommandMarker)) {
    console.warn(`Preserved user-owned OpenCode command: ${goalCommandPath}`)
    return false
  }
  await assertInstallerConfigUnchanged(goalCommandPath, snapshot)
  await rm(goalCommandPath, { force: true })
  return true
}

async function removeLegacyLocalCopies(): Promise<void> {
  const pluginDir = join(configDir, "plugins")
  for (const localName of ["opencode-goal.ts", "opencode-goal.js"]) {
    await rm(join(pluginDir, localName), { force: true })
  }
}

async function uninstall(): Promise<void> {
  const plans: Array<{ target: string; content: string; changed: boolean; snapshot: InstallerConfigSnapshot }> = []
  const commandSnapshot = await readOptionalInstallerConfig(goalCommandPath)
  for (const target of uninstallCandidates()) {
    const snapshot = await readOptionalInstallerConfig(target)
    if (!snapshot) continue
    const updated = rewritePluginConfig(snapshot.source, "uninstall")
    parseJsonc(updated.content)
    plans.push({ target, snapshot, ...updated })
  }

  for (const plan of plans) await assertInstallerConfigUnchanged(plan.target, plan.snapshot)
  await assertInstallerConfigUnchanged(goalCommandPath, commandSnapshot)
  for (const plan of plans) {
    if (plan.changed) await writeInstallerConfig(plan.target, plan.content, plan.snapshot)
  }
  await removeLegacyLocalCopies()
  const removedCommand = await removeManagedGoalCommand(commandSnapshot)

  const changedCount = plans.filter((plan) => plan.changed).length
  console.log(changedCount > 0
    ? `Removed OpenCode Goals registrations from ${changedCount} OpenCode config file(s).`
    : `OpenCode Goals was not registered in the inspected OpenCode config files (${configDir}${process.env.OPENCODE_CONFIG ? `, override: ${resolve(process.env.OPENCODE_CONFIG)}` : ""}).`)
  console.log(`Checked ${uninstallCandidates().length} candidate config path(s). Project-local or other host configs are not modified.`)
  console.log("Removed known local opencode-goal.ts/js plugin copies when present.")
  console.log(removedCommand ? `Removed managed /goal command: ${goalCommandPath}` : "No managed /goal command needed removal.")
  console.log("Project Goal state under .opencode/goals, .opencode/goal-sequences, and .opencode/goal-locks is preserved.")
  console.log("Restart OpenCode to finish unloading the plugin.")
}

async function installOrUpdate(): Promise<void> {
  await mkdir(configDir, { recursive: true })
  const commandSnapshot = await readOptionalInstallerConfig(goalCommandPath)
  if (!nativeGoalCommandMode && commandSnapshot && !commandSnapshot.source.includes(managedCommandMarker)) {
    throw new Error(`Refusing to overwrite user-owned OpenCode command: ${goalCommandPath}`)
  }

  let target: string | undefined
  let snapshot: InstallerConfigSnapshot | undefined
  for (const name of configCandidates) {
    const candidate = join(configDir, name)
    snapshot = await readOptionalInstallerConfig(candidate)
    if (snapshot) {
      target = candidate
      break
    }
  }
  await assertInstallerConfigUnchanged(goalCommandPath, commandSnapshot)

  if (!target) {
    target = join(configDir, "opencode.json")
    const initial = `${JSON.stringify({ $schema: "https://opencode.ai/config.json", [nativeGoalCommandMode ? "plugins" : "plugin"]: [packageSpec] }, null, 2)}\n`
    await writeInstallerConfig(target, initial, undefined)
    console.log(`Installed OpenCode Goals ${packageVersion} in ${target}`)
  } else {
    if (!snapshot) throw new Error("Missing inspected configuration snapshot")
    const updated = rewritePluginConfig(snapshot.source, "install")
    parseJsonc(updated.content)
    if (updated.changed) await writeInstallerConfig(target, updated.content, snapshot)
    else await assertInstallerConfigUnchanged(target, snapshot)
    console.log(`${updated.changed ? "Installed/updated" : "Already configured"} OpenCode Goals ${packageVersion} in ${target}`)
  }

  await installManagedGoalCommand(commandSnapshot)
  await removeLegacyLocalCopies()
  console.log(`Pinned plugin spec: ${packageSpec}`)
  console.log(nativeGoalCommandMode
    ? `Using plugin-native /goalx command; built-in /goal stays untouched; legacy managed command bridge is not installed: ${goalCommandPath}`
    : `Installed managed /goal command: ${goalCommandPath}`)
  console.log(nativeGoalCommandMode
    ? "Fully restart OpenCode, type /goalx, then verify with: /goalx status. Native /goal remains separate."
    : "Fully restart OpenCode, type /goal, then verify with: /goal status")
}

if (uninstallRequested) await uninstall()
else await installOrUpdate()
