#!/usr/bin/env node
import { spawnSync } from "node:child_process"
import { parseJsonc } from "./install-jsonc.js"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { readInstallerConfig, readOptionalInstallerConfig, assertInstallerConfigUnchanged, writeInstallerConfig, type InstallerConfigSnapshot } from "./installer-config-io.js"
import { homedir, tmpdir } from "node:os"
import { dirname, join } from "node:path"
import process from "node:process"
import { fileURLToPath } from "node:url"

const packageName = "@bybrawe/opencode-goal"
const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const packageJSON = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")) as { version?: unknown }
if (typeof packageJSON.version !== "string" || !packageJSON.version.trim()) throw new Error("package version is missing")
const packageVersion = packageJSON.version
const packageSpec = `${packageName}@${packageVersion}`
const configDir = process.env.OPENCODE_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode")
const configCandidates = ["opencode.json", "opencode.jsonc", "config.json", "config.jsonc"]
const commandDir = join(configDir, "commands")
const goalCommandPath = join(commandDir, "goal.md")
const managedCommandMarker = "<!-- managed-by:@bybrawe/opencode-goal -->"
const legacyInstaller = join(dirname(fileURLToPath(import.meta.url)), "install-legacy.js")
const rawInstallerArgs = process.argv.slice(2)
const installerArgs = rawInstallerArgs.filter((arg) => !["--native-v2", "--legacy-v1"].includes(arg))

// Existing config keys are a dialect hint, not a claim about the running
// host version. Preserve an unambiguous existing dialect; never execute
// whichever host happens to win PATH lookup. New configs default to V2.
async function installTargetMajor(existing: string[]): Promise<1 | 2> {
  if (rawInstallerArgs.includes("--native-v2") && rawInstallerArgs.includes("--legacy-v1")) {
    throw new Error("Use either --native-v2 or --legacy-v1, not both.")
  }
  if (rawInstallerArgs.includes("--legacy-v1")) return 1
  if (rawInstallerArgs.includes("--native-v2")) return 2
  const target = String(process.env.OPENCODE_GOAL_HOST_VERSION ?? "").trim()
  if (target) {
    const match = target.match(/^(?:opencode(?:2)?\s+v?)?v?([12])(?:\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)?$/)
    if (!match) throw new Error("Invalid OPENCODE_GOAL_HOST_VERSION; choose --native-v2 or --legacy-v1 explicitly.")
    return match[1] === "1" ? 1 : 2
  }
  let legacy = false
  let native = false
  for (const name of existing) {
    const config = parseJsonc((await readInstallerConfig(join(configDir, name))).source)
    for (const key of ["plugin", "plugins"] as const) {
      if (!Object.prototype.hasOwnProperty.call(config, key)) continue
      if (!Array.isArray(config[key])) throw new Error(`Invalid '${key}' array in ${name}; no configuration was changed.`)
      if (key === "plugin") legacy = true
      else native = true
    }
  }
  if (legacy && native) throw new Error("Existing configs contain both plugin and plugins keys. Choose --native-v2 or --legacy-v1 explicitly before migrating registrations.")
  if (legacy) {
    console.log("Existing V1 config dialect detected; preserving plugin and /goal bridge. Use --native-v2 to migrate explicitly.")
    return 1
  }
  return 2
}

let targetMajor: 1 | 2 = 2
let nativeGoalCommandMode = true

function runLegacy(targetConfigDir: string, args = installerArgs, inherit = true) {
  const result = spawnSync(process.execPath, [legacyInstaller, ...args], {
    // Resolve relative config overrides in the caller's working directory.
    // The child locates its own package via import.meta.url.
    cwd: process.cwd(),
    env: {
      ...process.env,
      OPENCODE_CONFIG_DIR: targetConfigDir,
      OPENCODE_GOAL_NATIVE_COMMANDS: nativeGoalCommandMode ? "1" : "0",
    },
    encoding: "utf8",
    stdio: inherit ? "inherit" : "pipe",
  })
  if (result.error) throw result.error
  return result
}

async function fileExists(target: string): Promise<boolean> {
  return (await readOptionalInstallerConfig(target)) !== undefined
}

function assertStageSuccess(result: ReturnType<typeof runLegacy>, source: string): void {
  if (result.status === 0) return
  const details = [String(result.stdout ?? ""), String(result.stderr ?? "")].filter(Boolean).join("\n")
  throw new Error(`OpenCode Goals could not safely update ${source}. No config files were changed.\n${details}`)
}

async function stageConfig(name: string): Promise<{ target: string; content: string; snapshot: InstallerConfigSnapshot; commandContent?: string }> {
  const stageDir = await mkdtemp(join(tmpdir(), "opencode-goal-config-stage-"))
  try {
    const source = join(configDir, name)
    const staged = join(stageDir, name)
    const snapshot = await readInstallerConfig(source)
    await writeFile(staged, snapshot.source, { encoding: "utf8", flag: "wx", mode: 0o600 })

    // First pass performs the semantic install/update. A second pass reaches the
    // legacy formatter's fixed point when it had to add a new plugin property,
    // so the first real multi-config install is already byte-idempotent.
    assertStageSuccess(runLegacy(stageDir, [], false), source)
    assertStageSuccess(runLegacy(stageDir, [], false), source)

    return {
      target: source,
      snapshot,
      content: await readFile(staged, "utf8"),
      ...(!nativeGoalCommandMode
        ? { commandContent: await readFile(join(stageDir, "commands", "goal.md"), "utf8") }
        : {}),
    }
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function installAcrossExistingConfigs(existing: string[]): Promise<void> {
  const commandSnapshot = await readOptionalInstallerConfig(goalCommandPath)
  if (!nativeGoalCommandMode && commandSnapshot && !commandSnapshot.source.includes(managedCommandMarker)) {
    throw new Error(`Refusing to overwrite user-owned OpenCode command: ${goalCommandPath}`)
  }

  const plans = [] as Array<{ target: string; content: string; snapshot: InstallerConfigSnapshot; commandContent?: string }>
  for (const name of existing) plans.push(await stageConfig(name))

  for (const plan of plans) {
    parseJsonc(plan.content)
    await assertInstallerConfigUnchanged(plan.target, plan.snapshot)
  }
  await assertInstallerConfigUnchanged(goalCommandPath, commandSnapshot)
  for (const plan of plans) {
    if (plan.content !== plan.snapshot.source) await writeInstallerConfig(plan.target, plan.content, plan.snapshot)
  }

  if (nativeGoalCommandMode) {
    if (commandSnapshot?.source.includes(managedCommandMarker)) {
      await assertInstallerConfigUnchanged(goalCommandPath, commandSnapshot)
      await rm(goalCommandPath, { force: true })
    }
  } else {
    const commandContent = plans[0]?.commandContent
    if (!commandContent) throw new Error("staged managed /goal command content is missing")
    await mkdir(commandDir, { recursive: true })
    if (commandContent !== commandSnapshot?.source) await writeInstallerConfig(goalCommandPath, commandContent, commandSnapshot)
  }

  const pluginDir = join(configDir, "plugins")
  for (const localName of ["opencode-goal.ts", "opencode-goal.js"]) {
    await rm(join(pluginDir, localName), { force: true })
  }

  console.log(`Installed/updated OpenCode Goals ${packageVersion} across ${plans.length} OpenCode config files.`)
  for (const plan of plans) console.log(`- ${plan.target}`)
  console.log(`Pinned plugin spec: ${packageSpec}`)
  console.log(nativeGoalCommandMode
    ? `OpenCode ${targetMajor}.x selected; using the plugin-native /goalx command alongside built-in /goal; legacy managed bridge removed: ${goalCommandPath}`
    : `Installed managed /goal command: ${goalCommandPath}`)
  console.log(nativeGoalCommandMode
    ? "Fully restart OpenCode, type /goalx, then verify with: /goalx status. Native /goal remains separate."
    : "Fully restart OpenCode, type /goal, then verify with: /goal status")
}

async function main() {
  // Help/version/uninstall/unknown-option behavior remains owned by the battle-tested
  // legacy installer. Multi-config staging is needed only for normal install/update.
  if (installerArgs.length > 0) {
    const result = runLegacy(configDir)
    process.exitCode = result.status ?? 1
    return
  }

  const existing: string[] = []
  for (const name of configCandidates) {
    if (await fileExists(join(configDir, name))) existing.push(name)
  }

  targetMajor = await installTargetMajor(existing)
  nativeGoalCommandMode = targetMajor === 2
  await mkdir(configDir, { recursive: true })

  // With zero or one config file, preserve the original installer path exactly.
  if (existing.length <= 1) {
    const result = runLegacy(configDir, [])
    process.exitCode = result.status ?? 1
    return
  }

  // OpenCode may load more than one global config filename. Stage every rewrite
  // first, then commit them together so a later config cannot shadow the Goal pin.
  await installAcrossExistingConfigs(existing)
}

main().catch((error) => {
  console.error(error?.stack || error)
  process.exitCode = 1
})
