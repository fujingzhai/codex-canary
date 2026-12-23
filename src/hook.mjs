import { auditActiveSession } from "./analyzer.mjs";
import { getCodexHome, loadConfig } from "./config.mjs";
import { recordAudit, replayAlert, warningText } from "./alerts.mjs";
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
