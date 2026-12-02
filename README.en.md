<p align="center">
  <picture><img src="docs/banner.svg" alt="zcode-auto-resume" width="100%"></picture>
</p>

<h2 align="center">zcode-auto-resume</h2>

<p align="center"><em>Pure ZCode plugin: Stop content recovery plus a bounded retry protocol for visible child-agent failures. No client modification.</em></p>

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
- **Child-task path:** recognizes failures surfaced by Agent / Task / SendMessage hooks, waits **5 / 10 / 15 / 20 / 25 seconds by default, for up to five retries excluding the initial call**, then injects context asking the parent model to continue the same task. **The plugin waits and emits an instruction; it does not natively resubmit the tool call.**

Installing this plugin does not write to `zcode.cjs` or `app.asar`, install a proxy, or modify endpoints, network settings or native tool inputs. It does not bypass restrictions or rotate accounts or identities. A `turn.failed` that bypasses hooks is not intercepted: inspect the full error first and consider manual continuation only for a recoverable fault.

## Contents

- [Features and limits](#features-and-limits)
- [Install and update](#install-and-update)
- [Control commands](#control-commands)
- [Child-agent retry protocol](#child-agent-retry-protocol)
- [Configuration](#configuration)
- [State, privacy and concurrency](#state-privacy-and-concurrency)
- [Troubleshooting](#troubleshooting)
- [Development and verification](#development-and-verification)
- [Historical patches and native goal mode](#historical-patches-and-native-goal-mode)

## Features and limits

### Stop: recovery from turn-ending content

This path applies only when **Stop actually runs and receives recognizable content**:

| Situation | Behavior |
| --- | --- |
| System busy, 429, 5xx or overloaded text | Request continuation after adaptive backoff |
| Timeout, network error or dropped connection text | Request continuation when classified as transient |
| Truncated reply, e.g. unclosed code fence or dangling ending | Inject “continue without repeating” instructions |
| Empty reply | Inject a recovery instruction |
| unusual activity / account restriction or suspension | Stop first and record the reason; custom transient patterns cannot override this |
| Matching permanent errors such as authentication, balance, model-not-found or context overflow | Do not continue |
| Normal response | No intervention; existing counters may reset |

Default Stop backoff is 10 → 20 → 40 → 60 seconds, capped at 60 seconds. The plugin-side attempt cap defaults to 8 and also has repeated-error, long-message coverage and false-positive guards. **The client enforces its own consecutive Stop-block limit; the plugin setting does not guarantee the client will run that many turns.**

If all eight attempts run, backoff alone totals 370 seconds (6 minutes 10 seconds), excluding request time. The same error fingerprint is allowed three times by default and stops on the fourth, or earlier if the host intervenes. Scheduling consumes budget even if cancelled. The Stop hook timeout is 120 seconds: custom single waits must remain below it with room for processing and storage. This is separate from the child path's 75-second cumulative wait and the historical script's approximately 26-minute window.

<p align="center"><img src="docs/demo.png" alt="Illustrated UI with log excerpts, not a native client screenshot" width="100%"></p>

`docs/demo.png` is illustrative, not a native client screenshot or end-to-end recovery evidence.

<p align="center"><img src="docs/recovery-flow.png" alt="Stop recovery flow illustration" width="100%"></p>

The existing [interactive flow](docs/recovery-flow.html) and its [authoring specification](docs/recovery-flow.workflow.json) describe the **Stop path**, not the new child path or measured `turn.failed` recovery.

### Child tasks: retry instructions for visible failures

| Event or result | Plugin behavior |
| --- | --- |
| Agent / Task / SendMessage failure reaches a hook with a stable call ID | Track an independent budget, wait, then ask the parent model to retry |
| Unknown provider, quota or authentication tool error | Not filtered through Stop’s permanent-error rules; still subject to child budget and explicit cancellation guards |
| Explicit unusual activity / account restriction or suspension | Veto and cancel that chain's waits first; `child on` cannot revive it, and status records restricted |
| `accepted` / `queued` / `running` / `started` | Not considered child completion; does not reset budget |
| Explicit `completed` / `succeeded` | End the chain, cancel pending instructions and reset its budget |
| Only `success: true` or successful tool invocation | Not enough evidence to declare child completion |
| User cancellation, explicit permission refusal or an explicit busy signal | Veto that chain; emit no retry instruction |
| Duplicate event, missing stable ID or ambiguous identity | Deduplicate or conservatively ignore |
| Parent receives a background FAILED message without a tool-hook event | Depends on the parent following policy; plugin does not automatically time or account for it |
| Native terminal failure bypasses hooks entirely | No direct plugin takeover interface |

## Install and update

Requires local `node` ≥ 18 on PATH. Existing repository notes describe checking child-hook output against **ZCode 0.18.3**; the older Stop-contract reference is based on 0.16.x. This is not a fresh real-client verification. The 2026-12-02 offline checks ran on Windows with **Node v24.13.0**; Node 18, macOS/Linux and real-client installation matrices were not run, so compatibility with every version is not promised.

### Install through ZCode plugin management

1. Open **Settings → Plugin Management → Discover**.
2. Add the GitHub marketplace repository **`cv-superding/zcode-auto-resume`**.
3. Install and enable `zcode-auto-resume`, or download the repository and install it from a local directory.
4. Reload the plugin as prompted. If registrations/paths remain stale, fully quit ZCode, including its tray process, reopen it and start a new session. The plugin does not close or restart the client for you.
5. Run `/auto-continue status` and `/auto-continue child-status` to inspect switches, policy and state.

You can also ask ZCode directly:

```text
Please install this plugin-only package: https://github.com/cv-superding/zcode-auto-resume
Install the plugin only; do not run any client patch apply scripts.
```

To update, refresh the marketplace and update/reinstall using the supported client flow. **Source changes, cache changes, a running process loading the plugin, and successful recovery from a real failure are separate verification levels.** “Running” in `status` or green hook timing shows the control/hook path ran; it does not prove the model resubmitted work.

A local installation root must contain `.zcode-plugin/plugin.json`, `marketplace.json`, `commands/auto-continue.md`, `hooks/hooks.json`, `hooks/auto-continue.mjs` and the complete `lib/` directory, including `restrictions.mjs`. Keep relative paths; do not choose a ZIP wrapper folder or copy only one hook. Do not overwrite plugin-data configuration or state. Manifest metadata remains the repository's existing `0.1.0`; that version alone cannot prove the cache updated. Check the selected branch/commit and files.

### Shortest workflow and upgrade checks

1. After installation/reload, run `/auto-continue status` to confirm the effective toggle and config/log paths; separately check runnable records for all five events.
2. Use `/auto-continue child off` if you only need Stop, or `child on` to enable child policy. Submit normal work; do not intentionally provoke account errors.
3. Use `/auto-continue off` to stop, or `off 30m` to pause. Use `on` only after addressing the underlying fault. Do not repeatedly continue through a platform restriction.
4. Before upgrading, use `off`, back up plugin data and let old hooks exit. Update the full directory, reload and check both status commands. If older child records fail closed, disable and back up before manual maintenance; never delete locks/state while a hook is waiting.

GitHub installation uses the branch selected by the client. Refreshing the default branch does not pick up a maintenance branch that has not been merged. For a specific revision, download that branch/commit and select its complete local directory without overwriting another active development checkout.

## Control commands

The `UserPromptSubmit` hook intercepts these commands directly; when interception succeeds, that command does not call the model. Ordinary prompts may still receive policy context, so the entire plugin is not “zero tokens”.

| Command | Effect |
| --- | --- |
| `/auto-continue status` | Child policy and records, separate Stop counters, custom message and legacy terminal compatibility info |
| `/auto-continue on` / `resume` | Enable the global runtime toggle and clear pause; old waits are not revived |
| `/auto-continue off` | Disable the global toggle, invalidate queued Stop continuations and cancel child waits |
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

`start` aliases `on`, `stop` aliases `off`, and `message` aliases `msg`; no subcommand means `status`. Durations are capped at 30 days. Runtime control/status messages are currently Chinese; an English README does not imply a separate English interface.

### Stop waits and restriction records

- Each schedule has a unique ticket. Off/pause, ordinary user input, reset or a newer Stop schedule invalidates an older ticket; an immediate `on` or pause expiry cannot revive it.
- At cooldown completion Stop rereads toggles, pause, ticket and the latest budget, then uses the latest continuation template. It does not continuously poll or interrupt sleep immediately, and cannot guarantee detection of config changes reverted between reads. Already emitted continuations cannot be recalled. Child polling is a separate path.
- Explicit restrictions take precedence over length thresholds, truncation, “please retry” and custom transient patterns. A restriction/permanent error in the latest assistant transcript also overrides a shortened preview. Allowing Stop to finish still means **empty stdout, exit 0**; reasons go to logs/status rather than incompatible output fields.
- `on` or synthetic terminal continuation does not clear a Stop restriction. Ordinary human input or explicit reset can clear the old record, but cannot lift a service restriction; the next restriction stops again. Records retain the existing last-24-hours / maximum-50-sessions policy, not an account-wide permanent block.
- Child stops use separate chain records. Explicit reset can clear budget/cancellation state, not service restrictions. Safety for background FAILED messages depends on the parent following policy. These paths are not an account-wide shared circuit breaker, and unreported/unmatched events cannot be guaranteed detectable. Disable the plugin and follow the service's instructions when restricted.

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

### Five retries, not counting the initial call

| Retry number | Default wait | Cumulative wait (request time excluded) |
| --- | --- | --- |
| 1 | 5 seconds | 5 seconds |
| 2 | 10 seconds | 15 seconds |
| 3 | 15 seconds | 30 seconds |
| 4 | 20 seconds | 50 seconds |
| 5 | 25 seconds | 75 seconds |

Success ends the chain early; retries are not forced to run all five times. After exhaustion no further retry instructions are emitted. The counter is the plugin’s scheduled retry budget; it does not prove the parent actually invoked the tool that many times.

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

The complete [config.example.json](docs/config.example.json) contains all 27 defaults, checked against source by an offline test. The following is a common subset. Only write keys you need to override; do not put comments or explanatory prose into JSON.

```json
{
  "enabled": true,
  "childRetryEnabled": true,
  "childRetryDelaySec": 5,
  "childRetryMaxAttempts": 5,
  "childRetryMaxAgeSec": 0,
  "maxRetries": 8,
  "cooldownBaseSec": 10,
  "cooldownFactor": 2,
  "cooldownMaxSec": 60,
  "loopGuardRepeats": 3,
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
| `childRetryMaxAttempts` | `5` | Maximum 0–5 retries; zero disables retries; initial call excluded |
| `childRetryMaxAgeSec` | `0` | Zero disables chain-age expiry; positive values limit the whole failure chain and may end it early |
| `maxRetries` | `8` | Stop plugin attempt count, not a guarantee about native client turns |
| `cooldownBaseSec` / `cooldownFactor` / `cooldownMaxSec` | `10 / 2 / 60` | Stop adaptive backoff, independent from child linear backoff |
| `loopGuardRepeats` | `3` | Allow at most three Stop attempts for the same fingerprint; stop on the fourth |
| `truncationGuard` / `emptyResponseRetry` | `true` | Stop truncation and empty-response recovery |
| `scanTranscript` | `true` | Inspect the latest assistant only; do not revisit old errors |
| `maxErrorLength` / `bannerMaxLength` | `500 / 80` | Full transient matching limit / short-banner threshold; does not limit restriction or permanent-error detection |
| `minErrorCoverage` | `0.2` | Minimum matched-keyword coverage for medium-length transient errors |
| `minTruncationLength` | `300` | Minimum text length for truncation detection |
| `continueText` / `truncationContinueText` / `emptyContinueText` | [Exact Chinese default text](docs/config.example.json) | Transient/truncation/empty templates; runtime msg overrides only the transient template |
| `permanentPatterns` / `transientPatterns` | [Complete default regex arrays](docs/config.example.json) | Replace the whole array, not append; invalid regexes are skipped; fixed restriction guards cannot be overridden |
| `terminalRetryEnabled` | `true` | Historical compatibility display; does not install/enable a terminal client patch |
| `terminalRetryDelaySec` / `terminalRetryMaxAttempts` / `terminalRetryMaxAgeSec` | `5 / 5 / 0` | Historical terminal defaults, not child or Stop budgets |
| `debug` | `false` | Dumps non-tool raw input; may contain private content, so defaults off |

Templates support `{count}`, `{maxRetries}`, `{remaining}` and `{message}`; message uses only the first 200 error-text characters. Child handling does not apply Stop's permanent-error table, but both paths use fixed platform-restriction guards. Child fails closed on read errors, malformed JSON or non-object roots. Legacy Stop config parsing failures fall back to defaults and do not fully validate object/value types. Check status after changing config; do not corrupt JSON to disable the plugin. Use `off` plus valid `enabled: false` instead. Keep example value types: Stop numeric settings lack the child path's normalization safeguards.

## State, privacy and concurrency

- `state.json`: global switch, pause, custom message, Stop counters and shared cancellation generation.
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
| unusual activity / account restriction / restricted | Stop retries, read status/logs and follow service instructions or contact official support; do not use `.*`, identity changes or longer retries to bypass restrictions |
| `node` missing / `ERR_MODULE_NOT_FOUND` | Check Node is on the client process's PATH and the cache contains complete hooks/ and lib/ directories; a working terminal does not prove the client inherited PATH |
| `on` still reports config disabled | Correct valid config.json at the path shown in status; `on` does not override the config master switch |
| Installation fails | Keep the full client version, GitHub/local source and complete error; verify the root layout. Installation failure has not been reproduced in a real client |
| Red “Model request failed.” banner | Check the exact error and hook records; `turn.failed` can bypass hooks, and the banner alone does not identify a network/proxy cause |

Back up data before maintenance. Do not delete locks/state while hooks may still be waiting. The plugin does not close the client, delete historical budgets or restart other sessions.

## Development and verification

Runtime files: `.zcode-plugin/plugin.json`, `commands/auto-continue.md`, `hooks/hooks.json`, `hooks/auto-continue.mjs` and the complete `lib/` directory; marketplace installation also needs `marketplace.json`. No third-party runtime dependencies or package.json; npm install is unnecessary.

```bash
node --test tests/*.test.mjs
node --check hooks/auto-continue.mjs
node --check lib/child-retry.mjs
node --check lib/child-hook.mjs
node --check lib/restrictions.mjs
git diff --check
```

Tests cover the pure reducer, five-attempt linear budgeting, accepted/completion distinction, real Node hook subprocess output, concurrent deduplication, cancellation during waits, session isolation, stale events, distinct-agent identity, malformed-storage fail-closed behavior, control failures and exclusion of tool payloads from persistence. Tests use temporary directories and short waits; they do not modify the actual client.

**Verification levels:** unit/subprocess tests passing ≠ the current process loaded the plugin ≠ a real provider/background failure has recovered. End-to-end automatic resubmission after a real model failure has not been performed; test success is not a recovery guarantee.

## Historical patches and native goal mode

The repository retains the older [Start Plan patcher](scripts/patch-retry-table.mjs) and [icon patcher](scripts/patch-icon-src.mjs). They are separate tools requiring explicit execution, not pure-plugin installation steps. Historical terminal compatibility settings are not evidence that this branch includes a corresponding client patch or native fresh-turn recovery.

The retained historical retry script covers Start Plan retry-table changes for 0.16.x/0.17.x and a narrow upstream classifier case for exact 0.18.0; its 31 delays total 1548 seconds (~25.8 minutes) and apply only to a provider-specific admission-busy path, not all model failures. Its added fallback also rejects explicit restrictions, but does not replace earlier native classifications or globally disable native retries. Pure-plugin installation needs no `apply`, and on/off does not control separate client modifications. These scripts were not run against a real installation in this review.

Native `/goal` advances unfinished objectives, Stop handles reachable turn-ending content, and the child protocol handles visible child-task failures. None is an external watchdog for arbitrary terminal failures. An active goal is not a timer-based retry guarantee.

The [zcode-plugin-dev skill](skills/zcode-plugin-dev/) and older hook-contract reference are also included for plugin layout and historical troubleshooting; runtime capabilities should be verified against the current ZCode version.

## Credits and license

- [dsh-auto-continue](https://github.com/HsiangNianian/dsh-auto-continue) (MIT): classification and backoff ideas.
- [dustinmoon78/zcode-auto-continue](https://github.com/dustinmoon78/zcode-auto-continue): truncation/empty-response recovery and field findings.
- [chr431/zcode-plugin-auto-continue](https://github.com/chr431/zcode-plugin-auto-continue): direct commands and timed toggles.
- [archify](https://github.com/tt-a1i/archify): existing Stop flow diagram.

Released under the [MIT license](LICENSE). Unofficial plugin; not affiliated with Z.ai.
