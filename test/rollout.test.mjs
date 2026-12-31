import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readThread } from "../src/alerts.mjs";
import { auditActiveSession, classifyRecent } from "../src/analyzer.mjs";
import { handleHookEvent } from "../src/hook.mjs";
import { parseRolloutFile } from "../src/rollout.mjs";
import { renderStatus } from "../src/statusline.mjs";

const cli = fileURLToPath(new URL("../bin/codex-canary.mjs", import.meta.url));
const model = "gpt-6.3-astra";
const config = { targetModels: [model], desktopNotify: false };
const row = (type, payload) => JSON.stringify({ type, payload }) + "\n";
const usage = { output_tokens: 100, reasoning_output_tokens: 10 };
const record = (id, name = model) => row("token_usage_record", { model: name, response_id: String(id), usage });
const records = n => Array.from({ length: n }, (_, i) => record(i)).join("");

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "canary-rollout-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, "sessions"));
  const file = path.join(home, "sessions", "rollout-one.jsonl");
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {
    env: { ...process.env, CODEX_HOME: home, CODEX_THREAD_ID: "one" }, encoding: "utf8",
  });
  const hook = () => handleHookEvent({
    hook_event_name: "PostToolUse", session_id: "one", transcript_path: file,
  }, { codexHome: home, config, dryNotify: true });
  return { home, file, run, hook };
}

test("incremental UTF-8 reads resume across partial records, preserving dedup and reasoning state", t => {
  const { home, file } = fixture(t);
  const prefix = '{"type":"session_meta","payload":{"padding":"';
  const suffix = '","id":"';
  // The first byte of the session ID falls at the end of the first chunk.
  const meta = prefix + "x".repeat(256 * 1024 - 1 - prefix.length - suffix.length) + suffix + '甲"}}\r\n';
  const final = row("event_msg", { type: "token_count", info: {
    last_token_usage: { ...usage, reasoning_output_tokens: 50 }, total_token_usage: { total_tokens: 800 },
  } });
  const snapshot = row("event_msg", { type: "token_count", info: {
    last_token_usage: usage, total_token_usage: { total_tokens: 700 },
  } });
  fs.writeFileSync(file, meta + records(351) + row("turn_context", { turn_id: "turn", model, effort: "high" }) +
    row("response_item", { type: "reasoning", summary: [{ text: "private sentinel" }] }) +
    row("event_msg", { type: "item_completed", item: { type: "Reasoning" }, started_at_ms: 1, completed_at_ms: 1001 }) +
    snapshot.slice(0, 40));

  const readFile = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (p, ...args) => {
    if (p === file) throw Object.assign(new Error("too long"), { code: "ERR_STRING_TOO_LONG" });
    return readFile(p, ...args);
  });
  const audit = () => auditActiveSession(home, file, config);
  const first = audit();
  assert.equal(first.sessionId, "甲");
  assert.equal(first.sequence, 351);
  assert.equal(first.status, "OK");
  const dir = path.join(home, "codex-canary", "state", "rollouts");
  const cache = fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), "utf8");
  assert.doesNotMatch(cache, /private sentinel|xxxxxx/);
  assert.equal(JSON.parse(cache).state.steps.length, 300);

  fs.appendFileSync(file, snapshot.slice(40) + record(0) + snapshot + final.trimEnd());
  const read = fs.readSync;
  let bytes = 0;
  const spy = t.mock.method(fs, "readSync", (...args) => {
    const n = read(...args);
    if (Number.isInteger(args[4])) bytes += n;
    return n;
  });
  const next = audit();
  spy.mock.restore();
  assert.ok(bytes > 0 && bytes < 32 * 1024, "should not reread the committed prefix");
  assert.equal(next.sequence, 352);
  assert.equal(next.duplicates, 2);
  assert.equal(next.status, "DEGRADED");
  assert.equal(next.metrics.reasTpsMedian, 50);
  const full = parseRolloutFile(file, config);
  assert.equal(full.steps.length, 352);
  assert.deepEqual(next.metrics, classifyRecent(full.steps, config).metrics);
  fs.appendFileSync(file, "\n" + record(352));
  assert.equal(audit().sequence, 353);
});

test("a cold scan can pause before hook timeout without publishing partial results", t => {
  const { home, file } = fixture(t);
  fs.writeFileSync(file, records(5) + row("response_item", { output: "x".repeat(600000) }) + record(5));
  const paused = auditActiveSession(home, file, config, { deadline: 0 });
  assert.equal(paused.status, "UNAVAILABLE");
  assert.match(paused.reasons[0], /resume/);
  assert.equal(auditActiveSession(home, file, config).sequence, 6);
});

test("truncation, in-place rewrite, changed models and corrupt cache require fresh scans", t => {
  const { home, file } = fixture(t);
  const audit = (options = config) => auditActiveSession(home, file, options);
  fs.writeFileSync(file, records(12));
  assert.equal(audit().sequence, 12);
  fs.writeFileSync(file, record(1));
  assert.equal(audit().sequence, 1);
  fs.writeFileSync(file, record(1, "other") + record(2) + record(3));
  assert.equal(audit().sequence, 2);
  assert.equal(audit({ targetModels: ["other"] }).sequence, 1);
  const dir = path.join(home, "codex-canary", "state", "rollouts");
  fs.writeFileSync(path.join(dir, fs.readdirSync(dir)[0]), "{");
  assert.equal(audit({ targetModels: ["other"] }).sequence, 1);
});

test("read failures replace cached OK in thread, global and footer views until recovery", t => {
  const { home, file, run, hook } = fixture(t);
  fs.writeFileSync(file, records(5));
  hook();
  const first = readThread(home, "one");
  assert.equal(first.status, "OK");
  fs.appendFileSync(file, record(5));
  const read = fs.readSync;
  const fault = t.mock.method(fs, "readSync", (...args) => {
    if (Number.isInteger(args[4])) throw Object.assign(new Error("unreadable"), { code: "EIO" });
    return read(...args);
  });
  assert.equal(hook(), null);
  assert.equal(hook(), null);
  fault.mock.restore();
  const result = run("status", "--json");
  assert.equal(result.status, 1);
  const state = JSON.parse(result.stdout);
  assert.equal(state.status, "UNAVAILABLE");
  assert.match(state.reasons[0], /EIO/);
  assert.equal(state.checkedAt, null);
  assert.ok(state.failedAt);
  assert.deepEqual(state.lastSuccessfulCheck, { status: "OK", checkedAt: first.checkedAt, sequence: 5 });
  assert.deepEqual(JSON.parse(run("status", "--latest", "--json").stdout), state);
  assert.match(run("status").stdout, /UNAVAILABLE[\s\S]*last successful check: .* OK/);
  assert.match(renderStatus(home, { thread: { id: "one" } }), /unavailable/);
  hook();
  const recovered = readThread(home, "one");
  assert.equal(recovered.sequence, 6);
  assert.equal(recovered.status, "OK");
  assert.equal(recovered.failedAt, undefined);
  assert.equal(recovered.lastSuccessfulCheck, undefined);
});

test("missing and malformed rollouts are unavailable; reports count failures, not filters", t => {
  const { home, file, run, hook } = fixture(t);
  hook();
  assert.equal(readThread(home, "one").lastSuccessfulCheck, null);
  fs.writeFileSync(file, records(5) + "{private text}\n");
  hook();
  const state = readThread(home, "one");
  assert.equal(state.status, "UNAVAILABLE");
  assert.match(state.reasons[0], /Malformed JSONL/);
  assert.doesNotMatch(JSON.stringify(state), /private text/);
  fs.writeFileSync(path.join(home, "sessions", "rollout-other.jsonl"), record(1, "other"));
  const empty = run("report");
  assert.equal(empty.status, 1);
  assert.match(empty.stdout, /skipped 1 rollout/);
  fs.writeFileSync(path.join(home, "sessions", "rollout-ok.jsonl"), records(5));
  const result = run("report", "--json");
  assert.equal(result.status, 1);
  const report = JSON.parse(result.stdout);
  assert.equal(report.skippedFiles, 1);
  assert.equal(report.sessions.length, 1);
  assert.equal(JSON.parse(run("report", "--session", file, "--json").stdout).status, "UNAVAILABLE");
});
