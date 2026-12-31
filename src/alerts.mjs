import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  getCanaryDir, getStatePath, readJsonSafe, writeJsonAtomic,
} from "./config.mjs";


const stateDir = (home) => path.join(getCanaryDir(home), "state");
const threadsDir = (home) => path.join(stateDir(home), "threads");
const hash = (text) => createHash("sha256").update(text).digest("hex");

export function threadPath(home, id) {
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
    throw new Error("Expected a Codex session ID.");
  }
  return path.join(threadsDir(home), "thread-" + id + ".json");
}

export function readThread(home, id) {
  const doc = readJsonSafe(threadPath(home, id));
  return doc?.sessionId === id ? doc : null;
}

export function pendingThreads(home) {
  if (!fs.existsSync(threadsDir(home))) return [];
  return fs.readdirSync(threadsDir(home)).flatMap((file) => {
    const id = /^thread-([a-zA-Z0-9_-]{1,128})\.json$/.exec(file)?.[1];
    const state = id && readThread(home, id);
    return state?.pending ? [state] : [];
  }).sort((a, b) => String(b.pending.at).localeCompare(String(a.pending.at)));
}

// Only hold this across small JSON reads and atomic renames. Parallel hooks and
// "ack" must not both consume a notification or clobber each other's changes.
function transaction(home, action) {
  const dir = stateDir(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = path.join(dir, ".lock");
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; ; i++) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== "EEXIST" || i >= 100) throw error;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 30000) fs.rmdirSync(lock);
      } catch (err) {
        if (err.code !== "ENOENT") throw err;
      }
      Atomics.wait(wait, 0, 0, 5);
    }
  }
  try { return action(); }
  finally { fs.rmdirSync(lock); }
}

const iso = ms => new Date(ms).toISOString();
const probedModel = "gpt-6.3-astra";
const minute = 60_000;
const accountPath = (home, acct) =>
  path.join(stateDir(home), "accounts", hash(acct + "/" + probedModel) + ".json");

function save(home, doc, latest = false) {
  writeJsonAtomic(threadPath(home, doc.sessionId), doc);
  if (latest || readJsonSafe(getStatePath(home))?.sessionId === doc.sessionId) {
    writeJsonAtomic(getStatePath(home), doc);
  }
}

function clearAlert(doc, now, resolution) {
  if (doc.pending) {
    doc.lastAlert = { ...doc.pending, resolution, closedAt: iso(now) };
    doc.pending = null;
  }
  doc.delivery = {};
}

export function acknowledge(home, id, now = Date.now()) {
  return transaction(home, () => {
    const doc = readThread(home, id);
    if (!doc) throw new Error("No Canary record for session " + id);
    if (!doc.pending) return doc;
    clearAlert(doc, now, "acknowledged");
    doc.acknowledgedAt = iso(now);
    save(home, doc);
    return doc;
  });
}

// A pending 0.2 alert may be account evidence belonging to a different thread.
export function migrateAlerts(home, autoVerify) {
  return transaction(home, () => {
    for (const doc of pendingThreads(home)) {
      if (doc.version >= 3 && (!autoVerify || doc.pending.verified)) continue;
      if (autoVerify || doc.scope === "account_window" || doc.pending.scope === "account_window" ||
          doc.status === "OK" || doc.pending.status === "SUSPECT") {
        clearAlert(doc, Date.now(), "archived on upgrade");
        doc.status = "INSUFFICIENT";
        save(home, doc);
      }
    }
  });
}

export function warningText(pending) {
  return "[codex-canary] " + (pending.verified
    ? "Audio input rejected · possible Astra fallback"
    : "Possible fallback · local signals only") + " · $codex-canary ack";
}

function openAlert(doc, now, verified) {
  const evidence = verified && doc.probeEvidence || doc;
  if (doc.acknowledgedAt || doc.pending) return;
  doc.status = "DEGRADED";
  doc.pending = {
    id: randomUUID(), status: doc.status, at: iso(now), turnId: evidence.turnId,
    tier: evidence.tier, scope: "session", verified, metrics: evidence.metrics,
    reasons: verified ? ["Probe rejected audio input (HTTP 400)", ...evidence.reasons] : evidence.reasons,
  };
  doc.delivery = {};
}

// Only independent detections may join a running probe. A previous rejection is
// never copied to another conversation. A successful check can silence weak noise.
function planProbe(home, doc, config, now) {
  const { accountId, model, sessionId } = doc;
  if (!accountId || model !== probedModel) {
    doc.probeState = "unsupported account or model";
    return null;
  }
  const file = accountPath(home, accountId);
  const ledger = readJsonSafe(file, {});
  const recent = (ledger.requests || []).filter(r => r.at > now - 1440 * minute);
  const busy = ledger.job && ledger.job.until > now;
  const strength = doc.tier === "tier1_low_rt_summary" ? 3 : doc.localStatus === "DEGRADED" ? 2 : 1;
  const interval = Math.max(1, Number(config.probeIntervalMinutes) || 15) * minute;
  if (doc.pending?.verified && doc.probe?.verdict === "DOWNGRADED" &&
      now - doc.probe.at < interval) {
    doc.probeState = "cached";
    return null;
  }
  if (!busy) {
    const cap = Math.max(0, Math.floor(Number(config.maxProbesPerDay ?? 12)));
    const last = recent.at(-1);
    const elapsed = now - (last?.at || 0);
    const escalation = strength > (last?.strength || 0);
    const retry = last && !["GENUINE", "DOWNGRADED"].includes(last.verdict);
    if (last && ((retry && elapsed < minute) ||
        (last.verdict === "GENUINE" && !escalation && elapsed < interval))) {
      doc.probeState = retry ? "retry deferred" : "cached";
      if (!retry && last.verdict === "GENUINE") doc.probe = { ...last, checkedAt: iso(last.at) };
      doc.probeId = null;
      return null;
    }
    if (!Number.isFinite(cap) || recent.length >= cap || (strength === 1 && cap >= 4 && recent.length >= cap - 2)) {
      doc.probeState = "daily budget";
      return null;
    }
    ledger.job = { id: randomUUID(), until: now + 45_000, threads: [] };
    recent.push({ id: ledger.job.id, at: now, strength, verdict: "RUNNING" });
    ledger.requests = recent;
  }
  const job = ledger.job;
  if (!job.threads.includes(sessionId)) job.threads.push(sessionId);
  const request = ledger.requests.at(-1);
  request.strength = Math.max(request.strength, strength);
  if (doc.probeId !== job.id) {
    doc.probeEvidence = { tier: doc.tier, reasons: doc.reasons, turnId: doc.turnId, metrics: doc.metrics };
  }
  doc.probeStartedAt = job.until - 45_000;
  doc.probeId = job.id;
  doc.probeState = "checking";
  writeJsonAtomic(file, ledger);
  return busy ? null : { accountId, model, id: job.id };
}

function reserveDelivery(doc, config, now) {
  if (!doc.pending) return null;
  const channels = [];
  const repeat = Number(config.cooldownMinutes) * minute;
  for (const channel of ["desktop", "command"]) {
    if (!(channel === "desktop" ? config.desktopNotify : config.onAlertCommand)) continue;
    const d = doc.delivery[channel] ||= {};
    if (d.until > now || (d.sentAt && (!(repeat > 0) || now - d.sentAt < repeat))) continue;
    if (d.failures >= 3) continue;
    d.until = now + 90_000;
    channels.push(channel);
  }
  return channels.length ? { sessionId: doc.sessionId, incident: doc.pending.id, channels } : null;
}

export function reportDelivery(home, job, channel, ok, now = Date.now()) {
  return transaction(home, () => {
    const doc = readThread(home, job.sessionId);
    if (!doc?.pending || doc.pending.id !== job.incident) return;
    const d = doc.delivery[channel];
    if (ok) doc.delivery[channel] = { sentAt: now, failures: 0 };
    else {
      d.failures = (d.failures || 0) + 1;
      d.until = now + (d.failures === 1 ? 15_000 : minute);
      d.failedAt = now;
    }
    save(home, doc);
  });
}

export function retryDelivery(home, job, config, now = Date.now()) {
  return transaction(home, () => {
    const doc = readThread(home, job.sessionId);
    if (!doc?.pending || doc.pending.id !== job.incident) return null;
    const delivery = reserveDelivery(doc, config, now);
    if (delivery) save(home, doc);
    return delivery;
  });
}

export function completeProbe(home, job, result, config, now = Date.now()) {
  return transaction(home, () => {
    const file = accountPath(home, job.accountId);
    const ledger = readJsonSafe(file, {});
    if (ledger.job?.id !== job.id || ledger.job.until < now) return [];
    const request = ledger.requests.at(-1);
    const matched = result.accountId === job.accountId && result.model === probedModel;
    const rejected = matched && result.verdict === "DOWNGRADED" && result.httpStatus === 400;
    const accepted = matched && result.verdict === "GENUINE" && result.completed;
    const verdict = rejected ? "DOWNGRADED" : accepted ? "GENUINE" : "INCONCLUSIVE";
    Object.assign(request, { verdict, httpStatus: result.httpStatus ?? null, usage: result.usage ?? null });
    const deliveries = [];
    for (const id of ledger.job.threads) {
      const doc = readThread(home, id);
      if (doc?.probeId !== job.id || doc.accountId !== job.accountId || !doc.autoVerify) continue;
      doc.probeId = null;
      doc.probe = { ...request, checkedAt: iso(now) };
      doc.probeState = verdict;
      if (rejected) {
        openAlert(doc, now, true);
        const delivery = reserveDelivery(doc, config, now);
        if (delivery) deliveries.push(delivery);
      } else if (accepted) {
        clearAlert(doc, now, "audio accepted");
        doc.status = "OK";
      } else if (!doc.pending) doc.status = "INCONCLUSIVE";
      // A background probe cannot repair a gap in local telemetry.
      if (doc.failedAt) doc.status = "UNAVAILABLE";
      delete doc.probeEvidence;
      save(home, doc);
    }
    delete ledger.job;
    writeJsonAtomic(file, ledger);
    return deliveries;
  });
}

// Deliver the UI notice once. Dismissing a native desktop banner has no
// callback, so ordinary later turns must not recreate that banner.
function takeNotice(doc, input) {
  const p = doc.pending;
  if (!p) return false;
  if (p.announced) {
    if (p.announced === "PostToolUse" && input.hook_event_name === "Stop" &&
        p.announcedTurn === input.turn_id) {
      p.announced = "Stop";
      return true;
    }
    return false;
  }
  if (input.hook_event_name === "SessionStart" && input.source !== "resume") return false;
  p.announced = input.hook_event_name || "PostToolUse";
  p.announcedTurn = input.turn_id;
  return true;
}

// Preserve pending incidents, delivery and probe bookkeeping. A failed read
// is neither a new observation nor evidence that an incident has recovered.
export function recordAuditFailure(home, id, reason, now) {
  if (!id) return;
  transaction(home, () => {
    const doc = readThread(home, id) || { sessionId: id, pending: null };
    if (Date.parse(doc.checkedAt || doc.failedAt) > now) return;
    if (!doc.failedAt) {
      doc.lastSuccessfulCheck = doc.checkedAt
        ? { checkedAt: doc.checkedAt, status: doc.status, sequence: doc.sequence }
        : null;
    }
    Object.assign(doc, {
      status: "UNAVAILABLE", localStatus: "UNAVAILABLE", failedAt: iso(now), checkedAt: null,
      reasons: [reason], metrics: null, confidence: "none", tier: null, baselineComparison: null,
    });
    save(home, doc, true);
  });
}

export function recordAudit(home, audit, input, config, now) {
  return transaction(home, () => {
    const id = audit.sessionId || input.session_id;
    const previous = readThread(home, id);
    if (Date.parse(previous?.failedAt) > now) return { doc: previous, show: false };
    const auto = config.autoVerify === true;
    const old = previous?.version === 3 && previous.accountId === audit.accountId &&
      previous.model === audit.model && previous.autoVerify === auto ? previous : {};
    if (!old.failedAt && old.observedAt && (!audit.observedAt || old.observedAt > audit.observedAt)) {
      return { doc: old, show: false };
    }
    const doc = {
      ...old, lastAlert: old.lastAlert || (previous?.accountId === audit.accountId ? previous?.lastAlert : null),
      version: 3, checkedAt: audit.checkedAt, sessionId: id,
      accountId: audit.accountId, planType: audit.planType, sessionFile: audit.sessionFile,
      model: audit.model, turnId: input.turn_id, sequence: audit.sequence,
      observedAt: audit.observedAt, duplicates: audit.duplicates,
      localStatus: audit.status, scope: "session", tier: audit.tier,
      confidence: audit.confidence, reasons: audit.reasons, metrics: audit.metrics,
      baselineComparison: audit.baselineComparison, pending: old.pending || null,
      autoVerify: auto, status: audit.status, delivery: old.delivery || {},
    };
    delete doc.failedAt;
    delete doc.lastSuccessfulCheck;
    const changed = !old.version || old.sequence !== doc.sequence || old.observedAt !== doc.observedAt;
    let probe = null;
    if (audit.status === "OK") {
      // Distinct observations only. Repeated hooks over one response cannot
      // manufacture recovery or invalidate an active capability check.
      doc.healthy = (old.healthy || 0) + Number(changed);
      if ((!auto || doc.healthy >= 2 || (doc.metrics.ro < .28 && doc.metrics.zeroReasRate >= .12)) &&
          (!doc.pending?.verified || doc.pending.announced || doc.delivery?.command?.sentAt || doc.delivery?.desktop?.sentAt)) {
        clearAlert(doc, now, "recovered");
        doc.acknowledgedAt = null;
      }
      if (doc.probeState !== "checking" || now - (doc.probeStartedAt || 0) > 45_000) {
        doc.probeState = null;
        doc.probeId = null;
      }
    } else if (audit.status === "SUSPECT" || audit.status === "DEGRADED") {
      doc.healthy = 0;
      if (auto) {
        if (!doc.acknowledgedAt) probe = planProbe(home, doc, config, now);
        doc.status = doc.probeState === "checking" ? "CHECKING"
          : doc.probeState === "cached" && doc.probe?.verdict === "GENUINE" ? "OK"
          : "INCONCLUSIVE";
      } else if (audit.status === "DEGRADED") {
        openAlert(doc, now, false);
      }
    }
    if (doc.pending || doc.acknowledgedAt && doc.probe?.verdict === "DOWNGRADED" &&
        audit.status !== "OK") doc.status = "DEGRADED";
    else if (doc.probeState === "checking") doc.status = "CHECKING";
    const show = takeNotice(doc, input);
    const delivery = reserveDelivery(doc, config, now);
    save(home, doc, true);
    return { doc, show, probe, delivery };
  });
}

export function replayAlert(home, input) {
  const id = input.session_id;
  if (!id) return null;
  return transaction(home, () => {
    const doc = readThread(home, id);
    if (!doc || !takeNotice(doc, input)) return null;
    save(home, doc);
    return { systemMessage: warningText(doc.pending) };
  });
}
