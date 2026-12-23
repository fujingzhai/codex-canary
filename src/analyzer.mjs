import path from "node:path";
import { getBaselineCachePath, readJsonSafe, writeJsonAtomic } from "./config.mjs";
import { findRolloutFiles, parseRolloutFile, peekSessionMeta } from "./rollout.mjs";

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
  const reasons = [];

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

  // Tier 1: Single-step high-precision anomaly on gpt-6.3-astra
  // Empirically 0 / 3,289 normal steps vs 108 / 780 degraded steps.
  if (metrics.lowRtSummaryCount >= 1) {
    reasons.push(
      `low_rt_summary: ${metrics.lowRtSummaryCount} step(s) emitted reasoning summary at rt < ${lowRtSummaryMaxTokens} (min rt=${metrics.lowRtSummaryMinRt})`
    );
    if (metrics.ro >= 0.35) {
      reasons.push(`elevated R/O ratio (${(metrics.ro * 100).toFixed(1)}%)`);
    }
    if (metrics.reasTpsCount >= 3 && metrics.reasTpsMedian >= 43.5) {
      reasons.push(`fast nano-class reasoning speed (${metrics.reasTpsMedian.toFixed(1)} tok/s)`);
    }
    return {
      status: "DEGRADED",
      tier: "tier1_low_rt_summary",
      confidence: metrics.lowRtSummaryCount >= 2 || metrics.ro >= 0.30 ? "high" : "medium-high",
      reasons,
      metrics,
      baseline,
      baselineComparison,
    };
  }

  if (metrics.count < 5) {
    return {
      status: "INSUFFICIENT",
      tier: null,
      confidence: "none",
      reasons: [`Only ${metrics.count} step(s) observed; need >= 5 steps for statistical audit`],
      metrics,
      baseline,
      baselineComparison,
    };
  }

  // Flagship heavy-reasoning speed veto: true gpt-6.3-astra thinking hard runs ~20-40 tok/s
  const slowFlagshipVeto =
    metrics.reasTpsCount >= 3 && metrics.reasTpsMedian < 40.5;

  if (!slowFlagshipVeto) {
    // Tier 2a: Summary-assisted convergence
    if (
      metrics.zeroReasRate <= 0.12 &&
      metrics.ro >= 0.35 &&
      metrics.summaryRate >= 0.25
    ) {
      reasons.push(
        `high R/O (${(metrics.ro * 100).toFixed(1)}%), near-zero 0-reasoning skip (${(metrics.zeroReasRate * 100).toFixed(1)}%), elevated summary rate (${(metrics.summaryRate * 100).toFixed(1)}%)`
      );
      if (metrics.reasTpsCount >= 3) {
        reasons.push(`reasoning speed ${metrics.reasTpsMedian.toFixed(1)} tok/s`);
      }
      return {
        status: "DEGRADED",
        tier: "tier2_multi_signal",
        confidence: "high",
        reasons,
        metrics,
        baseline,
        baselineComparison,
      };
    }

    // Tier 2b: Summary-free convergence (R/O + 0-reasoning + nano-class speed)
    if (
      metrics.zeroReasRate <= 0.10 &&
      metrics.ro >= 0.38 &&
      metrics.reasTpsCount >= 3 &&
      metrics.reasTpsMedian >= 43.5
    ) {
      reasons.push(
        `summary-free match: high R/O (${(metrics.ro * 100).toFixed(1)}%), low 0-reasoning (${(metrics.zeroReasRate * 100).toFixed(1)}%), fast reasoning (${metrics.reasTpsMedian.toFixed(1)} tok/s)`
      );
      return {
        status: "DEGRADED",
        tier: "tier2_summary_free_speed",
        confidence: "high",
        reasons,
        metrics,
        baseline,
        baselineComparison,
      };
    }

    // Tier 2c: Longer summary-free & timing-free window
    if (
      metrics.count >= 8 &&
      metrics.zeroReasRate <= 0.10 &&
      metrics.ro >= 0.42 &&
      metrics.roMedian >= 0.27
    ) {
      reasons.push(
        `sustained high R/O (${(metrics.ro * 100).toFixed(1)}%, step median ${(metrics.roMedian * 100).toFixed(1)}%) with low 0-reasoning (${(metrics.zeroReasRate * 100).toFixed(1)}%)`
      );
      return {
        status: "DEGRADED",
        tier: "tier2_sustained_ro",
        confidence: "medium-high",
        reasons,
        metrics,
        baseline,
        baselineComparison,
      };
    }

    // Tier 3: Personal self-baseline regime shift (generalizes to future models / custom efforts)
    if (
      baseline &&
      baseline.sessionCount >= 5 &&
      metrics.count >= 8 &&
      baseline.roMedian > 0.02 &&
      metrics.ro >= Math.max(0.38, baseline.roMedian * 2.3) &&
      metrics.zeroReasRate <= Math.max(0.10, baseline.zeroReasMedian * 0.35) &&
      (metrics.reasTpsCount < 3 ||
        baseline.reasTpsMedian === null ||
        metrics.reasTpsMedian >= Math.max(41.0, baseline.reasTpsMedian * 1.12))
    ) {
      reasons.push(
        `sharp shift vs personal baseline: R/O ${(baseline.roMedian * 100).toFixed(1)}% -> ${(metrics.ro * 100).toFixed(1)}% (${(metrics.ro / baseline.roMedian).toFixed(1)}x), 0-reasoning ${(baseline.zeroReasMedian * 100).toFixed(1)}% -> ${(metrics.zeroReasRate * 100).toFixed(1)}%`
      );
      return {
        status: "DEGRADED",
        tier: "tier3_baseline_shift",
        confidence: "medium-high",
        reasons,
        metrics,
        baseline,
        baselineComparison,
      };
    }

    // Early warning: SUSPECT
    if (
      (metrics.zeroReasRate <= 0.10 && metrics.ro >= 0.36) ||
      (baseline &&
        baseline.sessionCount >= 5 &&
        baseline.roMedian > 0.02 &&
        metrics.ro >= Math.max(0.36, baseline.roMedian * 2.2) &&
        metrics.zeroReasRate <= 0.10)
    ) {
      reasons.push(
        `elevated R/O (${(metrics.ro * 100).toFixed(1)}%) and low 0-reasoning (${(metrics.zeroReasRate * 100).toFixed(1)}%)`
      );
      return {
        status: "SUSPECT",
        tier: "suspect_early_warning",
        confidence: "medium",
        reasons,
        metrics,
        baseline,
        baselineComparison,
      };
    }
  }

  return {
    status: "OK",
    tier: null,
    confidence: "normal",
    reasons: slowFlagshipVeto
      ? [`normal flagship reasoning speed (${metrics.reasTpsMedian.toFixed(1)} tok/s)`]
      : ["within expected flagship distribution"],
    metrics,
    baseline,
    baselineComparison,
  };
}

const BASELINE_CACHE_TTL_MS = 6 * 3600 * 1000;

function loadOrComputeAccountBaseline(codexHome, accountId, currentRolloutPath, config, nowMs) {
  const cachePath = getBaselineCachePath(codexHome);
  const acctKey = accountId || "default";
  const cache = readJsonSafe(cachePath, { accounts: {} });
  const cached = cache?.accounts?.[acctKey];
  if (cached && nowMs - (cached.computedAtMs || 0) < BASELINE_CACHE_TTL_MS) {
    return cached.baseline ?? null;
  }

  const fileEntries = findRolloutFiles(codexHome, {
    days: Math.max(config.baselineDays || 14, 2),
    maxFiles: 200,
  });
  const parsedList = [];
  for (const entry of fileEntries) {
    if (entry.path === currentRolloutPath) continue;
    const peek = peekSessionMeta(entry.path);
    if (accountId && peek?.accountId && peek.accountId !== accountId) continue;
    const parsed = parseRolloutFile(entry.path, { targetModels: config.targetModels });
    if (parsed?.meta.accountId === accountId && parsed.steps.length >= 5) {
      parsedList.push(parsed);
      if (parsedList.length >= 60) break;
    }
  }

  const baseline = computeBaseline(parsedList, {
    accountId,
    excludePath: currentRolloutPath,
    lowRtSummaryMaxTokens: config.lowRtSummaryMaxTokens,
  });

  try {
    const nextCache = cache && typeof cache === "object" ? cache : { accounts: {} };
    if (!nextCache.accounts) nextCache.accounts = {};
    nextCache.accounts[acctKey] = { computedAtMs: nowMs, baseline };
    writeJsonAtomic(cachePath, nextCache);
  } catch {
    // Non-fatal
  }

  return baseline;
}

/**
 * Audit an active session plus its account's recent cross-session sliding window.
 * Uses a 6-hour baseline cache and only scans recent 24h rollouts when needed,
 * keeping steady-state hook latency around ~10-25ms.
 */
export function auditActiveSession(codexHome, currentRolloutPath, config) {
  const current = parseRolloutFile(currentRolloutPath, {
    targetModels: config.targetModels,
  });
  if (!current) {
    return null;
  }

  const accountId = current.meta.accountId || null;
  const nowMs = Date.now();
  const windowCutoffMs = nowMs - (config.windowHours || 24) * 3600 * 1000;
  const windowStepsLimit = config.windowSteps || 20;

  const baseline = accountId && loadOrComputeAccountBaseline(
    codexHome,
    accountId,
    currentRolloutPath,
    config,
    nowMs
  );

  // A historical Tier 1 hit must not keep a recovered thread red forever.
  // Offline single-session reports still cover the complete log.
  const sessionEval = classifyWindow(current.steps.slice(-windowStepsLimit), {
    baseline,
    lowRtSummaryMaxTokens: config.lowRtSummaryMaxTokens,
  });

  // Fast path: if current session already has >= windowStepsLimit steps or is clearly DEGRADED/recovered,
  // skip scanning older 24h sessions altogether for minimum hook latency.
  const currentClearlyRecovered =
    current.steps.length >= 8 &&
    sessionEval.status === "OK" &&
    sessionEval.metrics.lowRtSummaryCount === 0 &&
    sessionEval.metrics.ro < 0.28 &&
    sessionEval.metrics.zeroReasRate >= 0.12;

  let windowEval = sessionEval;

  if (
    accountId && sessionEval.status !== "DEGRADED" &&
    !currentClearlyRecovered &&
    current.steps.length < windowStepsLimit
  ) {
    const recentEntries = findRolloutFiles(codexHome, {
      days: Math.ceil((config.windowHours || 24) / 24) + 1,
      maxFiles: 40,
    });
    const recentSameAccount = [];
    for (const entry of recentEntries) {
      if (entry.path === currentRolloutPath) continue;
      if (entry.mtimeMs < windowCutoffMs) continue;
      const peek = peekSessionMeta(entry.path);
      if (accountId && peek?.accountId && peek.accountId !== accountId) continue;
      const parsed = parseRolloutFile(entry.path, { targetModels: config.targetModels });
      if (parsed?.meta.accountId === accountId && parsed.steps.length > 0) {
        recentSameAccount.push(parsed);
        if (recentSameAccount.length >= 10) break;
      }
    }

    if (recentSameAccount.length > 0) {
      recentSameAccount.sort((a, b) => a.meta.mtimeMs - b.meta.mtimeMs);
      const combinedSteps = [];
      for (const r of recentSameAccount) {
        for (const s of r.steps) {
          if (!s.tsMs || s.tsMs >= windowCutoffMs) combinedSteps.push(s);
        }
      }
      for (const s of current.steps) combinedSteps.push(s);
      const windowSteps = combinedSteps.slice(-windowStepsLimit);
      windowEval = classifyWindow(windowSteps, {
        baseline,
        lowRtSummaryMaxTokens: config.lowRtSummaryMaxTokens,
      });
    }
  }

  let effective = sessionEval;
  let scope = "session";

  if (sessionEval.status === "DEGRADED") {
    effective = sessionEval;
    scope = "session";
  } else if (currentClearlyRecovered) {
    effective = sessionEval;
    scope = "session";
  } else if (
    sessionEval.status === "INSUFFICIENT" &&
    (windowEval.status === "DEGRADED" || windowEval.status === "SUSPECT" || windowEval.status === "OK")
  ) {
    effective = windowEval;
    scope = "account_window";
  } else if (sessionEval.status === "OK" && windowEval.status === "DEGRADED" && current.steps.length < 8) {
    effective = windowEval;
    scope = "account_window";
  } else if (sessionEval.status === "SUSPECT" && windowEval.status === "DEGRADED") {
    effective = windowEval;
    scope = "account_window";
  }

  return {
    checkedAt: new Date().toISOString(),
    accountId,
    planType: current.meta.planType,
    sessionId: current.meta.sessionId,
    sessionFile: path.basename(currentRolloutPath),
    sessionPath: currentRolloutPath,
    reasoningSummarySetting: current.meta.reasoningSummarySetting,
    status: effective.status,
    scope,
    tier: effective.tier,
    confidence: effective.confidence,
    reasons: effective.reasons,
    metrics: effective.metrics,
    sessionMetrics: sessionEval.metrics,
    windowMetrics: windowEval.metrics,
    baseline,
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
  for (const f of files) {
    const parsed = parseRolloutFile(f.path, {
      targetModels: options.allModels ? null : config.targetModels,
    });
    if (!parsed || parsed.steps.length === 0) continue;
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
    const recentSteps = [];
    let latestPlan = null;
    let latestSummarySetting = null;

    for (const sess of list) {
      if (sess.meta.planType) latestPlan = sess.meta.planType;
      if (sess.meta.reasoningSummarySetting) {
        latestSummarySetting = sess.meta.reasoningSummarySetting;
      }

      if (sess.meta.mtimeMs >= recentWindowCutoff) {
        for (const st of sess.steps) recentSteps.push(st);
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

    // If no steps in last 24h, evaluate the most recent session's tail steps
    const tailSteps =
      recentSteps.length > 0
        ? recentSteps.slice(-(config.windowSteps || 20))
        : list.length > 0
          ? list[list.length - 1].steps.slice(-(config.windowSteps || 20))
          : [];

    const latestSession = list[list.length - 1];
    const latestSessionEval = latestSession
      ? classifyWindow(latestSession.steps, {
          baseline,
          lowRtSummaryMaxTokens: config.lowRtSummaryMaxTokens,
        })
      : null;

    let acctEval = classifyWindow(tailSteps, {
      baseline,
      lowRtSummaryMaxTokens: config.lowRtSummaryMaxTokens,
    });

    // Respect recovery on latest session if clearly healthy
    if (
      latestSession &&
      latestSession.steps.length >= 8 &&
      latestSessionEval?.status === "OK" &&
      latestSessionEval.metrics.lowRtSummaryCount === 0 &&
      latestSessionEval.metrics.ro < 0.28 &&
      latestSessionEval.metrics.zeroReasRate >= 0.12
    ) {
      acctEval = latestSessionEval;
    }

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
    accounts,
    sessions,
  };
}
