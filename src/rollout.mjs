import fs from "node:fs";
import path from "node:path";

/**
 * Parse a Codex rollout JSONL file into normalized per-step telemetry.
 * Tolerates trailing partial lines when Codex is actively writing.
 */
export function parseRolloutFile(filePath, options = {}) {
  const { targetModels = null } = options;
  const targetSet =
    Array.isArray(targetModels) && targetModels.length > 0
      ? new Set(targetModels)
      : null;

  let content;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }

  const lines = content.split("\n");
  let meta = {
    path: filePath,
    fileName: path.basename(filePath),
    sessionId: null,
    accountId: null,
    cliVersion: null,
    originator: null,
    timestamp: null,
    planType: null,
    reasoningSummarySetting: null,
  };

  let currentModel = null;
  let currentEffort = null;
  let currentSummarySetting = null;
  let stepReasoningItems = []; // [{ summaryCount, encryptedLen }]
  let stepReasoningDurationsSec = [];
  let lastTimestamp = null;
  let lastRateLimits = null;

  const steps = [];
  const seenResponses = new Set();
  let turnId = null;
  let lastTotal = null;
  let awaitingSnapshot = false;
  let duplicates = 0;
  let segment = 0;
  let previousModel = null;
  const modelsSeen = new Set();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || line[0] !== "{") continue;

    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      // Ignore partially flushed line at EOF
      continue;
    }

    const tsStr = entry.timestamp || null;
    if (tsStr) lastTimestamp = tsStr;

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
        stepReasoningItems = [];
        stepReasoningDurationsSec = [];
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
        if (ts.reasoning_summary) {
          currentSummarySetting = ts.reasoning_summary;
          meta.reasoningSummarySetting = ts.reasoning_summary;
        }
      }
      continue;
    }

    if (type === "response_item" && ptype === "reasoning") {
      const summary = Array.isArray(payload.summary) ? payload.summary : [];
      const encLen =
        typeof payload.encrypted_content === "string"
          ? payload.encrypted_content.length
          : 0;
      stepReasoningItems.push({
        summaryCount: summary.length,
        encryptedLen: encLen,
      });
      continue;
    }

    if (type === "event_msg" && ptype === "item_completed") {
      const item = payload.item;
      if (item && item.type === "Reasoning") {
        const s = Number(payload.started_at_ms);
        const e = Number(payload.completed_at_ms);
        if (Number.isFinite(s) && Number.isFinite(e) && e > s) {
          stepReasoningDurationsSec.push((e - s) / 1000);
        }
      }
      continue;
    }

    // New clients log one usage record per response and may repeat the
    // cumulative snapshot on rate-limit updates. Older clients only log snapshots.
    const record = type === "token_usage_record" || (type === "event_msg" && ptype === "token_usage_record");
    if (record || (type === "event_msg" && ptype === "token_count")) {
      if (payload.rate_limits && typeof payload.rate_limits === "object") {
        lastRateLimits = payload.rate_limits;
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
        if (record || total != null && total === lastSnapshotTotal) duplicates++;
        continue;
      }
      if (model !== previousModel) segment++;
      previousModel = model;
      const ot = Number(lastUsage?.output_tokens || 0);
      const rt = Number(lastUsage?.reasoning_output_tokens || 0);

      if (ot > 0 && rt >= 0 && rt <= ot && model) {
        modelsSeen.add(model);
        if (!targetSet || targetSet.has(model)) {
          const rItemCount = stepReasoningItems.length;
          const hasSummary = stepReasoningItems.some((r) => r.summaryCount > 0);
          const multiSummary = stepReasoningItems.some((r) => r.summaryCount >= 2);
          const totalReasonDur = stepReasoningDurationsSec.reduce((a, b) => a + b, 0);
          const reasTps =
            rt >= 30 && totalReasonDur >= 0.3 && rt / totalReasonDur <= 100
              ? rt / totalReasonDur : null;

          const tsMs = tsStr ? Date.parse(tsStr) : NaN;
          steps.push({
            ts: tsStr,
            tsMs: Number.isFinite(tsMs) ? tsMs : null,
            model, segment, turnId: payload.turn_id || turnId,
            effort: currentEffort || null,
            summarySetting: currentSummarySetting || null,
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

      stepReasoningItems = [];
      stepReasoningDurationsSec = [];
    }
  }

  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(filePath).mtimeMs;
  } catch {
    mtimeMs = Date.now();
  }

  meta.duplicates = duplicates;
  meta.lastTimestamp = lastTimestamp;
  meta.mtimeMs = mtimeMs;
  meta.models = Array.from(modelsSeen);
  meta.rateLimits = lastRateLimits;

  return { meta, steps };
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
