import { auditActiveSession } from "./analyzer.mjs";
import { getCodexHome, loadConfig } from "./config.mjs";
import { recordAudit, replayAlert, warningText } from "./alerts.mjs";
import { queueNotifications } from "./notify.mjs";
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
 * Evaluate hook payload from Codex (`PostToolUse`, `Stop`, `SessionStart`, `Interrupt`),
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

  // Subagent hook inputs can carry the parent session ID.
  if (hookInput?.agent_id) return null;
  if (eventName === "SessionStart" || eventName === "Interrupt") {
    return replayAlert(codexHome, hookInput);
  }
  if (eventName !== "PostToolUse" && eventName !== "Stop") return null;

  // Quick bailout if this turn isn't requesting any watched flagship model
  if (
    requestedModel &&
    Array.isArray(config.targetModels) &&
    config.targetModels.length > 0 &&
    !config.targetModels.includes(requestedModel)
  ) {
    return null;
  }

  const fallback = () => eventName === "Stop" ? replayAlert(codexHome, hookInput) : null;
  const rolloutPath = resolveSessionRollout(codexHome, {
    transcriptPath: hookInput?.transcript_path,
    sessionId: hookInput?.session_id,
  });
  if (!rolloutPath) return fallback();

  const audit = auditActiveSession(codexHome, rolloutPath, config);
  if (!audit) return fallback();
  if (hookInput?.session_id && audit.sessionId && hookInput.session_id !== audit.sessionId) {
    return null;
  }

  const { doc, fresh, external, show } = recordAudit(codexHome, audit, hookInput, config, nowMs);
  if (!doc.pending) return null;
  const systemMessage = warningText(doc.pending);
  const { acct, metricsSummary } = formatShortAlert(audit);
  if (external && !dryNotify && (config.desktopNotify || config.onAlertCommand)) {
    queueNotifications(config, {
      event: "downgrade_suspected", status: audit.status, accountId: audit.accountId,
      planType: audit.planType, sessionId: doc.sessionId, tier: audit.tier,
      metrics: audit.metrics, reasons: audit.reasons, checkedAt: audit.checkedAt,
      message: systemMessage + " (" + acct + ") " + metricsSummary,
    });
  }
  if (!show) return null;
  if (eventName === "PostToolUse" && fresh && audit.status === "DEGRADED" &&
      config.injectContextOnDegraded) {
    return {
      systemMessage,
      hookSpecificOutput: {
        hookEventName: eventName,
        additionalContext: "[codex-canary notice] Briefly flag the suspected model downgrade in your next message. Offer $codex-canary verify. Only run it if the user asks.",
      },
    };
  }
  return { systemMessage };
}
