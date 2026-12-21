# codex-canary

**Zero-extra-request passive sentinel that detects silent model downgrades in OpenAI Codex (CLI & Desktop App).**

[中文说明](./README.zh-CN.md)

Recent community investigations ([openai/codex#69123](https://github.com/openai/codex/issues/69123) and related reports) documented cases where OpenAI Codex subscriptions request flagship `gpt-6.3-astra`, receive `"model": "gpt-6.3-astra"` echoed back in API responses, yet are silently routed to the much cheaper `gpt-5.6-luna` backend.

Existing verification tools (Dubias fingerprinting, audio capability probes) require sending active test prompts every time you want to check. **`codex-canary` takes the opposite approach:** it passively audits the local rollout telemetry Codex already writes during your real conversations—**0 extra API requests, 0 network proxies, 0 TLS fingerprint changes**—and alerts you within seconds (median 5 steps) when behavior shifts. If an alert fires, you can run a single manual protocol proof (`verify`) to confirm with 100% certainty.

---

## Quick Start for Codex Desktop App Users (No Terminal Needed)

You do **not** need to open a terminal to install or use `codex-canary`. Just paste this prompt into Codex Desktop App:

> Install `codex-canary` by running `npx -y codex-canary install`. Explain what files it updated (it registers `PostToolUse` and `Stop` hooks in `~/.codex/hooks.json`, installs an explicit-only `$codex-canary` skill that does not load into normal context, and sets `model_reasoning_summary = "detailed"` in `~/.codex/config.toml` after creating a backup so single-step detection works—if I don't want `config.toml` touched, pass `--no-summary-config`). Then remind me to approve the hook once in `/hooks`.

After clicking **Trust** once in Codex Desktop App:
- **Automatic alerts (zero commands):** Whenever a silent downgrade signature appears, `codex-canary` alerts you via Codex's native hook warning, an OS desktop notification (macOS / Linux / Windows), and an in-chat notice.
- **Check or verify in chat (zero context overhead):** `install` registers an **explicit-only** skill (`allow_implicit_invocation: false` in `agents/openai.yaml` + `disable-model-invocation: true` in `SKILL.md`), so it adds **zero tokens** to normal conversations while remaining ready whenever you explicitly invoke it:
  - Type **`$codex-canary`** (or *"$codex-canary report"*) for an offline 0-request audit
  - Type **`$codex-canary verify`** for a 1-request audio capability proof

---

## Quick Start for CLI Users

```bash
# One-off offline audit of the last 7 days (0 API requests, changes nothing)
npx -y codex-canary report

# Install permanent passive guard (hooks + built-in Skill + detailed summary with backup)
npx -y codex-canary install

# Same install, without touching ~/.codex/config.toml
npx -y codex-canary install --no-summary-config

# Manual 1-request definitive protocol verification (only when you explicitly want proof)
npx -y codex-canary verify

# Clean uninstall
npx -y codex-canary uninstall
```

> **One-time Codex security step:** Codex requires explicit user trust for hooks in `~/.codex/hooks.json`. Open `/hooks` (or accept the trust prompt in Codex CLI / Desktop App) once after installing.

---

## How Passive Detection Works (0 Extra Requests)

`codex-canary` reads local `~/.codex/sessions/**/rollout-*.jsonl` files incrementally (`< 50ms` per hook call) and evaluates four independent behavioral & physical telemetry signals on `gpt-6.3-astra`, plus a **poisoning-resistant personal baseline** per account:

| Signal | Genuine `gpt-6.3-astra` | Silently routed `gpt-5.6-luna` | Role |
|---|---|---|---|
| **Low-token reasoning summary**<br>(`0 < reasoning_tokens < 200` yet non-empty `summary`) | **0 / 3,289 steps (0.0%)**<br>(normal threshold starts at `rt >= 228`) | **108 / 780 steps**<br>(emits summaries as low as `rt = 7`) | **Tier 1 single-step trigger** (optional bonus when `model_reasoning_summary = "detailed"`) |
| **Reasoning-to-Output ratio (`R/O`)** | Median `16.9%` (max `34.5%`) | Min `42.1%`, median `56.9%` | **Tier 2 universal signal** |
| **Adaptive 0-reasoning skip rate** | Median `22.7%` (min `6.4%`) | Median `2.2%` (often `0%`) | **Tier 2 universal signal** |
| **Reasoning speed (`tok/s`)**<br>(exact `Reasoning` item duration) | Median `36.5 tok/s` | Locked at `45.4–49.6 tok/s` | **Physical side-channel + slow-flagship false-positive veto** (`< 40.5 tok/s` prevents flagging genuine deep thinking) |

**Backtest on 77 real multi-week Codex sessions (62 normal + 15 confirmed downgraded):**
- **With `model_reasoning_summary = "detailed"`:** `0 / 62` false positives, `15 / 15` detected — **min step #1, median step #5, max step #11**.
- **Without summaries (`summary = none`):** `0 / 62` false positives, `15 / 15` detected — **median step #10, max step #16**.
- **Short-chat protection:** Combines the active session with a per-account 24-hour sliding window (`windowSteps: 20`) while automatically clearing alarms when the current session shows sustained recovery (`>= 8` healthy steps).

---

## Honest Scope & Manual Protocol Verification (`verify`)

Passive statistical telemetry is an **early-warning radar**, not a cryptographic proof—thresholds can drift if OpenAI updates server-side model routing or summary formatting.

That is why `codex-canary` separates detection into two stages:
1. **Daily protection (0 extra requests):** Passive hooks watch every session silently.
2. **Definitive confirmation (`codex-canary verify`, manual-only):** Sends a single `0.2s` silent WAV `input_audio` request to `https://chatgpt.com/backend-api/codex/responses` using your local `~/.codex/auth.json` (passing OAuth headers via a `0600` ephemeral config so tokens never appear in `ps aux`):
   - **Genuine `gpt-6.3-astra`:** `HTTP 200` + `x-codex-safety-buffering-enabled: true`
   - **Silently downgraded:** `HTTP 400: Audio input is not supported by this model.` + `x-codex-safety-buffering-enabled` absent

---

## Configuration & Custom Integrations

Configuration lives in `~/.codex/codex-canary/config.json`:

```json
{
  "targetModels": ["gpt-6.3-astra"],
  "desktopNotify": true,
  "injectContextOnDegraded": true,
  "onAlertCommand": null,
  "cooldownMinutes": 180,
  "windowSteps": 20,
  "windowHours": 24,
  "baselineDays": 14,
  "lowRtSummaryMaxTokens": 200
}
```

### Statusline Integration (Read-Only Cache)
Every hook execution atomically updates `~/.codex/cache/codex-canary-state.json` with `{ status, accountId, metrics, reasons, checkedAt }`. Any custom CLI statusline can read this file directly to render a warning badge.

### Custom Alert Webhook / Messenger (`onAlertCommand`)
Set `onAlertCommand` (or pass `--on-alert "<cmd>"` to `install`) to pipe structured alert JSON into any notification CLI (`ntfy`, Slack/Discord webhook via `curl`, WeChat push, etc.). `CODEX_CANARY_STATUS`, `CODEX_CANARY_ACCOUNT`, and `CODEX_CANARY_MESSAGE` are also provided as environment variables.

### Exit Codes (`report`, `status`, `verify`)
- `0` — `OK` / `GENUINE` / `INSUFFICIENT`
- `1` — `SUSPECT` / `INCONCLUSIVE` / error
- `2` — `DEGRADED` / `DOWNGRADED`

---

## Privacy & Security

- **100% local by default:** `report`, `status`, and `hook` never make network requests.
- **Zero telemetry:** Nothing is sent to third-party servers.
- **Zero dependencies:** Pure Node.js ESM (`>= 18`), no third-party npm packages.
- **Non-destructive install:** Creates timestamped backups before modifying `hooks.json` or `config.toml`; `codex-canary uninstall` removes all hooks, runtime files, skills, and cached state cleanly.

## License

MIT
