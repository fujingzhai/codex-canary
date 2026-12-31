import fs from "node:fs";
import path from "node:path";
import { scanRollout } from "./rollout-reader.mjs";

export const MAX_WINDOW_STEPS = 100;
const liveTail = 3 * MAX_WINDOW_STEPS;

export function parseRolloutFile(filePath, options = {}) {
  const { targetModels, codexHome } = options;
  const targetSet = Array.isArray(targetModels) && targetModels.length ? new Set(targetModels) : null;
  try {
    const { state, mtimeMs, paused } = scanRollout(filePath, options,
      (entries, saved) => parseEntries(entries, saved, targetSet, Boolean(codexHome)));
    if (paused) return { unavailable: "Still reading the rollout; the next hook will resume" };
    return {
      meta: { ...state.meta, path: filePath, fileName: path.basename(filePath), mtimeMs },
      steps: state.steps,
      sequence: state.sequence,
    };
  } catch (error) {
    if (!codexHome) return null;
    // Parse errors can quote private rollout text. Expose only the error class/code.
    const reason = error instanceof SyntaxError ? "Malformed JSONL record" : "Could not read the rollout";
    return { unavailable: reason + " (" + (error.code || error.name) + ")" };
  }
}

// Only normalized telemetry crosses the checkpoint boundary. In particular,
// reasoning items and tool output must never be copied into the cache.
function parseEntries(entries, saved = {}, targetSet, live) {
  const meta = saved.meta ?? {
    sessionId: null, accountId: null, cliVersion: null, originator: null,
    timestamp: null, planType: null, reasoningSummarySetting: null,
    duplicates: 0, lastTimestamp: null, rateLimits: null,
  };
  const steps = saved.steps ?? [];
  const seenResponses = new Set(saved.responseIds);
  const modelsSeen = new Set(meta.models);
  let {
    currentModel = null, currentEffort = null, turnId = null,
    summaryCounts = [], totalReasonDur = 0,
    lastTotal = null, awaitingSnapshot = false,
    previousModel = null, segment = 0, sequence = 0,
  } = saved;

  for (const entry of entries) {
    const tsStr = entry.timestamp || null;
    if (tsStr) meta.lastTimestamp = tsStr;

    const type = entry.type;
    const payload = entry.payload;
    if (!payload || typeof payload !== "object") continue;

    if (type === "session_meta") {
      meta.sessionId = payload.session_id || payload.id || meta.sessionId;
      meta.accountId = payload.creator_account_id || meta.accountId;
      meta.cliVersion = payload.cli_version || meta.cliVersion;
      meta.originator = payload.originator || meta.originator;
      meta.timestamp = payload.timestamp || tsStr || meta.timestamp;
      continue;
    }

    if (type === "turn_context" || (type === "event_msg" && payload.type === "task_started")) {
      if (payload.turn_id && payload.turn_id !== turnId) {
        summaryCounts = [];
        totalReasonDur = 0;
        turnId = payload.turn_id;
      }
    }
    if (type === "turn_context") {
      if (payload.model) currentModel = payload.model;
      if (payload.effort !== undefined) currentEffort = payload.effort;
      continue;
    }

    const ptype = payload.type;

    if (type === "event_msg" && ptype === "thread_settings_applied") {
      const ts = payload.thread_settings;
      if (ts && typeof ts === "object") {
        if (ts.model) currentModel = ts.model;
        if (ts.reasoning_effort !== undefined) currentEffort = ts.reasoning_effort;
        if (ts.reasoning_summary) meta.reasoningSummarySetting = ts.reasoning_summary;
      }
      continue;
    }

    if (type === "response_item" && ptype === "reasoning") {
      summaryCounts.push(Array.isArray(payload.summary) ? payload.summary.length : 0);
      continue;
    }

    if (type === "event_msg" && ptype === "item_completed") {
      const item = payload.item;
      if (item && item.type === "Reasoning") {
        const s = Number(payload.started_at_ms);
        const e = Number(payload.completed_at_ms);
        if (Number.isFinite(s) && Number.isFinite(e) && e > s) {
          totalReasonDur += (e - s) / 1000;
        }
      }
      continue;
    }

    // New clients log one usage record per response and may repeat the
    // cumulative snapshot on rate-limit updates. Older clients only log snapshots.
    const record = type === "token_usage_record" || (type === "event_msg" && ptype === "token_usage_record");
    if (record || (type === "event_msg" && ptype === "token_count")) {
      if (payload.rate_limits && typeof payload.rate_limits === "object") {
        if (!live) meta.rateLimits = payload.rate_limits;
        if (payload.rate_limits.plan_type) {
          meta.planType = payload.rate_limits.plan_type;
        }
      }

      const lastUsage = record ? payload.usage : payload.info?.last_token_usage;
      if (!lastUsage) continue;
      const model = record && payload.model || currentModel;
      const total = payload.info?.total_token_usage?.total_tokens;
      const responseId = record && payload.response_id;
      const duplicate = record ? responseId && seenResponses.has(responseId)
        : awaitingSnapshot || (total != null && total === lastTotal);
      if (responseId) seenResponses.add(responseId);
      const lastSnapshotTotal = lastTotal;
      if (total != null) lastTotal = total;
      awaitingSnapshot = record;
      if (duplicate) {
        if (record || total != null && total === lastSnapshotTotal) meta.duplicates++;
        continue;
      }
      if (model !== previousModel) segment++;
      previousModel = model;
      const ot = Number(lastUsage?.output_tokens || 0);
      const rt = Number(lastUsage?.reasoning_output_tokens || 0);

      if (ot > 0 && rt >= 0 && rt <= ot && model) {
        modelsSeen.add(model);
        if (!targetSet || targetSet.has(model)) {
          const rItemCount = summaryCounts.length;
          const hasSummary = summaryCounts.some(count => count > 0);
          const multiSummary = summaryCounts.some(count => count >= 2);
          const reasTps =
            rt >= 30 && totalReasonDur >= 0.3 && rt / totalReasonDur <= 100
              ? rt / totalReasonDur : null;

          const tsMs = tsStr ? Date.parse(tsStr) : NaN;
          sequence++;
          if (live && steps.length >= liveTail * 2) steps.splice(0, liveTail);
          steps.push({
            ts: tsStr,
            tsMs: Number.isFinite(tsMs) ? tsMs : null,
            model, segment, turnId: payload.turn_id || turnId,
            effort: currentEffort || null,
            summarySetting: meta.reasoningSummarySetting,
            ot,
            rt,
            ro: rt / ot,
            rItemCount,
            hasSummary,
            multiSummary,
            // Single-reasoning-item step with low reasoning tokens yet non-empty summary
            singleReasoningItem: rItemCount === 1,
            reasTps,
          });
        }
      }

      summaryCounts = [];
      totalReasonDur = 0;
    }
  }

  meta.models = Array.from(modelsSeen);
  return {
    meta, steps: live ? steps.slice(-liveTail) : steps, sequence,
    currentModel, currentEffort, turnId, summaryCounts, totalReasonDur,
    lastTotal, awaitingSnapshot, previousModel, segment,
    responseIds: live ? Array.from(seenResponses) : [],
  };
}

/**
 * Discover Codex rollout JSONL files under <codexHome>/sessions, sorted newest-first.
 */
export function findRolloutFiles(codexHome, options = {}) {
  const { days = 14, maxFiles = 500 } = options;
  const sessionsRoot = path.join(codexHome, "sessions");
  if (!fs.existsSync(sessionsRoot)) return [];

  const cutoffMs = days > 0 ? Date.now() - days * 86400 * 1000 : 0;
  const results = [];

  function walk(dir, depth) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory() && depth < 4) {
        walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl") && ent.name.startsWith("rollout-")) {
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs >= cutoffMs) {
            results.push({ path: full, mtimeMs: st.mtimeMs, size: st.size });
          }
        } catch {
          // ignore race
        }
      }
    }
  }

  walk(sessionsRoot, 0);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return maxFiles > 0 ? results.slice(0, maxFiles) : results;
}

/**
 * Resolve a rollout file path from hook stdin payload (transcript_path or session_id).
 */
export function resolveSessionRollout(codexHome, { transcriptPath, sessionId } = {}) {
  if (transcriptPath && fs.existsSync(transcriptPath)) {
    return transcriptPath;
  }
  if (sessionId) {
    const files = findRolloutFiles(codexHome, { days: 7, maxFiles: 200 });
    const match = files.find((f) => path.basename(f.path).includes(sessionId));
    if (match) return match.path;
  }
  return null;
}

/**
 * Fast read of only session_meta from first line of a rollout file.
 */
export function peekSessionMeta(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(4096);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    const chunk = buf.toString("utf8", 0, bytesRead);
    const nl = chunk.indexOf("\n");
    const firstLine = nl >= 0 ? chunk.slice(0, nl) : chunk;
    const obj = JSON.parse(firstLine);
    if (obj?.type === "session_meta" && obj.payload) {
      return {
        sessionId: obj.payload.session_id || obj.payload.id || null,
        accountId: obj.payload.creator_account_id || null,
        originator: obj.payload.originator || null,
        timestamp: obj.payload.timestamp || obj.timestamp || null,
      };
    }
  } catch {
    // ignore
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
  return null;
}
