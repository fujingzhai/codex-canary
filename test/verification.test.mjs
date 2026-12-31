import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import {
  acknowledge, completeProbe, pendingThreads, readThread, recordAudit, recordAuditFailure,
  replayAlert, reportDelivery, retryDelivery, threadPath,
} from "../src/alerts.mjs";
import { auditActiveSession, classifyRecent } from "../src/analyzer.mjs";
import { loadConfig, writeJsonAtomic } from "../src/config.mjs";
import { installCanary } from "../src/installer.mjs";
import { parseRolloutFile } from "../src/rollout.mjs";
import { interpretAudioProbeResult, runAudioVerifyProbe } from "../src/verify.mjs";

const model = "gpt-6.3-astra";
const accountId = "test-account";
const config = { autoVerify: true, desktopNotify: true, onAlertCommand: "fixture" };
const input = { hook_event_name: "Stop", turn_id: "turn" };
const t0 = Date.now();
const bad = { verdict: "DOWNGRADED", httpStatus: 400, model, accountId };
const good = { verdict: "GENUINE", completed: true, httpStatus: 200, model, accountId,
  usage: { input: 28, output: 5, total: 33 } };
function temp(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "canary verify "));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}
function emit(home, id, status = "DEGRADED", dt = 0, options = {}, settings = config) {
  const now = t0 + dt;
  return recordAudit(home, {
    sessionId: id, model, accountId, checkedAt: new Date(now).toISOString(), observedAt: now,
    status, tier: "sample", metrics: {}, reasons: [], ...options,
  }, input, settings, now);
}
test("coalescing requires independent suspicion and only explicit rejection opens an incident", t => {
  const h = temp(t);
  const first = emit(h, "a", "SUSPECT");
  assert.ok(first.probe);
  assert.equal(first.delivery, null);
  assert.equal(first.show, false);
  assert.equal(emit(h, "b").probe, null);
  assert.equal(emit(h, "c", "INSUFFICIENT").probe, null);
  assert.equal(emit(h, "d", "OK").probe, null);
  assert.equal(pendingThreads(h).length, 0);
  const jobs = completeProbe(h, first.probe, bad, config, t0 + 5);
  assert.equal(jobs.length, 2);
  assert.equal(pendingThreads(h).length, 2);
  assert.equal(readThread(h, "c").pending, null);
  assert.equal(readThread(h, "d").pending, null);
  assert.equal(completeProbe(h, first.probe, bad, config, t0 + 10).length, 0);
  const resume = { session_id: "b", hook_event_name: "SessionStart", source: "resume" };
  assert.match(replayAlert(h, resume).systemMessage, /Audio input rejected/);
  assert.equal(replayAlert(h, resume), null);
  assert.equal(emit(h, "b", "DEGRADED", 100).show, false);
  assert.ok(emit(h, "e", "DEGRADED", 150).probe);
  acknowledge(h, "a");
  assert.equal(readThread(h, "a").pending, null);
  assert.equal(emit(h, "a", "DEGRADED", 180).probe, null);
  assert.ok(readThread(h, "b").pending);
});
test("a late probe cannot mask an unavailable audit or lose the incident", t => {
  const h = temp(t);
  const { probe } = emit(h, "a");
  emit(h, "b");
  recordAuditFailure(h, "a", "read failed", t0 + 1);
  completeProbe(h, probe, bad, config, t0 + 2);
  assert.equal(readThread(h, "a").status, "UNAVAILABLE");
  assert.equal(readThread(h, "a").pending.verified, true);
  const pending = readThread(h, "b").pending;
  recordAuditFailure(h, "b", "read failed", t0 + 3);
  assert.deepEqual(readThread(h, "b").pending, pending);
  assert.equal(acknowledge(h, "b").status, "UNAVAILABLE");
  const next = emit(h, "c", "DEGRADED", 5);
  recordAuditFailure(h, "c", "read failed", t0 + 6);
  completeProbe(h, next.probe, good, config, t0 + 7);
  assert.equal(readThread(h, "c").status, "UNAVAILABLE");
});
test("healthy check cached, fresh stronger evidence can interrupt it, no repeated requests", t => {
  const h = temp(t);
  const weak = emit(h, "a", "SUSPECT");
  completeProbe(h, weak.probe, good, config, t0 + 1);
  const hit = emit(h, "b", "SUSPECT", 10);
  assert.equal(hit.doc.status, "OK");
  assert.equal(hit.doc.probe.usage.total, 33);
  assert.equal(hit.probe, null);
  const stronger = emit(h, "b", "DEGRADED", 20);
  assert.ok(stronger.probe);
  completeProbe(h, stronger.probe, good, config, t0 + 21);
  assert.equal(emit(h, "b", "DEGRADED", 20000).probe, null);
  assert.equal(pendingThreads(h).length, 0);
  assert.ok(emit(h, "b", "DEGRADED", 901000).probe);
});
test("a local OK cannot discard a running check, repeated snapshots cannot manufacture recovery", t => {
  const h = temp(t);
  const r = emit(h, "a");
  emit(h, "a", "OK", 5);
  completeProbe(h, r.probe, bad, config, t0 + 10);
  assert.equal(readThread(h, "a").pending.verified, true);
  assert.ok(emit(h, "a", "OK", 5).show);
  assert.ok(emit(h, "a", "OK", 5).doc.pending);
  assert.equal(emit(h, "a", "OK", 30).doc.pending, null);
  assert.ok(emit(h, "a", "DEGRADED", 50).probe);
});
test("invalid, mismatched and late results stay quiet, failures back off and expire", async t => {
  const h = temp(t);
  const r = emit(h, "a");
  assert.deepEqual(completeProbe(h, r.probe, { ...bad, accountId: "other" }, config, t0 + 5), []);
  assert.equal(readThread(h, "a").status, "INCONCLUSIVE");
  assert.equal(emit(h, "a", "DEGRADED", 50000).probe, null);
  const retry = emit(h, "a", "DEGRADED", 61000);
  assert.ok(retry.probe);
  const next = emit(h, "a", "DEGRADED", 125000);
  assert.ok(next.probe);
  assert.deepEqual(completeProbe(h, retry.probe, bad, config, t0 + 125001), []);
  completeProbe(h, next.probe, {}, config, t0 + 125002);
  assert.equal(pendingThreads(h).length, 0);
  for (const options of [{ accountId: null }, { model: "other" }]) {
    assert.equal(emit(h, "x", "DEGRADED", 150000, options).probe, null);
  }
  writeJsonAtomic(path.join(h, "auth.json"), { tokens: {account_id: "new", access_token: "test"} });
  await assert.rejects(runAudioVerifyProbe({ codexHome: h, expectedAccountId: accountId }), /account changed/);
});
test("rolling daily limit reserves the last two checks for strong candidates", t => {
  const h = temp(t);
  const policy = { ...config, maxProbesPerDay: 4 };
  for (let i = 0; i < 5; i++) {
    const dt = i * 3600000;
    const x = emit(h, "one", i < 3 ? "SUSPECT" : "DEGRADED", dt, {}, policy);
    if (i === 2) assert.equal(x.doc.probeState, "daily budget");
    else {
      assert.ok(x.probe);
      completeProbe(h, x.probe, good, policy, t0 + dt + 1);
    }
  }
  assert.equal(emit(h, "two", "DEGRADED", 20000000, {}, policy).probe, null);
  assert.ok(emit(h, "one", "DEGRADED", 90000000, {}, policy).probe);
});
test("channels retry independently and ack cancels old deliveries", t => {
  const h = temp(t);
  const r = emit(h, "a");
  const [job] = completeProbe(h, r.probe, bad, config, t0 + 1);
  reportDelivery(h, job, "desktop", true, t0 + 2);
  reportDelivery(h, job, "command", false, t0 + 3);
  assert.equal(retryDelivery(h, job, config, t0 + 4), null);
  assert.deepEqual(retryDelivery(h, job, config, t0 + 16000).channels, ["command"]);
  reportDelivery(h, job, "command", false, t0 + 17000);
  acknowledge(h, "a");
  assert.equal(retryDelivery(h, job, config, t0 + 120000), null);
});
test("strict SSE and audio error handling", () => {
  for (const [status, body] of [[200, ""], [200, "<html>"], [200, 'data: {"type":"response.failed"}'],
    [400, '{"detail":"Invalid audio_url"}'], [401, ""], [403, ""], [429, ""], [500, ""]]) {
    const r = interpretAudioProbeResult({ status, headers: {}, body, model });
    assert.ok(["INCONCLUSIVE", "AUTH_OR_BLOCKED"].includes(r.verdict));
  }
});
test("rollout deduplicates response IDs, preserves equal token counts, filters invalid speed", t => {
  const h = temp(t);
  const f = path.join(h, "rollout-one.jsonl");
  const rows = [];
  const add = (type, payload) => rows.push(JSON.stringify({ type, payload }));
  add("session_meta", { id: "one", creator_account_id: accountId });
  add("turn_context", { model, turn_id: "t" });
  const usage = { output_tokens: 900, reasoning_output_tokens: 673 };
  add("event_msg", { type: "item_completed", item: {type: "Reasoning"}, started_at_ms: 10, completed_at_ms: 433 });
  for (const response_id of ["a", "a", "b"]) add("token_usage_record", { model, response_id, usage });
  for (const total_tokens of [1000, 1000, 2000]) add("event_msg", { type: "token_count", info: {
    last_token_usage: usage, total_token_usage: { total_tokens },
  }});
  fs.writeFileSync(f, rows.join("\n"));
  const result = parseRolloutFile(f);
  assert.equal(result.steps.length, 3);
  assert.equal(result.meta.duplicates, 2);
  assert.equal(result.steps[0].reasTps, null);
  assert.equal(auditActiveSession(h, f, config).scope, "session");
});
test("ratio alone stays silent and genuine short changes survive long normal history", () => {
  const step = { model, rt: 320, ot: 500, ro: .64, singleReasoningItem: true, rItemCount: 1 };
  const normal = Array(60).fill({ model, rt: 0, ot: 500, ro: 0 });
  assert.equal(classifyRecent(Array(20).fill(step)).status, "SUSPECT");
  const burst = Array.from({ length: 5 }, (_, i) => ({ ...step, turnId: String(i), hasSummary: true }));
  assert.equal(classifyRecent(normal.concat(burst)).tier, "tier2_summary_burst");
  assert.equal(classifyRecent(normal.concat([{ ...step, segment: 2 }])).status, "INSUFFICIENT");
});
test("upgrade archives unverified 0.2 alerts and preserves opt-in preference", t => {
  const h = temp(t);
  writeJsonAtomic(threadPath(h, "test"), { sessionId: "test", version: 2,
    pending: { status: "DEGRADED", scope: "account_window" }, status: "OK" });
  assert.equal(loadConfig(h).autoVerify, false);
  installCanary({ codexHome: h, autoVerify: true });
  assert.equal(readThread(h, "test").pending, null);
  assert.equal(readThread(h, "test").lastAlert.status, "DEGRADED");
  installCanary({ codexHome: h });
  assert.equal(loadConfig(h).autoVerify, true);
});

// Isolate the real detached hook/worker pipeline with a local curl stand-in.
// It must never use the host's login, its notifications, or a network connection.
test("installed hook, detached verifier, status, external command and ack", {
  skip: process.platform === "win32",
}, async t => {
  const home = temp(t);
  const out = path.join(home, "delivered");
  const curl = path.join(home, "curl");
  fs.writeFileSync(curl, `#!/bin/sh
cat >> "$CODEX_HOME/request"
printf 'HTTP/2 400\\r\\nContent-Type: application/json\\r\\n\\r\\n%s' '{"detail":"Audio input is not supported by this model."}'
`, { mode: 0o755 });
  const opts = {
    codexHome: home, autoVerify: true, desktopNotify: false, onAlertCommand: 'cat >> "$CODEX_HOME/delivered"',
  };
  const { entryPath } = installCanary(opts);
  writeJsonAtomic(path.join(home, "auth.json"), { tokens: { account_id: accountId, access_token: "test" } });
  const file = path.join(home, "rollout-a.jsonl");
  fs.writeFileSync(file, [
    ["session_meta", { id: "a", creator_account_id: accountId }],
    ["turn_context", { model }],
    ["response_item", { type: "reasoning", summary: [{ text: "private message sentinel" }] }],
    ["token_usage_record", { model, response_id: "a", usage: { output_tokens: 100, reasoning_output_tokens: 45 } }],
  ].map(([type, payload]) => JSON.stringify({type, payload})).join("\n"));
  const run = command => {
    const r = spawnSync(process.execPath, [entryPath, command], {
      encoding: "utf8", env: { ...process.env, CODEX_HOME: home, CODEX_THREAD_ID: "a", PATH: home + ":/bin:/usr/bin" },
      input: JSON.stringify({ ...input, session_id: "a", transcript_path: file, model }),
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  assert.equal(run("hook"), "");
  for (let i = 0; i < 120 && !readThread(home, "a")?.delivery.command?.sentAt; i++) await wait(50);
  assert.equal(readThread(home, "a").pending?.verified, true);
  assert.match(run("hook"), /Audio input rejected/);
  assert.equal(run("hook"), "");
  assert.match(run("ack"), /Acknowledged/);
  assert.equal(run("hook"), "");
  assert.equal(readThread(home, "a").pending, null);
  assert.equal(JSON.parse(fs.readFileSync(out, "utf8")).sessionId, "a");
  const requests = fs.readFileSync(path.join(home, "request"), "utf8");
  assert.equal(requests.match(/data-binary/g)?.length, 1);
  assert.doesNotMatch(requests, /private message sentinel/);
});
