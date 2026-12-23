import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { reportDelivery, acknowledge, pendingThreads, readThread, recordAudit, threadPath } from "../src/alerts.mjs";
import { getStatePath, readJsonSafe, writeJsonAtomic } from "../src/config.mjs";
import { handleHookEvent } from "../src/hook.mjs";
import { installCanary, uninstallCanary } from "../src/installer.mjs";
import { renderStatus, respond } from "../src/statusline.mjs";

const cli = fileURLToPath(new URL("../bin/codex-canary.mjs", import.meta.url));
const config = { desktopNotify: false, injectContextOnDegraded: true, targetModels: ["gpt-6.3-astra"] };
const start = Date.now();
const temp = (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "canary test-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
};
const state = (sessionId, status, accountId = "a") => ({
  sessionId, accountId, status, checkedAt: new Date(start).toISOString(), metrics: {}, reasons: [],
});
const event = (name, id = "one", turn = "t1") => ({
  session_id: id, turn_id: turn, hook_event_name: name, model: "gpt-6.3-astra",
});
function fixture(home, id, accountId = "a", healthy = 0) {
  const dir = path.join(home, "sessions");
  fs.mkdirSync(dir, { recursive: true });
  const log = path.join(dir, "rollout-" + id + ".jsonl");
  const row = (type, payload) => JSON.stringify({ type, payload, timestamp: new Date().toISOString() });
  const usage = (rt) => row("event_msg", { type: "token_count", info: {
    last_token_usage: { output_tokens: 100, reasoning_output_tokens: rt },
  } });
  const rows = [
    row("session_meta", { id, creator_account_id: accountId }),
    row("turn_context", { model: "gpt-6.3-astra" }),
    row("response_item", { type: "reasoning", summary: [{ text: "test" }] }),
    usage(25), ...Array(healthy).fill(usage(0)),
  ];
  fs.writeFileSync(log, rows.join("\n") + "\n");
  return log;
}

test("one mid-turn and one end notice, no replay after dismissing a banner", (t) => {
  const home = temp(t);
  const log = fixture(home, "one");
  const run = (name, turn, extra) => handleHookEvent({
    transcript_path: log, ...event(name, "one", turn), ...extra,
  }, { codexHome: home, config, dryNotify: true });
  const first = run("PostToolUse");
  assert.ok(first.hookSpecificOutput);
  assert.equal(run("PostToolUse"), null);
  const stop = run("Stop");
  assert.deepEqual(stop, { systemMessage: first.systemMessage });
  assert.equal(run("Stop"), null);
  assert.equal(run("Stop", "t2"), null);
  assert.equal(run("SessionStart", "t3", { source: "startup" }), null);
  assert.equal(run("SessionStart", "t3", { source: "resume" }), null);
  assert.equal(run("Interrupt", "t3"), null);
  assert.equal(run("Interrupt", "t3"), null);
  assert.equal(run("PostToolUse", "t4", { agent_id: "subagent" }), null);
  acknowledge(home, "one");
  assert.equal(run("SessionStart", "t5", { source: "resume" }), null);
  assert.equal(run("Stop", "t5"), null);
  assert.equal(readThread(home, "one").status, "DEGRADED");
  assert.equal(readThread(home, "one").pending, null);
});

test("suspect, escalation, cooldown, ack, recovery and recurrence", (t) => {
  const home = temp(t);
  const emit = (status, ms = 0, turn = "t1") =>
    recordAudit(home, state("one", status), event("PostToolUse", "one", turn), { ...config, onAlertCommand: "test", cooldownMinutes: 180 }, start + ms);
  assert.equal(emit("SUSPECT").show, false);
  assert.equal(emit("SUSPECT").show, false);
  acknowledge(home, "one");
  assert.equal(emit("SUSPECT").show, false);
  const serious = emit("DEGRADED");
  assert.equal(serious.show, true);
  assert.ok(serious.delivery);
  reportDelivery(home, serious.delivery, "command", true, start);
  assert.equal(emit("DEGRADED", 200).delivery, null);
  assert.ok(emit("DEGRADED", 10800001).delivery);
  acknowledge(home, "one");
  assert.equal(emit("DEGRADED", 21600002).delivery, null);
  assert.equal(emit("OK").doc.pending, null);
  assert.equal(emit("DEGRADED", 21600003, "t2").show, true);
});

test("recovery archives history and removes stale banners", (t) => {
  const home = temp(t);
  const run = turn => handleHookEvent(event("Stop", "one", turn), { codexHome: home, config });
  fixture(home, "one");
  assert.ok(run("t1"));
  fixture(home, "one", "a", 20);
  assert.equal(run("t2"), null);
  const recovered = readThread(home, "one");
  assert.equal(recovered.status, "OK");
  assert.equal(recovered.pending, null);
  assert.equal(recovered.lastAlert.status, "DEGRADED");
  assert.doesNotMatch(JSON.stringify(renderStatus(home, { thread: { id: "one" } })), /Earlier alert/);
  assert.equal(acknowledge(home, "one").status, "OK");
  assert.equal(pendingThreads(home).length, 0);
});

test("independent incidents in different threads, per-thread acknowledgement and path safety", (t) => {
  const home = temp(t);
  for (const [id, acct, ext] of [["one", "a", true], ["two", "a", true], ["three", "b", true]]) {
    const r = recordAudit(home, state(id, "DEGRADED", acct), event("Stop", id), { ...config, desktopNotify: true }, start);
    assert.equal(Boolean(r.delivery), ext);
    assert.equal(r.show, true);
  }
  assert.throws(() => threadPath(home, "../bad"));
  assert.throws(() => threadPath(home, "bad/session"));
  const run = (id, ...args) => spawnSync(process.execPath, [cli, ...args, "--codex-home", home],
    { encoding: "utf8", env: { ...process.env, CODEX_THREAD_ID: id } });
  assert.equal(run("", "ack").status, 1);
  assert.equal(run("one", "ack").status, 0);
  assert.equal(readJsonSafe(getStatePath(home)).sessionId, "three");
  assert.equal(run("", "ack", "--session", "two").status, 0);
  assert.equal(JSON.parse(run("one", "status", "--json").stdout).pending, null);
  assert.equal(JSON.parse(run("", "status", "--pending", "--json").stdout).length, 1);
  assert.equal(JSON.parse(run("one", "status", "--latest", "--json").stdout).sessionId, "three");
  assert.equal(run("", "ack").status, 0);
  assert.equal(pendingThreads(home).length, 0);
});

test("concurrent processes emit just one same-turn warning", async (t) => {
  const home = temp(t);
  const log = fixture(home, "one");
  writeJsonAtomic(path.join(home, "codex-canary", "config.json"), config);
  const source = `import {handleHookEvent} from ${JSON.stringify(new URL("../src/hook.mjs", import.meta.url).href)};
    const out = handleHookEvent(${JSON.stringify({ ...event("Stop"), transcript_path: log })});
    console.log(Boolean(out));`;
  const results = await Promise.all(Array.from({ length: 6 }, () => promisify(execFile)(process.execPath,
    ["--input-type=module", "-e", source], { env: { ...process.env, CODEX_HOME: home } })));
  assert.equal(results.filter(r => r.stdout.trim() === "true").length, 1);
  assert.equal(pendingThreads(home).length, 1);
});

test("MCP only renders the requested session and validates the resource URI", (t) => {
  const home = temp(t);
  recordAudit(home, state("one", "DEGRADED"), event("Stop"), config, start);
  const request = (method, params) => respond(home, { id: 1, method, params });
  const uri = request("tools/list").result.tools[0]._meta["openai/ui"].entrypoints[0].resourceUri;
  const read = id => request("resources/read", { uri,
    _meta: { "com.openai/codex-statusline-state": { thread: { id } } },
  }).result.contents[0].text;
  assert.match(read("one"), /Possible fallback/);
  assert.doesNotMatch(read("two"), /fallback/);
  assert.doesNotMatch(read("../one"), /fallback/);
  assert.ok(request("resources/read", { uri: "file:///etc/passwd" }).error);
  acknowledge(home, "one");
  assert.doesNotMatch(read("one"), /Possible fallback/);
});

test("opt-in footer keeps other providers and survives install/uninstall", (t) => {
  for (const original of ["", '[tui]\r\ntheme = "dark"\r\n', '[tui]\nstatus_line_provider = { server = "other", tool = "bar" }\n']) {
    const home = temp(t);
    const file = path.join(home, "config.toml");
    fs.writeFileSync(file, original);
    const opts = { codexHome: home, statusline: true, enableDetailedSummary: false, installSkill: false };
    const first = installCanary(opts);
    const after = fs.readFileSync(file, "utf8");
    assert.equal(first.statuslineResult.changed, !original.includes("other"));
    if (original.includes("other")) assert.equal(after, original);
    else assert.ok(after.includes("[mcp_servers.codex-canary]"));
    installCanary(opts);
    assert.equal(fs.readFileSync(file, "utf8"), after);
    assert.equal(readJsonSafe(path.join(home, "hooks.json")).hooks.Interrupt[0].hooks[0].timeout, 2);
    uninstallCanary({ codexHome: home });
    assert.equal(fs.readFileSync(file, "utf8"), original);
  }
});

test("external delivery runs once locally and leaves Stop output intact", async (t) => {
  const home = temp(t);
  const output = path.join(home, "deliveries");
  const fixtureScript = path.join(home, "write.cjs");
  fs.writeFileSync(fixtureScript,
    'const fs = require("fs"); let data = ""; process.stdin.on("data", c => data += c);' +
    'process.stdin.on("end", () => fs.appendFileSync(process.env.TEST_DELIVERY_FILE, JSON.parse(data).sessionId + "\\n"));');
  writeJsonAtomic(path.join(home, "codex-canary", "config.json"), {
    ...config, onAlertCommand: '"'+process.execPath+'" "'+fixtureScript+'"',
  });
  const log = fixture(home, "one");
  for (const name of ["PostToolUse", "Stop"]) {
    const reply = spawnSync(process.execPath, [cli, "hook"], {
      encoding: "utf8", input: JSON.stringify({ ...event(name), transcript_path: log }),
      env: { ...process.env, CODEX_HOME: home, TEST_DELIVERY_FILE: output },
    });
    assert.equal(reply.status, 0);
    assert.match(JSON.parse(reply.stdout).systemMessage, /fallback/);
  }
  for (let i = 0; i < 80 && !fs.existsSync(output); i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(fs.readFileSync(output, "utf8").trim(), "one");
});

test("a short anonymous session cannot borrow evidence from another account", t => {
  const home = temp(t);
  fixture(home, "other", "other-account");
  const log = fixture(home, "one", null);
  const lines = fs.readFileSync(log, "utf8").trim().split("\n");
  fs.writeFileSync(log, [lines[0], lines[1], lines[3]].join("\n") + "\n");
  assert.equal(handleHookEvent(event("Stop"), { codexHome: home, config }), null);
  assert.equal(readThread(home, "one").status, "INSUFFICIENT");
});

test("upgrading preserves disabled notifications and the previous custom command", t => {
  const home = temp(t);
  const file = path.join(home, "codex-canary", "config.json");
  writeJsonAtomic(file, { desktopNotify: false, onAlertCommand: "saved-command" });
  const res = spawnSync(process.execPath, [cli, "install", "--codex-home", home]);
  assert.equal(res.status, 0);
  assert.equal(readJsonSafe(file).desktopNotify, false);
  assert.equal(readJsonSafe(file).onAlertCommand, "saved-command");
  assert.equal(fs.existsSync(path.join(home, "codex-canary", "runtime", "src", "notify-worker.mjs")), true);
});

test("a missing log at Stop still delivers the saved alert once", t => {
  const home = temp(t);
  const mid = event("PostToolUse");
  recordAudit(home, state("one", "DEGRADED"), mid, config, start);
  const end = () => handleHookEvent(event("Stop"), { codexHome: home, config });
  assert.match(end().systemMessage, /fallback/);
  assert.equal(end(), null);
});
