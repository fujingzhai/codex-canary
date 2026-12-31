import { auditActiveSession } from "./analyzer.mjs";
import { getCodexHome, loadConfig } from "./config.mjs";
import { recordAudit, recordAuditFailure, replayAlert, warningText } from "./alerts.mjs";
import { queueWork } from "./notify.mjs";
import { resolveSessionRollout } from "./rollout.mjs";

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

  const unavailable = reason => {
    recordAuditFailure(codexHome, hookInput?.session_id, reason, nowMs);
    return eventName === "Stop" ? replayAlert(codexHome, hookInput) : null;
  };
  // Leave headroom for saving state and returning before Codex's 5s timeout.
  const deadline = Date.now() + 3000;
  const rolloutPath = resolveSessionRollout(codexHome, {
    transcriptPath: hookInput?.transcript_path,
    sessionId: hookInput?.session_id,
  });
  if (!rolloutPath) return unavailable("Rollout not found");

  const audit = auditActiveSession(codexHome, rolloutPath, config, { deadline, nowMs });
  if (audit.status === "UNAVAILABLE") return unavailable(audit.reasons[0]);
  if (hookInput?.session_id && audit.sessionId && hookInput.session_id !== audit.sessionId) {
    return unavailable("Rollout belongs to a different session");
  }

  const { doc, show, delivery, probe } = recordAudit(codexHome, audit, hookInput, config, nowMs);
  if (!dryNotify && (probe || delivery)) queueWork({ codexHome, probe, delivery });
  if (!show) return null;
  const systemMessage = warningText(doc.pending);
  if (eventName === "PostToolUse" && config.injectContextOnDegraded) {
    return {
      systemMessage,
      hookSpecificOutput: {
        hookEventName: eventName,
        additionalContext: systemMessage + ". Use status for evidence.",
      },
    };
  }
  return { systemMessage };
}
