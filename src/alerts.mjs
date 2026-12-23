import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import {
  getAlertLogPath, getCanaryDir, getStatePath, readJsonSafe, writeJsonAtomic,
} from "./config.mjs";

const level = (status) => ({ DEGRADED: 2, SUSPECT: 1 }[status] || 0);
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

export function acknowledge(home, id, now = Date.now()) {
  return transaction(home, () => {
    const state = readThread(home, id);
    if (!state) throw new Error("No Canary record for session " + id);
    if (!state.pending) return state;
    state.acknowledgedAt = new Date(now).toISOString();
    state.acknowledgedLevel = level(state.status);
    state.pending = null;
    writeJsonAtomic(threadPath(home, id), state);
    if (readJsonSafe(getStatePath(home))?.sessionId === id) {
      writeJsonAtomic(getStatePath(home), state);
    }
    return state;
  });
}

export function warningText(pending) {
  const label = pending.status === "DEGRADED"
    ? "Possible Astra → Luna fallback"
    : "Unusual Astra routing signals";
  return "[codex-canary] " + label + " · $codex-canary ack";
}

// Detect and notify on different clocks. Notification cooldowns are per account;
// the in-app reminder belongs to a particular conversation and turn.
export function recordAudit(home, audit, input, config, now) {
  return transaction(home, () => {
    const id = audit.sessionId || input.session_id;
    const previous = readThread(home, id);
    const old = previous?.accountId === audit.accountId ? previous : {};
    const turn = input.turn_id || "legacy";
    const event = input.hook_event_name || "PostToolUse";
    const current = level(audit.status);
    const acknowledgedLevel = audit.status === "OK" ? 0 : (old.acknowledgedLevel || 0);
    const fresh = current > Math.max(acknowledgedLevel, level(old.pending?.status)) ||
      (current > 0 && old.status === "OK" && current >= level(old.pending?.status));
    const at = new Date(now).toISOString();
    const pending = fresh ? {
      status: audit.status, at, turnId: turn, tier: audit.tier,
      scope: audit.scope, reasons: audit.reasons,
    } : old.pending || null;
    const repeat = pending && (current || turn === pending.turnId);
    const end = event === "Stop" && repeat && old.lastStopTurn !== turn;
    const show = event === "Stop" ? Boolean(end) : fresh;
    const doc = {
      version: 2, checkedAt: audit.checkedAt, sessionId: id,
      accountId: audit.accountId, planType: audit.planType, sessionFile: audit.sessionFile,
      status: audit.status, scope: audit.scope, tier: audit.tier,
      confidence: audit.confidence, reasons: audit.reasons, metrics: audit.metrics,
      baselineComparison: audit.baselineComparison,
      pending, acknowledgedLevel, acknowledgedAt: fresh ? null : old.acknowledgedAt || null,
      lastStopTurn: end ? turn : old.lastStopTurn || null,
      lastInterruptTurn: old.lastInterruptTurn || null,
    };
    writeJsonAtomic(threadPath(home, id), doc);
    writeJsonAtomic(getStatePath(home), doc); // v1 consumers: latest check, never used for routing
    let external = false;
    if (pending && current === 2) {
      const key = audit.accountId || "thread:" + id;
      const file = path.join(stateDir(home), "accounts", hash(key) + ".json");
      const account = readJsonSafe(file) ?? readJsonSafe(getAlertLogPath(home))?.accounts?.[key];
      const cooldown = (config.cooldownMinutes ?? 180) * 60000;
      if (!account?.lastAlertMs || now - account.lastAlertMs >= cooldown) {
        external = true;
        writeJsonAtomic(file, { lastAlertMs: now, sessionId: id });
      }
    }
    return { doc, show, fresh, external };
  });
}

// No rollout scan here. Interrupt has a short timeout and resumed threads can
// arrive before their log file is available.
export function replayAlert(home, input) {
  const id = input.session_id;
  if (!id || (input.hook_event_name === "SessionStart" && input.source !== "resume")) return null;
  return transaction(home, () => {
    const state = readThread(home, id);
    if (!state?.pending) return null;
    if (input.hook_event_name === "Stop") {
      const turn = input.turn_id || "legacy";
      if (state.lastStopTurn === turn || (state.status === "OK" && state.pending.turnId !== turn)) return null;
      state.lastStopTurn = turn;
      writeJsonAtomic(threadPath(home, id), state);
    }
    if (input.hook_event_name === "Interrupt") {
      const turn = input.turn_id || "legacy";
      if (state.lastInterruptTurn === turn) return null;
      state.lastInterruptTurn = turn;
      writeJsonAtomic(threadPath(home, id), state);
    }
    return { systemMessage: state.status === "OK"
      ? "[codex-canary] Earlier routing alert · $codex-canary ack"
      : warningText(state.pending) };
  });
}
