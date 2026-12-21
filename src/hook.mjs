import { auditActiveSession } from "./analyzer.mjs";
import {
  getAlertLogPath,
  getCodexHome,
  getStatePath,
  loadConfig,
  readJsonSafe,
  writeJsonAtomic,
} from "./config.mjs";
import { runCustomAlertCommand, sendDesktopNotification } from "./notify.mjs";
import { resolveSessionRollout } from "./rollout.mjs";

function formatShortAlert(audit) {
  const m = audit.metrics || {};
  const roPct = m.ro !== null ? `${(m.ro * 100).toFixed(1)}%` : "n/a";
  const zrPct =
    m.zeroReasRate !== null ? `${(m.zeroReasRate * 100).toFixed(1)}%` : "n/a";
  const tps =
    m.reasTpsMedian !== null ? `${m.reasTpsMedian.toFixed(1)} tok/s` : "n/a";
  const acct = audit.accountId ? audit.accountId.slice(0, 8) : "unknown";
  const parts = [`R/O=${roPct}`, `0-reas=${zrPct}`, `speed=${tps}`];
  if (m.lowRtSummaryCount > 0) {
    parts.unshift(`low-rt-summary=${m.lowRtSummaryCount} (min rt=${m.lowRtSummaryMinRt})`);
  }
  return {
    acct,
    metricsSummary: parts.join(", "),
  };
}

/**
 * Evaluate hook payload from Codex (`PostToolUse`, `Stop`, `UserPromptSubmit`),
 * update cached state JSON, fire deduplicated desktop/custom alerts, and return
 * a schema-compliant Codex hook response object (or null if silent).
 */
export function handleHookEvent(hookInput, options = {}) {
  const codexHome = options.codexHome || getCodexHome();
  const config = options.config || loadConfig(codexHome);
  const nowMs = options.nowMs ?? Date.now();
  const dryNotify = Boolean(options.dryNotify);

  const eventName = hookInput?.hook_event_name || "PostToolUse";
  const requestedModel = hookInput?.model || null;

  // Quick bailout if this turn isn't requesting any watched flagship model
  if (
    requestedModel &&
    Array.isArray(config.targetModels) &&
    config.targetModels.length > 0 &&
    !config.targetModels.includes(requestedModel)
  ) {
    return null;
  }

  const rolloutPath = resolveSessionRollout(codexHome, {
    transcriptPath: hookInput?.transcript_path,
    sessionId: hookInput?.session_id,
  });
  if (!rolloutPath) {
    return null;
  }

  const audit = auditActiveSession(codexHome, rolloutPath, config);
  if (!audit) {
    return null;
  }

  // Persist lightweight state snapshot for statuslines and `codex-canary status`
  const statePath = getStatePath(codexHome);
  const stateDoc = {
    version: 1,
    checkedAt: audit.checkedAt,
    accountId: audit.accountId,
    planType: audit.planType,
    sessionId: audit.sessionId,
    sessionFile: audit.sessionFile,
    status: audit.status,
    scope: audit.scope,
    tier: audit.tier,
    confidence: audit.confidence,
    reasons: audit.reasons,
    metrics: audit.metrics,
    baselineComparison: audit.baselineComparison,
  };
  try {
    writeJsonAtomic(statePath, stateDoc);
  } catch {
    // Non-fatal
  }

  if (audit.status !== "DEGRADED" && audit.status !== "SUSPECT") {
    return null;
  }

  // Cooldown / deduplication per (accountId, sessionId, status)
  const alertLogPath = getAlertLogPath(codexHome);
  const history = readJsonSafe(alertLogPath, { accounts: {}, sessions: {} });
  if (!history.accounts) history.accounts = {};
  if (!history.sessions) history.sessions = {};

  const acctKey = audit.accountId || "default";
  const sessKey = audit.sessionId || audit.sessionFile || "default";
  const cooldownMs = (config.cooldownMinutes || 180) * 60 * 1000;

  const prevAcct = history.accounts[acctKey] || {};
  const prevSess = history.sessions[sessKey] || {};

  const escalated =
    audit.status === "DEGRADED" && prevAcct.status !== "DEGRADED";
  const accountCooldownExpired =
    !prevAcct.lastAlertMs || nowMs - prevAcct.lastAlertMs >= cooldownMs;
  const sessionAlreadyWarned =
    prevSess.status === audit.status ||
    (prevSess.status === "DEGRADED" && audit.status === "SUSPECT");

  const shouldNotifyExternal =
    audit.status === "DEGRADED" && (escalated || accountCooldownExpired);
  const shouldEmitInUi =
    !sessionAlreadyWarned || escalated || accountCooldownExpired;

  if (!shouldEmitInUi && !shouldNotifyExternal) {
    return null;
  }

  const { acct, metricsSummary } = formatShortAlert(audit);
  const tag =
    audit.status === "DEGRADED"
      ? "[codex-canary] SILENT DOWNGRADE SUSPECTED"
      : "[codex-canary] Routing anomaly";
  const systemMessage =
    audit.status === "DEGRADED"
      ? `${tag} (${acct}): session behavior matches cheaper fallback (gpt-5.6-luna) instead of ${requestedModel || "gpt-6.3-astra"} — ${metricsSummary}. Type "$codex-canary verify" in chat (or run "codex-canary verify") for a 1-request audio proof.`
      : `${tag} (${acct}): unusual reasoning telemetry (${metricsSummary}). Keep watching or type "$codex-canary verify" to confirm.`;

  // Record alert timestamps before external notifications
  if (shouldNotifyExternal) {
    history.accounts[acctKey] = {
      status: audit.status,
      lastAlertMs: nowMs,
      lastAlertAt: new Date(nowMs).toISOString(),
      sessionId: audit.sessionId,
    };
  }
  if (shouldEmitInUi) {
    history.sessions[sessKey] = {
      status: audit.status,
      lastAlertMs: nowMs,
    };
  }
  try {
    writeJsonAtomic(alertLogPath, history);
  } catch {
    // Non-fatal
  }

  if (shouldNotifyExternal && !dryNotify) {
    if (config.desktopNotify) {
      sendDesktopNotification(
        "Codex Canary: Silent Downgrade Suspected",
        `Account ${acct} shows fallback model behavior (${metricsSummary}). Run codex-canary verify to confirm.`
      );
    }
    if (config.onAlertCommand) {
      runCustomAlertCommand(config.onAlertCommand, {
        event: "downgrade_suspected",
        status: audit.status,
        accountId: audit.accountId,
        planType: audit.planType,
        sessionId: audit.sessionId,
        tier: audit.tier,
        metrics: audit.metrics,
        reasons: audit.reasons,
        message: systemMessage,
        checkedAt: audit.checkedAt,
      });
    }
  }

  if (!shouldEmitInUi) {
    return null;
  }

  // Build schema-compliant hook output:
  // NOTE: `Stop` hook schema forbids `hookSpecificOutput` (`additionalProperties: false`).
  // Only `PostToolUse` / `UserPromptSubmit` support `hookSpecificOutput.additionalContext`.
  const supportsAdditionalContext =
    eventName === "PostToolUse" || eventName === "UserPromptSubmit";

  if (
    supportsAdditionalContext &&
    audit.status === "DEGRADED" &&
    config.injectContextOnDegraded
  ) {
    return {
      systemMessage,
      hookSpecificOutput: {
        hookEventName: eventName,
        additionalContext: `[codex-canary notice] Passive local audit detected high-confidence silent downgrade signatures on this session (${metricsSummary}). Briefly inform the user at the top of your next message that codex-canary flagged a suspected silent model downgrade and offer to run \`codex-canary verify\` if they want confirmation.`,
      },
    };
  }

  return { systemMessage };
}
