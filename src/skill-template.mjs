export function buildSkillMarkdown(runnerCommand) {
  return `---
name: codex-canary
disable-model-invocation: true
description: Audit whether OpenAI Codex is silently routing flagship models (e.g. gpt-6.3-astra) to a cheaper fallback model (e.g. gpt-5.6-luna). Invoke explicitly via $codex-canary to inspect routing reports, run a 1-request audio probe, or configure/uninstall codex-canary.
---

# codex-canary

Passive, zero-extra-request sentinel for silent model downgrades in OpenAI Codex CLI & Desktop App.

## Commands

Run the installed local runtime directly (no internet needed for offline audits):

- **Offline audit report (0 API requests, reads local \`~/.codex/sessions/\`)**:
  \`\`\`bash
  ${runnerCommand} report
  \`\`\`
  Add \`--days 14\` for a longer window or \`--json\` for structured output.

- **Current thread status**:
  \`\`\`bash
  ${runnerCommand} status
  \`\`\`

- **Pending alerts across threads**: \`${runnerCommand} status --pending\`
- **Acknowledge** only on explicit request: \`${runnerCommand} ack\`. To target a specific thread use \`ack --session <id>\`. Acknowledgement silences the current incident and leaves its detection result intact.
- **Manual 1-request audio check (ONLY when explicitly requested by the user)**:
  \`\`\`bash
  ${runnerCommand} verify
  \`\`\`
  Sends a single 0.2s silent WAV \`input_audio\` request to \`/backend-api/codex/responses\` and checks HTTP status + \`x-codex-safety-buffering-enabled\`.
  - \`HTTP 200\` + \`x-codex-safety-buffering-enabled: true\` -> audio accepted.
  - \`HTTP 400: Audio input is not supported by this model\` + missing header -> possible fallback. The probe describes a new request only.

- **Uninstall**:
  \`\`\`bash
  ${runnerCommand} uninstall
  \`\`\`

## Guidelines

1. Never run \`verify\` automatically on a schedule or without user intent; always start with offline \`report\` unless the user explicitly asked for active verification.
2. Present the metrics clearly (reasoning-to-output ratio \`R/O\`, 0-reasoning skip rate, reasoning tok/s, and any low-token reasoning summary triggers) alongside the verdict.
`;
}

export function buildOpenAiYaml() {
  return `interface:
  display_name: "Codex Canary"
  short_description: "Audit & verify Codex silent model downgrades"
  default_prompt: "Use $codex-canary to run an offline routing audit report."
policy:
  allow_implicit_invocation: false
`;
}
