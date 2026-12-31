import path from "node:path";
import { findRolloutFiles, MAX_WINDOW_STEPS, parseRolloutFile } from "./rollout.mjs";

export function median(values) {
  if (!values || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2;
}

export function summarizeSteps(steps, options = {}) {
  const { lowRtSummaryMaxTokens = 200 } = options;
  const count = steps.length;
  if (count === 0) {
    return {
      count: 0,
      sumRt: 0,
      sumOt: 0,
      ro: null,
      roMedian: null,
      zeroReasCount: 0,
      zeroReasRate: null,
      reasoningSteps: 0,
      summarySteps: 0,
      summaryRate: null,
      multiSummarySteps: 0,
      multiSummaryRate: null,
      lowRtSummaryCount: 0,
      lowRtSummaryMinRt: null,
      reasTpsCount: 0,
      reasTpsMedian: null,
      models: [],
      efforts: [],
    };
  }

  let sumRt = 0;
  let sumOt = 0;
  let zeroReasCount = 0;
  let reasoningSteps = 0;
  let summarySteps = 0;
  let multiSummarySteps = 0;
  let lowRtSummaryCount = 0;
  let lowRtSummaryMinRt = null;

  const ros = [];
  const tpsValues = [];
  const models = new Set();
  const efforts = new Set();

  for (const s of steps) {
    sumRt += s.rt;
    sumOt += s.ot;
    ros.push(s.ro);
    if (s.rt === 0) zeroReasCount += 1;
    if (s.rItemCount > 0) {
      reasoningSteps += 1;
      if (s.hasSummary) summarySteps += 1;
      if (s.multiSummary) multiSummarySteps += 1;
    }
    if (
      s.model === "gpt-6.3-astra" &&
      s.singleReasoningItem &&
      s.rt > 0 &&
      s.rt < lowRtSummaryMaxTokens &&
      s.hasSummary
    ) {
      lowRtSummaryCount += 1;
      if (lowRtSummaryMinRt === null || s.rt < lowRtSummaryMinRt) {
        lowRtSummaryMinRt = s.rt;
      }
    }
    if (typeof s.reasTps === "number" && Number.isFinite(s.reasTps)) {
      tpsValues.push(s.reasTps);
    }
    if (s.model) models.add(s.model);
    if (s.effort) efforts.add(s.effort);
  }

  return {
    count,
    sumRt,
    sumOt,
    ro: sumOt > 0 ? sumRt / sumOt : 0,
    roMedian: median(ros),
    zeroReasCount,
    zeroReasRate: zeroReasCount / count,
    reasoningSteps,
    summarySteps,
    summaryRate: reasoningSteps > 0 ? summarySteps / reasoningSteps : 0,
    multiSummarySteps,
    multiSummaryRate: reasoningSteps > 0 ? multiSummarySteps / reasoningSteps : 0,
    lowRtSummaryCount,
    lowRtSummaryMinRt,
    reasTpsCount: tpsValues.length,
    reasTpsMedian: median(tpsValues),
    models: Array.from(models),
    efforts: Array.from(efforts),
  };
}

/**
 * Compute a robust personal baseline from healthy-looking historical sessions
 * of the same account (avoids baseline poisoning when installed after degradation).
 */
export function computeBaseline(parsedSessions, options = {}) {
  const { accountId = null, excludePath = null, lowRtSummaryMaxTokens = 200 } = options;
  const normalCandidates = [];

  for (const sess of parsedSessions) {
    if (!sess || !sess.steps || sess.steps.length < 5) continue;
    if (excludePath && sess.meta?.path === excludePath) continue;
    if (accountId && sess.meta?.accountId && sess.meta.accountId !== accountId) continue;

    const m = summarizeSteps(sess.steps, { lowRtSummaryMaxTokens });
    // Exclude already-degraded sessions so baseline isn't poisoned
    if (m.lowRtSummaryCount > 0) continue;
    if (m.ro >= 0.36 && m.zeroReasRate <= 0.12) continue;

    normalCandidates.push(m);
  }

  if (normalCandidates.length < 3) {
    return null;
  }

  return {
    sessionCount: normalCandidates.length,
    roMedian: median(normalCandidates.map((m) => m.ro)),
    zeroReasMedian: median(normalCandidates.map((m) => m.zeroReasRate)),
    summaryRateMedian: median(normalCandidates.map((m) => m.summaryRate)),
    reasTpsMedian: median(
      normalCandidates.map((m) => m.reasTpsMedian).filter((v) => v !== null)
    ),
  };
}

/**
 * Classify a window of steps into OK / SUSPECT / DEGRADED / INSUFFICIENT.
 */
export function classifyWindow(steps, options = {}) {
  const { baseline = null, lowRtSummaryMaxTokens = 200 } = options;
  const metrics = summarizeSteps(steps, { lowRtSummaryMaxTokens });

  if (metrics.count === 0) {
    return {
      status: "INSUFFICIENT",
      tier: null,
      confidence: "none",
      reasons: ["No target model steps found"],
      metrics,
      baseline,
      baselineComparison: null,
    };
  }

  const baselineComparison =
    baseline && metrics.ro !== null
      ? {
          roRatio: baseline.roMedian > 0.01 ? metrics.ro / baseline.roMedian : null,
          baselineRo: baseline.roMedian,
          baselineZeroReas: baseline.zeroReasMedian,
          baselineReasTps: baseline.reasTpsMedian,
          sessionCount: baseline.sessionCount,
        }
      : null;

  const result = (status, tier, confidence, reason) => ({
    status, tier, confidence, reasons: [reason], metrics, baseline, baselineComparison,
  });
  if (metrics.lowRtSummaryCount) {
    return result("DEGRADED", "tier1_low_rt_summary", "high",
      `low_rt_summary: ${metrics.lowRtSummaryCount} short summary step(s) below ${lowRtSummaryMaxTokens} tokens`);
  }
  if (metrics.count >= 3 && metrics.count < 5 && metrics.zeroReasCount === 0 &&
      metrics.ro >= .55 && metrics.summarySteps >= 2) {
    return result("SUSPECT", "short_session", "low", "Early summary cluster needs corroboration");
  }
  if (metrics.count < 5) {
    return result("INSUFFICIENT", null, "none", "Fewer than five independent responses");
  }

  const slow = m => m.reasTpsCount >= 3 && m.reasTpsMedian < 40.5;
  const fast = m => m.reasTpsCount >= 3 && m.reasTpsMedian >= 43.5;
  const corroborated = m => m.count >= 5 && m.zeroReasRate <= 0.10 && m.ro >= 0.38 &&
    !slow(m) && (fast(m) || (m.summarySteps >= 2 && m.summaryRate >= 0.25));
  const long = options.longSteps?.length > steps.length
    ? summarizeSteps(options.longSteps, { lowRtSummaryMaxTokens }) : metrics;
  if (corroborated(metrics) && corroborated(long)) {
    return result("DEGRADED", fast(metrics) ? "tier2_summary_free_speed" : "tier2_multi_signal",
      "high", `Elevated reasoning corroborated by speed or summaries over ${metrics.count}/${long.count} steps`);
  }

  // A short change inside a long thread must not be hidden by the long window.
  const tail = steps.slice(-5);
  const burst = summarizeSteps(tail);
  const summaryTurns = new Set(tail.filter(s => s.singleReasoningItem && s.hasSummary && s.turnId)
    .map(s => s.turnId));
  if (!burst.zeroReasCount && burst.summarySteps >= 3 && burst.ro >= .40 &&
      burst.roMedian >= .30 && !slow(burst) &&
      ((burst.multiSummarySteps >= 2 && tail.some(s => s.singleReasoningItem && s.multiSummary)) ||
       summaryTurns.size >= 3)) {
    return result("DEGRADED", "tier2_summary_burst", "medium-high",
      "Concentrated reasoning summaries in the last five responses");
  }
  if (!slow(burst) && !burst.zeroReasCount && burst.ro >= .4 && burst.roMedian >= .3) {
    return result("SUSPECT", "weak_burst", "low", "Short change in reasoning share needs corroboration");
  }
  if (!slow(metrics) && metrics.ro >= .36 && metrics.zeroReasRate <= .10) {
    return result("SUSPECT", "weak_ratio", "low",
      "Elevated reasoning share alone is insufficient for an alert");
  }
  return result("OK", null, "normal", "No strong anomaly in this window");
}

export function classifyRecent(steps, config = {}, baseline = null) {
  const size = Math.max(5, Math.min(MAX_WINDOW_STEPS, Math.floor(Number(config.windowSteps) || 20)));
  const last = steps.at(-1);
  let begin = steps.length;
  while (begin > Math.max(0, steps.length - 3 * size)) {
    const s = steps[begin - 1];
    if (s.segment !== last.segment || s.model !== last.model) break;
    begin--;
  }
  const recent = steps.slice(begin);
  return classifyWindow(recent.slice(-size), {
    baseline, lowRtSummaryMaxTokens: config.lowRtSummaryMaxTokens, longSteps: recent,
  });
}

// Keep live hooks independent of other rollouts. Baselines are descriptive
// only, and are computed by the offline report.
export function auditActiveSession(codexHome, currentRolloutPath, config, { deadline, nowMs = Date.now() } = {}) {
  const current = parseRolloutFile(currentRolloutPath, {
    codexHome, deadline, targetModels: config.targetModels,
  });
  if (!current || current.unavailable) {
    return { status: "UNAVAILABLE", reasons: [current?.unavailable || "Could not read or parse the rollout"] };
  }

  const accountId = current.meta.accountId || null;
  const effective = classifyRecent(current.steps, config);
  const last = current.steps.at(-1);
  return {
    checkedAt: new Date(nowMs).toISOString(),
    accountId,
    planType: current.meta.planType,
    sessionId: current.meta.sessionId,
    sessionFile: path.basename(currentRolloutPath),
    sessionPath: currentRolloutPath,
    reasoningSummarySetting: current.meta.reasoningSummarySetting,
    status: effective.status,
    scope: "session",
    sequence: current.sequence,
    model: last?.model || null,
    observedAt: last?.tsMs || null,
    duplicates: current.meta.duplicates,
    tier: effective.tier,
    confidence: effective.confidence,
    reasons: effective.reasons,
    metrics: effective.metrics,
    sessionMetrics: effective.metrics,
    baselineComparison: effective.baselineComparison,
  };
}

/**
 * Full offline report across recent days, grouped by account + chronological sessions.
 */
export function auditHistory(codexHome, config, options = {}) {
  const days = options.days ?? 7;
  const minSteps = options.minSteps ?? 3;
  const accountFilter = options.accountId || null;

  const files = findRolloutFiles(codexHome, {
    days: Math.max(days, config.baselineDays || 14),
    maxFiles: 500,
  });

  const allParsed = [];
  let skippedFiles = 0;
  for (const f of files) {
    const parsed = parseRolloutFile(f.path, {
      targetModels: options.allModels ? null : config.targetModels,
    });
    if (!parsed) {
      skippedFiles++;
      continue;
    }
    if (!parsed.steps.length) continue;
    if (accountFilter && parsed.meta.accountId && !parsed.meta.accountId.startsWith(accountFilter)) {
      continue;
    }
    allParsed.push(parsed);
  }

  // Group by accountId for baseline & sliding window summary
  const byAccount = new Map();
  for (const p of allParsed) {
    const key = p.meta.accountId || "unknown";
    if (!byAccount.has(key)) byAccount.set(key, []);
    byAccount.get(key).push(p);
  }

  const reportCutoffMs = days > 0 ? Date.now() - days * 86400 * 1000 : 0;
  const accounts = [];
  const sessions = [];

  for (const [acct, list] of byAccount.entries()) {
    list.sort((a, b) => a.meta.mtimeMs - b.meta.mtimeMs);
    const baseline = computeBaseline(list, {
      accountId: acct === "unknown" ? null : acct,
      lowRtSummaryMaxTokens: config.lowRtSummaryMaxTokens,
    });

    const recentWindowCutoff = Date.now() - (config.windowHours || 24) * 3600 * 1000;
    const recentSessions = [];
    let latestPlan = null;
    let latestSummarySetting = null;

    for (const sess of list) {
      if (sess.meta.planType) latestPlan = sess.meta.planType;
      if (sess.meta.reasoningSummarySetting) {
        latestSummarySetting = sess.meta.reasoningSummarySetting;
      }

      if (sess.meta.mtimeMs >= recentWindowCutoff) {
        const tail = sess.steps.filter(st => st.tsMs >= recentWindowCutoff);
        if (tail.length) recentSessions.push(tail);
      }

      if (sess.meta.mtimeMs >= reportCutoffMs && sess.steps.length >= minSteps) {
        const evalRes = classifyWindow(sess.steps, {
          baseline,
          lowRtSummaryMaxTokens: config.lowRtSummaryMaxTokens,
        });
        sessions.push({
          accountId: acct,
          planType: sess.meta.planType,
          sessionId: sess.meta.sessionId,
          file: sess.meta.fileName,
          path: sess.meta.path,
          timestamp: sess.meta.timestamp || sess.meta.lastTimestamp,
          mtimeMs: sess.meta.mtimeMs,
          reasoningSummarySetting: sess.meta.reasoningSummarySetting,
          ...evalRes,
        });
      }
    }

    // The account row describes its most recent active thread. Never make
    // a synthetic session out of parallel transcripts, even in offline mode.
    recentSessions.sort((a, b) => a.at(-1).tsMs - b.at(-1).tsMs);
    const latestSession = list.at(-1);
    const acctEval = classifyRecent(recentSessions.at(-1) || latestSession.steps, config, baseline);

    accounts.push({
      accountId: acct,
      planType: latestPlan,
      reasoningSummarySetting: latestSummarySetting,
      sessionCount: list.length,
      lastActiveAt: latestSession?.meta.lastTimestamp || null,
      lastMtimeMs: latestSession?.meta.mtimeMs || 0,
      ...acctEval,
    });
  }

  sessions.sort((a, b) => b.mtimeMs - a.mtimeMs);
  accounts.sort((a, b) => b.lastMtimeMs - a.lastMtimeMs);

  return {
    generatedAt: new Date().toISOString(),
    days,
    targetModels: config.targetModels,
    skippedFiles,
    accounts,
    sessions,
  };
}
