export function buildSkillMarkdown(runnerCommand) {
  return `---
name: codex-canary
disable-model-invocation: true
description: Audit whether OpenAI Codex is silently routing flagship models (e.g. gpt-6.3-astra) to a cheaper fallback model (e.g. gpt-5.6-luna). Invoke explicitly via $codex-canary to inspect routing reports, run a 1-request audio probe, or configure/uninstall codex-canary.
---

# codex-canary

Local audit with optional background audio verification. Check the active thread first.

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
  - A completed HTTP 200 response means audio was accepted.
  - \`HTTP 400: Audio input is not supported by this model\` -> possible fallback. The probe describes a new request only.

- **Uninstall**:
  \`\`\`bash
  ${runnerCommand} uninstall
  \`\`\`

## Guidelines

1. Use \`status --json\` to distinguish local signals, background verification and active alerts. If the audit is \`UNAVAILABLE\`, report the gap and label \`lastSuccessfulCheck\` as historical. Mention any \`skippedFiles\` in offline reports. Run a manual probe only on explicit request.
2. On request, enable background audio checks with \`${runnerCommand} install --auto-verify\` or disable with \`--no-auto-verify\`. Dismiss the desktop banner locally or use ack to close the stored incident.
3. Present the metrics clearly (reasoning-to-output ratio \`R/O\`, 0-reasoning skip rate, reasoning tok/s, and any low-token reasoning summary triggers) alongside the verdict.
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
