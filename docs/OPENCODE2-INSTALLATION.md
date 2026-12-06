# Native OpenCode 2 installation and CLI migration

The documented published baseline is GoalX 1.3.50 and, optionally, Loop 0.6.10. Current main is unreleased and targets SDK 2.4.4; do not infer that the published package includes those changes. The [manual release checks](../RELEASING.md) and actual host tests remain necessary.

## Install, update and verify

On current main, the installer follows the OpenCode global configuration directory: `OPENCODE_CONFIG_DIR` takes precedence, followed by `XDG_CONFIG_HOME/opencode`, then `~/.config/opencode`. The current-main XDG correction is not a claim about the previously published package. Use the same environment as the intended host and stop competing config writers first.

For an existing V2 installation, use the package's own installer:

```sh
npx -y @bybrawe/opencode-goal@1.3.50
npx -y @bybrawe/opencode-goal@latest --version
# Update intentionally to the current published release:
npx -y @bybrawe/opencode-goal@latest
```

A minimal native registration for the pinned release is:

```json
{"plugins": ["@bybrawe/opencode-goal@1.3.50"]}
```

Merge this entry into your existing config, never replace unrelated settings. Fully restart the actual OpenCode backend, then invoke the host's native command selector:

```text
/goalx status
/goalx doctor
/goalx audit
```

The extension is **/goalx on OpenCode 2**; the built-in /goal belongs to OpenCode. On V1, this package retains the managed /goal bridge. To remove only this extension, use its own installer with `--uninstall`. Project Goal history is preserved.

## Goal installer

**Published V1 recovery (#275):** `npx -y @bybrawe/opencode-goal@1.3.50 --legacy-v1` selects the legacy dialect; verify `/goal status` on that host. The default 1.3.50 installer can otherwise write native `plugins` to a V1 config. The reporter independently confirmed the original V1 `stale_write` foreground abort fixed in 1.3.50, including a real HTTP 200 replay and 50/50 stress messages. Broader native V2 validation stays tracked in #277/#283. See [the reporter's retest](https://github.com/ByBrawe/opencode-goal/issues/275#issuecomment-6548957617).

On current main, a new configuration defaults to native `plugins` and the plugin's `/goalx` command. An existing unambiguous V1 `plugin` or V2 `plugins` configuration is preserved. If both dialects are present, select the target explicitly. This config-dialect selection is an unreleased main behavior until published. No OpenCode executable is launched to guess a dialect from PATH.

- `opencode-goal --native-v2` explicitly selects V2.
- `opencode-goal --legacy-v1` explicitly selects the V1 configuration and its
  managed `commands/goal.md` bridge.
- An explicit mode wins over `OPENCODE_GOAL_HOST_VERSION`. The environment
  variable remains an explicit target-dialect hint for older companion
  installers; it is not evidence of an installed host version. Invalid or
  unsupported values fail before install/update writes.
- Help, version, uninstall and invalid-option handling do not probe the host.

Updating a Goal package pin preserves native object options, including `false`,
nested values and additional registration fields. Conflicting object
registrations are rejected rather than silently selecting one. Multi-config
updates stage every candidate before changing the originals. Explicit uninstall
can still remove conflicting registrations without choosing their options.
User-owned `goal.md` remains unchanged in native mode. The V1
`[package, options]` tuple is converted to `{ package, options }` for V2 in
both installers; an explicit V1 update preserves the tuple. Malformed owned
tuples and conflicting duplicate options fail before writes. Unrelated
plugin registrations are not converted.

## Native semantic verifier

Native OpenCode 2 semantic verification uses a five-minute primary deadline by
default. The native plugin accepts the same Goal-specific overrides as the legacy
adapter:

```jsonc
{
  "plugins": [
    {
      "package": "@bybrawe/opencode-goal@1.3.50",
      "options": {
        "verifierTimeoutMs": 420000,
        "verifierModel": "anthropic/claude-haiku-4-5"
      }
    }
  ]
}
```

`OPENCODE_GOAL_VERIFIER_TIMEOUT_MS` and `OPENCODE_GOAL_VERIFIER_MODEL` remain
environment overrides when the corresponding plugin option is absent.

When no explicit verifier model is configured, OpenCode 2 resolves the built-in
`title` agent model and applies it to the verifier child through the public
`session.switchModel()` API. V2 normalizes legacy `small_model` into that title
agent selection, so existing small-model configuration remains the preferred
lightweight verifier model without depending on private host state. Hosts that do
not expose the public model-switch API retain their existing session-default
behavior.

A timed-out primary verification receives one bounded automatic retry of at most
60 seconds. Diagnostics report both deadlines separately. If the host publishes a
`session.execution.failed` event for the verifier child, Goal surfaces that
failure reason immediately instead of waiting for the generic verifier deadline.

## Independent Goal and Loop ownership

Loop 0.6.10 and GoalX 1.3.50 are independently installed and removed. Do not use the retired `--with-goals` or `--with-loop-goals` Loop installer options. Loop's `--without-loop-goals` alias only cleans recognized old Loop bridge files; it does not manage GoalX.

Do not run native OpenCode /goal, third-party /goalx and prompt-producing /loop as competing autonomous owners of a session. Use separate sessions. A paused or unresolved admission may still reserve a session. Uncertain ownership is not a license to start a second runner, and a shared filesystem lease does not make all host APIs atomic.

## Native controls, permissions and recovery

Invoke /goalx commands using the actual host command mechanism. A slash command quoted or printed by a model is not a privileged invocation. Ordinary foreground chat is not an owned autonomous turn and must not automatically gain completion/control tools. A narrow explicit resume message may be recognized when a Goal is paused; that is not blanket permission for arbitrary chat or active-quiet wake messages to acquire lifecycle authority.

Do not bypass the host's tool/permission policy or edit Goal JSON to manufacture a successful completion. If tools are missing after a restart ([#269](https://github.com/ByBrawe/opencode-goal/issues/269)) or after an ordinary continuation ([#271](https://github.com/ByBrawe/opencode-goal/issues/271)), inspect /goalx status, /goalx doctor and /goalx audit in the original session. Check the actual owner, pending native inbox and history. Use /goalx resume for an eligible paused Goal. If there is no safe recovery, stop the relevant host, preserve the project state and report the session/host version and diagnostics. Only start fresh in a separate session after resolving or explicitly leaving the old owner isolated. A fresh session is a historical workaround, not a guarantee of safe automatic reattachment.

Before migration or recovery, fully stop relevant writers and back up `.opencode/goals/`, `.opencode/goal-sequences/` and related project state. Never delete a live lock or manually mark a Goal completed to work around a stalled session.

If Windows Desktop lacks the native slash command but CLI TUI lists it, compare the actual Desktop-connected backend and project directory using the [read-only diagnostic guide](https://github.com/ByBrawe/opencode-loop/blob/main/docs/OPENCODE2-DESKTOP-WINDOWS.md) ([Loop #169](https://github.com/ByBrawe/opencode-loop/issues/169)). TUI sidebar registration is not evidence of Desktop/Web GUI parity.

## Native Loop daemon

The daemon selects `OPENCODE_BIN` (alias `OPENCODE_BINARY`) explicitly, or probes
`opencode` then `opencode2` for a 2.x version. V1 requires `--legacy-v1`. An explicit
binary cannot silently fall back to a different installation.

The native CLI still supports `run` and `session list`. The adapter passes
`--server` consistently to both operations, filters automatic session selection
to the current directory/worktree, rejects malformed session output, and pins
subsequent iterations to the same session. A `--` separator keeps prompt text
from becoming CLI options. No permission auto-approval flags are added.

A V2 CLI client failure or timeout stops automatic replay. The native server may
still own the admitted execution after its client exits; inspect that session
before restarting the daemon. Legacy retry behavior stays on the explicit V1
path. Pulse-check never dispatches work; unavailable CLI telemetry is reported
and it can fall back to persisted Goal timestamps.

## Verification and release scope

Historical release tests are described in [1.3.50 release notes](releases/1.3.50.md). They do not establish current main compatibility. Automated CI workflows and package test/canary entrypoints have been retired. Check the intended source with `npm run release:check` locally; that checks types, clean build and package contents, not a real host.

For each new SDK/host release, verify the exact host tag, public lifecycle, command/inbox, compaction and restart behavior, and matching OpenTUI/Solid versions. Current main declares optional OpenTUI peers >=0.8.0 <0.10; older peer support must not be inferred from 1.3.50's range. Windows Desktop, macOS, WSL, ARM64 and remote hosts still require explicit real-host evidence ([#277](https://github.com/ByBrawe/opencode-goal/issues/277), [#283](https://github.com/ByBrawe/opencode-goal/issues/283)). The original V1 stale-write incident has a published-package reporter replay; do not extrapolate that verdict to current-main V2 or the separate silent-stall report. Record the actual host/version and exact source commit for every verified result.

## Official references

Read the V2 pages, not the legacy `/docs/plugins` examples. These references
are a migration contract, not proof that every phase in this repository is done.

- [V1 plugin migration](https://opencode.ai/v2/docs/build/plugins/migrate-v1):
  entrypoints, hooks, tools, lifecycle and package exports.
- [V2 plugin API](https://opencode.ai/v2/docs/build/plugins): synchronous,
  replayable transforms; prompt admission; native hooks; events and cleanup.
- [General migration](https://opencode.ai/v2/docs/migrate-v1): keep supported
  configuration and project files; native V2 configuration is optional.
- [Plugin configuration and management](https://opencode.ai/v2/docs/plugins):
  native registrations, CLI plugin management and reload behavior.
- [Pinned 2.0.18 CLI contract](https://github.com/anomalyco/opencode/blob/v2.0.18/packages/cli/src/commands/commands.ts)
  and [session list projection](https://github.com/anomalyco/opencode/blob/v2.0.18/packages/cli/src/commands/handlers/session/list.ts):
  `run`, `session list`, `--server`, and worktree-aware session filtering.

The official guide says V1 and V2 now share the `opencode` command. Do not infer
an API generation from a filename; the daemon probes the selected executable.
Documentation/search caches can show earlier beta examples. Validate API fields
against the exact host tag and a real-host canary before adopting them.
