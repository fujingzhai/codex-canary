# codex-canary

[中文说明](./README.zh-CN.md) · [npm](https://www.npmjs.com/package/codex-canary)

Watch for possible model fallback in Codex CLI and the desktop app. Canary reads the local conversation logs that Codex already writes. Passive monitoring makes **zero extra model requests**. Node.js 18+ is the only runtime dependency.

## Install or upgrade

```sh
npx -y codex-canary@latest install
```

You can also ask Codex to run this command for you. **Review the new hooks** in the CLI with `/hooks` or in the desktop app under Settings → Hooks. Start a new session after installing. Users upgrading from 0.1 should review the new SessionStart and Interrupt handlers too.

The installer copies a standalone runtime to `$CODEX_HOME/codex-canary/runtime`, registers four handlers in `hooks.json` and installs an explicit-only `$codex-canary` skill. The default home is `~/.codex`. It backs up the configuration before changing the top-level `model_reasoning_summary` to `"detailed"`. Add `--no-summary-config` to keep your summary setting, `--no-skill` to skip the skill or `--no-desktop-notify` to disable system alerts. Running install again updates the copied runtime and keeps existing notification preferences.

## What you will see

| Event | Behavior |
|---|---|
| First anomaly or escalation | A short in-app warning. A suspected fallback can also prompt the assistant to tell you. |
| End of the turn | A separate reminder below the CLI answer, even if the first warning scrolled away. Desktop builds with hook banners can show the warning near the composer. |
| Interrupt or resume | A pending alert can be replayed on interruption or at the first prompt after resuming. |
| Acknowledgement | Silences the incident without changing the measured status. A more severe signal or a new incident after recovery can alert again. |

Canary sends the same warning text at detection and turn end so desktop clients can merge it. Closing a client banner does not acknowledge the stored alert. System notifications and the optional external command have a separate three-hour cooldown per account. The assistant does not have to generate an extra answer.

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

## Optional CLI status line

```sh
npx -y codex-canary@latest install --statusline
```

On a compatible CLI (tested on 0.180.0), the built-in MCP server puts the pending alert below the input box, including immediately after resume. It uses the displayed thread ID and reads a small local JSON file. No background polling service or extra model requests are required. Selecting a provider replaces the default status line. Canary skips registration if a provider is already configured or the TOML layout cannot be edited safely.

Already using [rex-agent-dash](https://github.com/fujingzhai/youxia-rex-plugins/tree/main/rex-agent-dash) 0.13.0 or later? Keep it selected. It reads the same pending alert, even while the outline is open.

## Detection and verification

Community reports such as [openai/codex#69123](https://github.com/openai/codex/issues/69123) motivated this tool. Canary compares `gpt-6.3-astra` telemetry with patterns associated with possible `gpt-5.6-luna` routing.

| Signal | Historical normal group | Historical suspected fallback group |
|---|---:|---:|
| Single reasoning item, summary with 1–199 reasoning tokens | 0 / 3,289 steps | 108 / 780 steps |
| Median reasoning share of output | 16.9% | 56.9% |
| Median share of steps with no reasoning tokens | 22.7% | 2.2% |
| Reasoning speed | 36.5 tokens/s median | 45.4–49.6 tokens/s |

The original 77-session evaluation found 15 of 15 flagged sessions and zero alerts in 62 normal sessions. Median detection took 5 steps with detailed summaries and 10 without. These historical sample results can change as model behavior and logging evolve.

A short summary can trigger an immediate alert. Other checks combine signals across at least five steps and use a per-account baseline when available. Live checks use up to the latest 20 eligible steps. Short conversations can draw on recent activity from the same known account. Offline reports retain full-session evidence. An earlier unacknowledged alert survives recovery, so `pending` and current `status` may differ.

`verify` explicitly sends one 0.2-second silent WAV to the Codex Responses endpoint using your local Codex login. The legacy verdicts `GENUINE` (HTTP 200) and `DOWNGRADED` (HTTP 400 with an explicit unsupported-audio error) describe that new request. The check records response headers. Neither the audio result nor a behavioral match independently establishes which model answered a previous turn.

## Integrations

Edit `~/.codex/codex-canary/config.json` to configure `desktopNotify`, `injectContextOnDegraded`, `onAlertCommand`, `cooldownMinutes`, `windowSteps`, `windowHours`, `baselineDays` and `lowRtSummaryMaxTokens`. Defaults live in [config.mjs](./src/config.mjs).

- Read `$CODEX_HOME/codex-canary/state/threads/thread-<id>.json` for one session. Fields include `sessionId`, `accountId`, `checkedAt`, `status`, `metrics`, `reasons`, `pending` and `acknowledgedAt`. A pending record includes the original time, turn, severity and evidence. The compatibility file `cache/codex-canary-state.json` only reflects the last check across all threads.
- `onAlertCommand` or `install --on-alert "<command>"` runs a trusted local command on suspected fallback. It receives JSON on stdin and `CODEX_CANARY_STATUS`, `CODEX_CANARY_ACCOUNT`, `CODEX_CANARY_MESSAGE` in its environment. A separate short-lived process handles external notifications. macOS uses AppleScript, Linux uses `notify-send` and Windows uses PowerShell. Delivery depends on the OS and notification permissions.
- Exit codes for single checks are 0 for OK, insufficient evidence or accepted audio, 1 for suspicion, uncertainty or errors, and 2 for a fallback alert or unsupported audio.

MIT · [License](./LICENSE)
