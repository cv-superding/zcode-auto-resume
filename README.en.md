<p align="center">
  <picture><img src="docs/banner.svg" alt="zcode-auto-resume" width="100%"></picture>
</p>

<h2 align="center">zcode-auto-resume</h2>

<p align="center"><em>Upstream noise no longer stops the turn: request-level retries (up to 10) plus Stop and child fallbacks, with an exact revert path.</em></p>

<p align="center"><a href="README.md">中文</a> · <a href="README.en.md">English</a></p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-65a30d" alt="MIT"></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A518-339933?logo=nodedotjs&logoColor=fff" alt="Node >=18">
  <img src="https://img.shields.io/badge/dependencies-zero-0891b2" alt="No third-party runtime dependencies">
  <img src="https://img.shields.io/badge/hooks-5%20events-d97706" alt="Five hook events">
  <a href="https://github.com/cv-superding/zcode-auto-resume/pulls"><img src="https://img.shields.io/badge/PRs-welcome-23a582" alt="PRs welcome"></a>
</p>

For interruptions such as “system busy”, rate limits and request timeouts, this plugin attempts recovery **when ZCode actually runs a supported hook**. It also tracks a separate retry budget for visible child-task failures.

**Two important distinctions:**

- **Stop path:** classifies transient-error text, truncated output or an empty response received when the turn ends, then asks the model to continue after backoff.
- **Request layer (the important one):** `scripts/patch-always-retry.mjs` wraps the client retry decision with a forced-retry branch. Upstream noise (`loop detected`, `request looped back`, `Upstream request failed`, unknown 4xx business codes, protocol errors) keeps retrying **up to 10 times** with **5 / 10 / 15 / ... / 50 second** waits, always on the same provider, model and account. Main and subagents share the request path, so both benefit. A byte-exact backup is kept for `revert`.
- **Child-task path:** recognizes failures surfaced by Agent / Task / SendMessage hooks, waits **5 / 10 / 15 / ... / 50 seconds by default, for up to ten retries excluding the initial call**, then injects context asking the parent model to continue the same task. **The plugin waits and emits an instruction; it does not natively resubmit the tool call.**

Installing the plugin itself writes nothing to `zcode.cjs` / `app.asar`. The optional request-layer patch does: it only wraps the retry decision and the backoff computation, keeps a hash-verified backup, and never installs a proxy, changes endpoints or tool inputs. Apply it with `node scripts/patch-always-retry.mjs apply` and restart ZCode; `revert` restores the original bytes. A `turn.failed` that bypasses hooks may still require a manual “continue”.

## Contents

- [Features and limits](#features-and-limits)
- [Install and update](#install-and-update)
- [Control commands](#control-commands)
- [Child-agent retry protocol](#child-agent-retry-protocol)
- [Configuration](#configuration)
- [State, privacy and concurrency](#state-privacy-and-concurrency)
- [Troubleshooting](#troubleshooting)
- [Development and verification](#development-and-verification)
- [Request-layer patch and historical scripts](#request-layer-patch-and-historical-scripts)

## Features and limits

### Stop: recovery from turn-ending content

This path applies only when **Stop actually runs and receives recognizable content**:

| Situation | Behavior |
| --- | --- |
| System busy, 429, 5xx or overloaded text | Request continuation after adaptive backoff |
| Timeout, network error or dropped connection text | Request continuation when classified as transient |
| Truncated reply, e.g. unclosed code fence or dangling ending | Inject “continue without repeating” instructions |
| Empty reply | Inject a recovery instruction |
| Matching permanent errors such as authentication, balance, model-not-found or context overflow | Do not continue |
| Normal response | No intervention; existing counters may reset |

Default Stop backoff is 10 → 20 → 40 → 60 seconds, capped at 60 seconds. The plugin-side attempt cap defaults to 8 and also has repeated-error, long-message coverage and false-positive guards. **The client enforces its own consecutive Stop-block limit; the plugin setting does not guarantee the client will run that many turns.**

<p align="center"><img src="docs/demo.png" alt="Illustrated UI with log excerpts, not a native client screenshot" width="100%"></p>

`docs/demo.png` is illustrative, not a native client screenshot or end-to-end recovery evidence.

<p align="center"><img src="docs/recovery-flow.png" alt="Stop recovery flow illustration" width="100%"></p>

The existing [interactive flow](docs/recovery-flow.html) and its [authoring specification](docs/recovery-flow.workflow.json) describe the **Stop path**, not the new child path or measured `turn.failed` recovery.

### Child tasks: retry instructions for visible failures

| Event or result | Plugin behavior |
| --- | --- |
| Agent / Task / SendMessage failure reaches a hook with a stable call ID | Track an independent budget, wait, then ask the parent model to retry |
| Unknown provider, quota or authentication tool error | Not filtered through Stop’s permanent-error rules; still subject to child budget and explicit cancellation guards |
| `accepted` / `queued` / `running` / `started`; Agent / Task `async_launched`; SendMessage `status: "success"` | Launch or delivery accepted, not child completion; does not reset budget |
| Explicit `completed` / `succeeded` | End the chain, cancel pending instructions and reset its budget |
| Only `success: true` or successful tool invocation | Not enough evidence to declare child completion |
| User cancellation, explicit permission refusal or an explicit busy signal | Veto that chain; emit no retry instruction |
| Duplicate event, missing stable ID or ambiguous identity | Deduplicate or conservatively ignore |
| Parent receives a background FAILED message without a tool-hook event | In 0.18.3 the notification can wake or steer the parent but skips `UserPromptSubmit`; the parent model still initiates `SendMessage` to resume the child. The plugin does not automatically time or account for the notification |
| Native terminal failure bypasses hooks entirely | No direct plugin takeover interface |

## Install and update

Requires local `node` ≥ 18 on PATH. Child-hook output was checked against **ZCode 0.18.3**; the older Stop-contract reference is based on 0.16.x. For other versions, check plugin details and actual hook records instead of assuming identical compatibility.

### Install through ZCode plugin management

1. Open **Settings → Plugin Management → Discover**.
2. Add the GitHub marketplace repository **`cv-superding/zcode-auto-resume`**.
3. Install and enable `zcode-auto-resume`, or download the repository and install it from a local directory.
4. Reload the plugin or start/resume a session as prompted by the client so the new registrations are read. The plugin does not quit or restart ZCode itself.
5. Run `/auto-continue status` and `/auto-continue child-status` to inspect switches, policy and state.

You can also ask ZCode directly:

```text
Please install this plugin-only package: https://github.com/cv-superding/zcode-auto-resume
Install the plugin, then run `node scripts/patch-always-retry.mjs apply` and restart ZCode.
```

To update, refresh the marketplace and update/reinstall using the supported client flow. **Source changes, cache changes, a running process loading the plugin, and successful recovery from a real failure are separate verification levels.** “Running” in `status` or green hook timing shows the control/hook path ran; it does not prove the model resubmitted work.

The client **replaces `zcode.cjs` in place** (often keeping the same 0.18.4 version string), which silently wipes the patch. `hooks/heal-patch.mjs` runs on `SessionStart`: patched means silence, wiped means it re-applies both patches with the same scripts and tells you to fully restart ZCode; an unrecognized build only produces a message and never touches the file. Set `ZCODE_AUTO_RESUME_NO_PATCH_HEAL=1` to disable healing.

A local copy must retain `.zcode-plugin/`, `commands/`, `hooks/` and the relative paths for `lib/child-retry.mjs` and `lib/child-hook.mjs`. Copying only the hook file will fail because its modules are missing. Do not overwrite plugin-data configuration or state when updating files.

## Control commands

The `UserPromptSubmit` hook intercepts these commands directly; when interception succeeds, that command does not call the model. Ordinary prompts may still receive policy context, so the entire plugin is not “zero tokens”.

| Command | Effect |
| --- | --- |
| `/auto-continue status` | Child policy and records, separate Stop counters, custom message and legacy terminal compatibility info |
| `/auto-continue on` / `resume` | Enable the global runtime toggle and clear pause; old waits are not revived |
| `/auto-continue off` | Disable the global toggle and cancel child waits |
| `/auto-continue off 30m` / `pause 30m` | Pause for a duration, then resume; old waits are not revived |
| `/auto-continue pause` | Without a duration, turn off until manually resumed |
| `/auto-continue reset` | Reset Stop and child budgets and issue cancellation signals; preserve the current toggle |
| `/auto-continue child-status` | Show only child policy, budget, waits and instruction status |
| `/auto-continue child-reset` | Reset only child budgets and cancel waits; preserve Stop counters and chain registrations |
| `/auto-continue child on` / `child off` | Toggle only child policy; does not replenish budget or revive old waits |
| `/auto-continue msg <text>` | Set a Stop continuation template; supports `{count}`, `{maxRetries}`, `{remaining}`, `{message}` |
| `/auto-continue msg clear` | Restore the default Stop continuation template |
| `/auto-continue help` | Show command usage |

Durations accept `45s / 30m / 2h / 1d`; bare numbers mean minutes. An explicit config-level disable still applies; `on` does not rewrite the config file.

The CLI uses the same control logic. Run it from the plugin root, with `ZCODE_PLUGIN_DATA` pointing at the installation’s actual data directory; otherwise it uses a separate default directory:

```bash
node hooks/auto-continue.mjs status
node hooks/auto-continue.mjs child-status
node hooks/auto-continue.mjs child off
node hooks/auto-continue.mjs child on
node hooks/auto-continue.mjs child-reset
```

Storage errors are reported explicitly: a direct command remains intercepted rather than being sent to the model for accidental execution; child-only CLI control failures return a non-zero exit code. Global off/pause/reset save their shared signal first, so child-storage errors should not prevent the shared control state from being written.

## Child-agent retry protocol

### Ten retries, not counting the initial call

| Retry number | Default wait | Cumulative wait (request time excluded) |
| --- | --- | --- |
| 1 | 5 seconds | 5 seconds |
| 2 | 10 seconds | 15 seconds |
| 3 | 15 seconds | 30 seconds |
| 4 | 20 seconds | 50 seconds |
| 5 | 25 seconds | 75 seconds |\n| 6 | 30 seconds | 105 seconds |\n| 7 | 35 seconds | 140 seconds |\n| 8 | 40 seconds | 180 seconds |\n| 9 | 45 seconds | 225 seconds |\n| 10 | 50 seconds | 275 seconds |

Success ends the chain early; retries are not forced to run all ten times. After exhaustion no further retry instructions are emitted. The counter is the plugin’s scheduled retry budget; it does not prove the parent actually invoked the tool that many times.

### Five supported hook events

- `SessionStart`: inject policy.
- `UserPromptSubmit`: intercept control commands; an ordinary new prompt cancels prior child waits for that parent session, resets Stop counters and injects policy.
- `PostToolUse`: track recognizable accepted/failure/completion results.
- `PostToolUseFailure`: account for visible task failures, guards and backoff.
- `Stop`: preserve the independent turn-ending content recovery path.

Tool matchers target Agent, Task and SendMessage, optionally prefixed with `functions.`; unrelated tools such as Bash and Edit are excluded. CamelCase and snake_case input names are supported. The plugin does not register nonexistent `Notification` / `SubagentStop` events or rewrite native tool inputs.

### Identity, deduplication and cancellation

For a known child, prefer `SendMessage` to the same ID and retain the same model. Do not guess or create an identity when no valid child ID is available. Agent/Task launch fingerprints can correlate the initial call with a returned agent ID. If identical inputs return different IDs, the plugin refuses to merge them, preventing one agent’s success from clearing another agent’s budget.

Shared-control, parent-session and reset generations invalidate old waits. A late failure from a registered old call does not become a retry in the new generation. Deduplication, completed-call and call-generation memory is bounded to the **most recent 64 IDs**, not an unlimited historical log. New input affects only its parent session; global off, pause and reset apply to all child waits.

Waits do not hold the file lock. They recheck config, controls and ticket state on a short interval, including cancellation and chain age immediately before emitting an instruction. Hook timeouts are set to 330 seconds to allow the maximum supported base delay and its fifth 300-second wait. Stops/shutdowns not reported to a hook are not observable.

A background FAILED message is covered only when the parent model actually receives it and can correlate it with the same chain. This model-followed protocol does not provide the same deterministic plugin-side accounting and timing as a visible tool event.

## Configuration

ZCode sets `$ZCODE_PLUGIN_DATA` for plugin processes. Direct CLI use without that variable defaults to `~/.zcode/auto-resume`. The config file is `config.json` in that directory; when absent, defaults apply.

Example (standard JSON, no comments):

```json
{
  "enabled": true,
  "childRetryEnabled": true,
  "childRetryDelaySec": 5,
  "childRetryMaxAttempts": 10,
  "childRetryMaxAgeSec": 0,
  "maxRetries": 10,
  "cooldownBaseSec": 10,
  "cooldownFactor": 2,
  "cooldownMaxSec": 60,
  "loopGuardRepeats": 10,
  "truncationGuard": true,
  "emptyResponseRetry": true,
  "scanTranscript": true,
  "debug": false
}
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Config-level global switch; runtime state can additionally disable/pause |
| `childRetryEnabled` | `true` | Child protocol switch, independent from Stop |
| `childRetryDelaySec` | `5` | Base seconds; retry n waits n times the base. Normalized to 0.1–60; zero uses the default |
| `childRetryMaxAttempts` | `10` | Maximum 0–10 retries; zero disables retries; initial call excluded |
| `childRetryMaxAgeSec` | `0` | Zero disables chain-age expiry; positive values limit the whole failure chain and may end it early |
| `maxRetries` | `10` | Stop plugin attempt count, not a guarantee about native client turns |
| `cooldownBaseSec` / `cooldownFactor` / `cooldownMaxSec` | `10 / 2 / 60` | Stop adaptive backoff, independent from child linear backoff |
| `loopGuardRepeats` | Defaults to `maxRetries` (`10`) when omitted | Repeated-identical-error guard for Stop; an explicit lower value stops repeated errors earlier |
| `truncationGuard` / `emptyResponseRetry` | `true` | Stop truncation and empty-response recovery |
| `debug` | `false` | Dumps non-tool raw input; may contain private content, so defaults off |

Stop also supports continuation templates, error regexes and false-positive thresholds; see [hook default configuration comments](hooks/auto-continue.mjs). Child handling does not apply Stop’s permanent-error regex table. The child path fails closed on read errors, malformed JSON or non-object roots; do not assume every legacy Stop parser has identical validation behavior.

## State, privacy and concurrency

- `state.json`: global switch, pause, custom message, Stop counters and shared cancellation generation.
- `stop-pending/`: one short-lived Stop lease per session, claimed by PID and random token to deduplicate and validate retries after waiting; new user input, off/pause/reset invalidates leases, and dead-owner leases can be reclaimed.
- `child/`: separate child registry, hashed associations, call generations, budgets and pending-instruction tickets; no raw prompts, tool inputs or errors.
- `auto-continue.log`: hook diagnostics. **The legacy Stop path may log an error excerpt, and custom commands may appear in logs.** Do not publish the entire plugin-data directory.
- `last-input.json`: dumps non-tool event input only when debug is enabled; may include user prompts. Child tool events are excluded.

Child storage uses short-held cross-process locks, unique temporary files and atomic replacement with a multi-file transaction marker. Lock/storage errors, malformed state and partial transactions conservatively stop child instructions; they are not guessed-repaired. Capacity is capped at 64 parent sessions, 64 chains per session and 256 total chains. Historical budgets are not automatically evicted when full, and `child-reset` does not free registry capacity.

In `child-status`, `attempts` is scheduled budget, `排程` / `pending=true` indicates a pending wait, and `已发提示` means an instruction ticket was claimed. None is evidence of native resubmission or task success. Legacy terminal settings/records in `status` are compatibility display only; they do not mean a client patch is installed.

## Troubleshooting

| Symptom | What to inspect |
| --- | --- |
| Command not directly intercepted | Confirm UserPromptSubmit is runnable; use the correct plugin root and data directory for CLI |
| Child policy missing | Check that all five events are available, the plugin is loaded and child/global switches are enabled |
| Instruction emitted but no retry occurred | The parent model must follow the instruction; this is not a native resubmission API. Check whether the parent is still able to run and inspect uncertain side effects |
| Launch succeeded but budget was not reset | `accepted` is not `completed`; this is expected |
| Late failure after cancellation was ignored | Old-call events are rejected by generation checks; this is expected |
| Child status disabled/unreadable | Check JSON roots, directory permissions, lock and transaction state; old records missing generation fields may fail closed and are not auto-migrated |
| Child capacity reached | Reset does not remove registrations. Disable the plugin, back up `child/` and ensure no hooks are waiting before manual maintenance |
| Stop false positives/missed errors | Adjust `permanentPatterns`, `transientPatterns`, coverage and discussion guards |
| Red “Model request failed.” banner | Check the exact error and hook records; `turn.failed` can bypass hooks, and the banner alone does not identify a network/proxy cause |

Back up data before maintenance. Do not delete locks/state while hooks may still be waiting. The plugin does not close the client, delete historical budgets or restart other sessions.

## Development and verification

Runtime files: `.zcode-plugin/plugin.json`, `commands/auto-continue.md`, `hooks/hooks.json`, `hooks/auto-continue.mjs`, `lib/child-retry.mjs` and `lib/child-hook.mjs`. No third-party runtime dependencies.

```bash
node --test tests/*.test.mjs
node --test tests/e2e/patched-artifact.test.mjs
node tests/e2e/run-e2e.mjs --retries 2   # fake upstream: expect 3 requests, 5s/10s backoff
node --check hooks/auto-continue.mjs
node --check lib/child-retry.mjs
node --check lib/child-hook.mjs
git diff --check
```

Tests cover the pure reducer, ten-attempt linear budgeting, accepted/completion distinction, real Node hook subprocess output, concurrent deduplication, cancellation during waits, session isolation, stale events, distinct-agent identity, malformed-storage fail-closed behavior, control failures and exclusion of tool payloads from persistence. Tests use temporary directories and short waits; they do not modify the actual client.

**Verification levels:** `tests/*.test.mjs` is the unit/subprocess layer; `tests/e2e/` runs the real `zcode` CLI against a local fake upstream with an isolated data directory, so it can prove how many requests were re-sent, at what intervals, and whether the turn finishes once the upstream heals. Measured on 2026-12-11: `loop detected` produced 11 requests (first + 10 retries, 5→50s linear), `flaky` recovered and exited 0, 401 and context-length failures stopped after one request, and the empty-stream mode failed after 2 requests before the empty-response patch but kept going for 22 requests / 331 seconds after it. Natural failures from the real provider should still be confirmed in the logs.

## Request-layer patch and historical scripts

The core of this release is [patch-always-retry.mjs](scripts/patch-always-retry.mjs): it wraps the native retry decision with a forced-retry branch and replaces exponential backoff with linear 5/10/15/.../50 seconds, keeping the native `maxAttempts` ceiling (11 attempts = initial + 10 retries). It refuses to run on any version other than 0.18.4 or when anchors are ambiguous, compiles the whole bundle before writing, and stores a hash-verified backup for `revert`.

The second one is [patch-empty-response-retry.mjs](scripts/patch-empty-response-retry.mjs): it covers everything that fails **after the request is sent and the stream is open**, routing it into the client's own `streamRecoveryRetryCount` channel — discard this turn's assistant message, wait 5/10/.../50 seconds, rerun the turn, up to 10 times.

- Empty response: the upstream ends "successfully" with zero content (`finishReason=other`, no text, no tool calls, no usage); that check runs after the stream completes, outside the request retry loop.
- Mid-stream break: some text or reasoning was already streamed, then `Upstream request failed` / the socket dies. Re-sending is *not* allowed here (it would duplicate the partial output, which is exactly why the native classifier marks it non-retryable); rerunning the turn is the only correct move.
- Policy lives in `lib/stream-recovery-policy.mjs`: it walks the cause chain, refuses cancellation, auth, balance/quota, context-length and model-not-found, and allows everything else; the delay table length caps the attempts.

Both patchers normalize line endings before comparing the injected helper, so switching the working tree between CRLF and LF does not produce false "marker content mismatch" errors. Their anchors match **code shape**, not minified symbol names: a repackaged 0.18.4 build renames everything (the 12/8 and 12/14 builds of the same version use `OOa`/`_le` vs `s2a`/`Mle`), so name-based anchors inevitably break. After patching, the wrapper bodies are re-verified, so a stale patch cannot masquerade as `patched`.

Other patchers remain separate, explicitly executed tools: `patch-cron-terminal-retry.mjs` (restart a failed scheduled automation run with a new run ID, at most 10 times, only when the run is proven tool-free), `patch-retry-table.mjs` (31-step Start Plan table for 0.16.x/0.17.x), and the admission-retry patchers for 0.18.x. Each ships `status | apply | revert` with its own manifest and backup. A client upgrade overwrites these files: re-run `status` and `apply` after upgrading.

The retained historical retry script covers Start Plan retry-table changes for 0.16.x/0.17.x and a narrow upstream classifier case for exact 0.18.0; its 31 delays total 1548 seconds (~25.8 minutes) and apply only to a provider-specific admission-busy path, not all model failures. A pure-plugin install does not require any `apply` command.

Native `/goal` advances unfinished objectives, Stop handles reachable turn-ending content, and the child protocol handles visible child-task failures. None is an external watchdog for arbitrary terminal failures. An active goal is not a timer-based retry guarantee.

The [zcode-plugin-dev skill](skills/zcode-plugin-dev/) and older hook-contract reference are also included for plugin layout and historical troubleshooting; runtime capabilities should be verified against the current ZCode version.

## Credits and license

- [dsh-auto-continue](https://github.com/HsiangNianian/dsh-auto-continue) (MIT): classification and backoff ideas.
- [dustinmoon78/zcode-auto-continue](https://github.com/dustinmoon78/zcode-auto-continue): truncation/empty-response recovery and field findings.
- [chr431/zcode-plugin-auto-continue](https://github.com/chr431/zcode-plugin-auto-continue): direct commands and timed toggles.
- [archify](https://github.com/tt-a1i/archify): existing Stop flow diagram.

Released under the [MIT license](LICENSE). Unofficial plugin; not affiliated with Z.ai.
