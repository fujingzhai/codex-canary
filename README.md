# codex-canary

[中文说明](./README.zh-CN.md) · [npm](https://www.npmjs.com/package/codex-canary)

Watch for possible model fallback in Codex CLI and the desktop app. Canary reads the local conversation logs that Codex already writes. Passive monitoring makes **zero extra model requests**. Node.js 18+ is the only runtime dependency.

## Install or upgrade

```sh
npx -y codex-canary@latest install
```

You can also ask Codex to run this command for you. **Review the new hooks** in the CLI with `/hooks` or in the desktop app under Settings → Hooks. Start a new session after installing. Users upgrading from 0.1 should review the new SessionStart and Interrupt handlers too.

The installer copies a standalone runtime to `$CODEX_HOME/codex-canary/runtime`, registers four handlers in `hooks.json` and installs an explicit-only `$codex-canary` skill. The default home is `~/.codex`. It backs up the configuration before changing the top-level `model_reasoning_summary` to `"detailed"`. Add `--no-summary-config` to keep your summary setting, `--no-skill` to skip the skill or `--no-desktop-notify` to disable system alerts. Running install again updates the copied runtime and keeps existing notification preferences.

The hooks, skill and status line call Node.js by absolute path. With Homebrew the installer records the stable link, such as `/opt/homebrew/bin/node`, so the hooks survive `brew upgrade node`. Version managers such as nvm and fnm keep each release in its own folder. Pass `--node <path>` to choose a binary that will stay in place. Later installs reuse that choice until you pass `--node auto`. `status` and `report` warn if the recorded binary is gone, and running install again repairs it.

## Optional automatic verification

```sh
npx -y codex-canary@latest install --auto-verify
```

New installs are offline by default. Upgrades keep the current choice. Use `install --no-auto-verify` to switch back. Automatic checks require a matching ChatGPT account in `$CODEX_HOME/auth.json` and watch `gpt-6.3-astra`. They consume account quota.

On local suspicion Canary launches a short-lived worker. It sends a 0.2-second silent WAV and “Reply with OK only.” to the Codex Responses endpoint. It uses no transcript, project files, tools or session instructions. In two sample checks the service reported 28 input and 5 output tokens each. Usage varies and is recorded when available.

| Evidence | Behavior with automatic verification |
|---|---|
| Local anomaly | `CHECKING`. No warning or external notification yet. |
| HTTP 200 with a completed response | `OK`. Clear the incident and cache acceptance for 15 minutes. Stronger evidence can trigger a fresh check. |
| HTTP 400 explicitly rejecting audio input | `DEGRADED`. Warn about the observed capability loss and possible fallback. |
| Auth error, throttling, network failure, incomplete stream or missing prerequisites | `INCONCLUSIVE`. No new alert. Inspect `status --json` for details. |

Concurrent independent suspicions on one account share an in-flight request. Each thread must supply its own evidence. The default cap is 12 automatic attempts per account in a rolling 24 hours, reserving the final two for strong signals. A failed check can retry on continued suspicion after a minute. Manual checks are separate. There is no periodic polling.

## Dismissal and recovery

An incident appears once in the conversation, with a matching reminder at the end of that same turn if it first appeared mid-turn. A background result can update the footer and send external notifications immediately. In-chat warnings require another hook if the turn has already ended. Resuming can surface an unseen alert.

On desktop, use **Dismiss hook warning** on builds with the native banner. This closes the banner locally. Canary does not reissue it on later turns for the same event. To clear the stored alert too, use `$codex-canary ack` in that conversation. Acknowledging silences that incident. Recovery clears the active warning and keeps the last incident in `lastAlert`. A new event after recovery can alert immediately. Upgrading with automatic verification archives old unverified alerts.

**In Codex**, type `$codex-canary status` for details, `$codex-canary ack` to acknowledge this conversation or `$codex-canary verify` for one optional online check.

**From a shell**, use the following commands. You can substitute `node ~/.codex/codex-canary/runtime/bin/codex-canary.mjs` for `npx -y codex-canary@latest` to run the installed copy entirely offline.

```sh
npx -y codex-canary@latest status
npx -y codex-canary@latest status --pending
npx -y codex-canary@latest status --session <thread-id> --json
npx -y codex-canary@latest ack --session <thread-id>
npx -y codex-canary@latest report --days 7
npx -y codex-canary@latest report --session <rollout-file>
npx -y codex-canary@latest verify
npx -y codex-canary@latest uninstall
```

`status` uses `CODEX_THREAD_ID` inside Codex and the last global check outside it. Use `--latest` to force the global view. With no thread ID, `ack` selects a pending thread only if there is exactly one. `status --pending` lists the IDs. `report --session` takes a **file path**. Uninstall removes Canary hooks, runtime, skill, managed footer settings and local state. It leaves the summary preference and backups in place.

Live hooks read JSONL in chunks and resume from a local checkpoint under `$CODEX_HOME/codex-canary/state/rollouts/`. Checkpoints store parser state, response IDs and recent telemetry, not conversation or tool text. A partial last line is retried on the next hook.

If the rollout is missing, unreadable, malformed or still being scanned, `status` shows **UNAVAILABLE** (exit 1), not the previous verdict. `status --json` separates `failedAt` from `lastSuccessfulCheck` (time, verdict and sequence, or `null`). Pending alerts remain available. Offline reports always scan from the beginning and count unreadable or malformed files in `skippedFiles`. An incomplete report exits 1 unless a fallback alert takes priority (2).

## Optional CLI status line

```sh
npx -y codex-canary@latest install --statusline
```

On a compatible CLI (tested on 0.180.0), the built-in MCP server puts the pending alert below the input box, including immediately after resume. It uses the displayed thread ID and reads a small local JSON file. No background polling service or extra model requests are required. Selecting a provider replaces the default status line. Canary skips registration if a provider is already configured or the TOML layout cannot be edited safely.

Already using [rex-agent-dash](https://github.com/fujingzhai/youxia-rex-plugins/tree/main/rex-agent-dash) 0.13.0 or later? Keep it selected. It reads the same pending alert, even while the outline is open.

## Detection and verification

Community reports such as [openai/codex#69123](https://github.com/openai/codex/issues/69123) motivated this tool. Canary compares `gpt-6.3-astra` telemetry with patterns associated with possible `gpt-5.6-luna` routing.

Each live check uses one thread and one model segment. Canary deduplicates response IDs and repeated usage snapshots and discards implausible timing samples. It checks the last 20 responses against up to 60, with a separate five-step check for short changes. A summary with 1–199 reasoning tokens in one reasoning item remains a strong single-step signal. Reasoning share alone can request verification but never raises a warning by itself.

In offline mode a strong local match produces a **possible fallback** warning. Weak signals are available in reports. The account row describes the most recently active session. Historical session rows describe full sessions, so they may differ from the live window. Reports never launch probes.

`verify` sends one manual audio check. The compatibility names `GENUINE` and `DOWNGRADED` describe audio acceptance and explicit rejection on that new request. A probe cannot identify the weights behind an earlier answer. Changes in model capabilities, missing telemetry and very short sessions can limit detection. Keep detailed summaries enabled for the strongest coverage.

## Integrations

Edit `~/.codex/codex-canary/config.json` to configure `autoVerify`, `probeIntervalMinutes`, `maxProbesPerDay`, `desktopNotify`, `injectContextOnDegraded`, `onAlertCommand`, `cooldownMinutes`, `windowSteps`, `windowHours`, `baselineDays` and `lowRtSummaryMaxTokens`. Defaults live in [config.mjs](./src/config.mjs).

- `cooldownMinutes` now controls optional repeat reminders for the **same unresolved incident**. New installs default to 0 (one successful delivery per channel). Positive values are preserved on upgrade. Separate threads and new incidents can alert independently. Only successful channel exits start the cooldown. A failed channel retries after 15 seconds, then on a later hook after a minute, up to three attempts. Use the JSON `incidentId` for downstream deduplication.
- Read `$CODEX_HOME/codex-canary/state/threads/thread-<id>.json` for one session. Fields include `sessionId`, `accountId`, `checkedAt`, `status`, `metrics`, `reasons`, `pending` and `acknowledgedAt`. A pending record includes the original time, turn, severity and evidence. The compatibility file `cache/codex-canary-state.json` only reflects the last check across all threads.
- `onAlertCommand` or `install --on-alert "<command>"` runs a trusted local command on suspected fallback. It has a 30-second timeout and receives JSON on stdin and `CODEX_CANARY_STATUS`, `CODEX_CANARY_ACCOUNT`, `CODEX_CANARY_MESSAGE` in its environment. A separate short-lived process handles external notifications. macOS uses AppleScript, Linux uses `notify-send` and Windows uses PowerShell. Delivery depends on the OS and notification permissions.
- Exit codes for single checks are 0 for OK, insufficient evidence or accepted audio, 1 for suspicion, uncertainty or errors, and 2 for a fallback alert or unsupported audio.

MIT · [License](./LICENSE)
