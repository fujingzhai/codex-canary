import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  auditActiveSession,
  classifyWindow,
  computeBaseline,
  summarizeSteps,
} from "../src/analyzer.mjs";
import { getStatePath, readJsonSafe } from "../src/config.mjs";
import { handleHookEvent } from "../src/hook.mjs";
import {
  ensureDetailedReasoningSummary,
  installCanary,
  registerHooks,
  uninstallCanary,
  unregisterHooks,
} from "../src/installer.mjs";
import { parseRolloutFile } from "../src/rollout.mjs";
import {
  buildAudioProbeRequestBody,
  buildSilentWavBase64,
  interpretAudioProbeResult,
  parseCurlHttpOutput,
} from "../src/verify.mjs";

function makeTempDir(prefix = "codex-canary-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeRolloutLines({
  accountId = "acct-test-1111",
  sessionId = "sess-001",
  model = "gpt-6.3-astra",
  effort = "xhigh",
  summarySetting = "detailed",
  steps = [],
}) {
  const lines = [];
  const baseMs = Date.now() - 60_000;
  lines.push(
    JSON.stringify({
      timestamp: new Date(baseMs).toISOString(),
      type: "session_meta",
      payload: {
        session_id: sessionId,
        creator_account_id: accountId,
        cli_version: "0.179.0",
        originator: "codex-tui",
        timestamp: new Date(baseMs).toISOString(),
      },
    })
  );
  lines.push(
    JSON.stringify({
      timestamp: new Date(baseMs + 100).toISOString(),
      type: "event_msg",
      payload: {
        type: "thread_settings_applied",
        thread_settings: {
          model,
          reasoning_effort: effort,
          reasoning_summary: summarySetting,
        },
      },
    })
  );
  lines.push(
    JSON.stringify({
      timestamp: new Date(baseMs + 200).toISOString(),
      type: "turn_context",
      payload: { model, effort, summary: "none" },
    })
  );

  steps.forEach((st, idx) => {
    const t0 = baseMs + (idx + 1) * 2000;
    if (st.rt > 0) {
      const summaries = [];
      for (let s = 0; s < (st.summaryCount || 0); s++) {
        summaries.push({ type: "summary_text", text: `**Step ${idx}-${s}**` });
      }
      lines.push(
        JSON.stringify({
          timestamp: new Date(t0 + 100).toISOString(),
          type: "response_item",
          payload: {
            type: "reasoning",
            summary: summaries,
            encrypted_content: "gAAAAAB" + "x".repeat(4000),
          },
        })
      );
      if (st.durMs) {
        lines.push(
          JSON.stringify({
            timestamp: new Date(t0 + 100 + st.durMs).toISOString(),
            type: "event_msg",
            payload: {
              type: "item_completed",
              started_at_ms: t0 + 100,
              completed_at_ms: t0 + 100 + st.durMs,
              item: { type: "Reasoning", id: `rs_${idx}` },
            },
          })
        );
      }
    }
    lines.push(
      JSON.stringify({
        timestamp: new Date(t0 + 1500).toISOString(),
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              output_tokens: st.ot,
              reasoning_output_tokens: st.rt,
            },
          },
          rate_limits: { plan_type: "prolite" },
        },
      })
    );
  });

  return lines.join("\n") + "\n";
}

test("rollout parser handles normal steps and truncated EOF line", () => {
  const dir = makeTempDir();
  const file = path.join(dir, "rollout-2026-12-21T10-00-00-sess-001.jsonl");
  const content =
    makeRolloutLines({
      steps: [
        { rt: 0, ot: 120 },
        { rt: 45, ot: 200, summaryCount: 0, durMs: 1200 },
        { rt: 80, ot: 150, summaryCount: 1, durMs: 1650 },
      ],
    }) + '{"timestamp":"2026-12-21T10:01:00Z","type":"event_msg",truncated';
  fs.writeFileSync(file, content, "utf8");

  const parsed = parseRolloutFile(file, { targetModels: ["gpt-6.3-astra"] });
  assert.equal(parsed.meta.accountId, "acct-test-1111");
  assert.equal(parsed.meta.planType, "prolite");
  assert.equal(parsed.steps.length, 3);
  assert.equal(parsed.steps[0].rt, 0);
  assert.equal(parsed.steps[2].hasSummary, true);
  assert.ok(parsed.steps[2].reasTps > 45 && parsed.steps[2].reasTps < 52);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("analyzer Tier 1 catches low-rt summary on step 1, while normal high-rt summary stays OK", () => {
  const normalSteps = [
    { model: "gpt-6.3-astra", rt: 0, ot: 150, ro: 0, rItemCount: 0, hasSummary: false, multiSummary: false, singleReasoningItem: false, reasTps: null },
    { model: "gpt-6.3-astra", rt: 25, ot: 180, ro: 25 / 180, rItemCount: 1, hasSummary: false, multiSummary: false, singleReasoningItem: true, reasTps: null },
    { model: "gpt-6.3-astra", rt: 350, ot: 1200, ro: 350 / 1200, rItemCount: 1, hasSummary: true, multiSummary: false, singleReasoningItem: true, reasTps: 35 },
    { model: "gpt-6.3-astra", rt: 0, ot: 100, ro: 0, rItemCount: 0, hasSummary: false, multiSummary: false, singleReasoningItem: false, reasTps: null },
    { model: "gpt-6.3-astra", rt: 40, ot: 250, ro: 40 / 250, rItemCount: 1, hasSummary: false, multiSummary: false, singleReasoningItem: true, reasTps: 33 },
  ];
  assert.equal(classifyWindow(normalSteps).status, "OK");

  const degradedSingle = [
    { model: "gpt-6.3-astra", rt: 35, ot: 199, ro: 35 / 199, rItemCount: 1, hasSummary: true, multiSummary: false, singleReasoningItem: true, reasTps: 47 },
  ];
  const res = classifyWindow(degradedSingle);
  assert.equal(res.status, "DEGRADED");
  assert.equal(res.tier, "tier1_low_rt_summary");
});

test("analyzer Tier 2 catches summary-free degradation and vetoes slow heavy flagship thinking", () => {
  // Degraded without any summaries (user has default summary=none)
  const degradedNoSum = Array.from({ length: 6 }, () => ({
    model: "gpt-6.3-astra",
    rt: 120,
    ot: 240,
    ro: 0.5,
    rItemCount: 1,
    hasSummary: false,
    multiSummary: false,
    singleReasoningItem: true,
    reasTps: 47.5,
  }));
  const dRes = classifyWindow(degradedNoSum);
  assert.equal(dRes.status, "DEGRADED");
  assert.equal(dRes.tier, "tier2_summary_free_speed");

  // Genuine flagship thinking deeply (high R/O, 0 skips, but slow 24 tok/s) -> VETOED to OK
  const deepFlagship = Array.from({ length: 6 }, () => ({
    model: "gpt-6.3-astra",
    rt: 320,
    ot: 700,
    ro: 320 / 700,
    rItemCount: 1,
    hasSummary: true,
    multiSummary: false,
    singleReasoningItem: true,
    reasTps: 24.0,
  }));
  const fRes = classifyWindow(deepFlagship);
  assert.equal(fRes.status, "OK");
});

test("baseline resists poisoning when all historical sessions are degraded", () => {
  const degSess = {
    meta: { path: "/tmp/a.jsonl", accountId: "acct-1" },
    steps: Array.from({ length: 10 }, () => ({
      model: "gpt-6.3-astra",
      rt: 150,
      ot: 280,
      ro: 150 / 280,
      rItemCount: 1,
      hasSummary: true,
      multiSummary: false,
      singleReasoningItem: true,
      reasTps: 48,
    })),
  };
  const bl = computeBaseline([degSess, degSess, degSess, degSess], { accountId: "acct-1" });
  assert.equal(bl, null);
  assert.equal(summarizeSteps(degSess.steps).lowRtSummaryCount, 10);
});

test("ensureDetailedReasoningSummary preserves TOML comments, tables, and creates backup", () => {
  const dir = makeTempDir();
  const tomlPath = path.join(dir, "config.toml");
  const initial = [
    'model = "gpt-6.3-astra"',
    'model_reasoning_effort = "xhigh"',
    "",
    "# user comment",
    "[tui]",
    "notifications = true",
    "",
  ].join("\n");
  fs.writeFileSync(tomlPath, initial, "utf8");

  const r1 = ensureDetailedReasoningSummary(tomlPath);
  assert.equal(r1.changed, true);
  assert.ok(r1.backupPath && fs.existsSync(r1.backupPath));

  const updated = fs.readFileSync(tomlPath, "utf8");
  assert.ok(updated.includes('model_reasoning_summary = "detailed"'));
  assert.ok(updated.indexOf('model_reasoning_summary = "detailed"') < updated.indexOf("[tui]"));
  assert.ok(updated.includes("# user comment"));

  // Second run is a no-op
  const r2 = ensureDetailedReasoningSummary(tomlPath);
  assert.equal(r2.changed, false);

  // Updating existing "none" -> "detailed"
  fs.writeFileSync(tomlPath, 'model = "gpt-6.3-astra"\nmodel_reasoning_summary = "none"\n[tui]\n', "utf8");
  const r3 = ensureDetailedReasoningSummary(tomlPath);
  assert.equal(r3.changed, true);
  assert.equal(r3.previousValue, "none");
  assert.ok(fs.readFileSync(tomlPath, "utf8").includes('model_reasoning_summary = "detailed"'));

  fs.rmSync(dir, { recursive: true, force: true });
});

test("registerHooks and unregisterHooks are idempotent and preserve existing hooks", () => {
  const dir = makeTempDir();
  const hooksPath = path.join(dir, "hooks.json");
  fs.writeFileSync(
    hooksPath,
    JSON.stringify({
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: "rex start", timeout: 5 }] }],
        PostToolUse: [{ hooks: [{ type: "command", command: "python3 quota_guard.py", timeout: 5 }] }],
      },
    }),
    "utf8"
  );

  registerHooks(hooksPath, "/usr/bin/node /tmp/codex-canary/bin/codex-canary.mjs hook");
  registerHooks(hooksPath, "/usr/bin/node /tmp/codex-canary/bin/codex-canary.mjs hook");

  const afterInstall = readJsonSafe(hooksPath);
  assert.equal(afterInstall.hooks.SessionStart.length, 2);
  assert.equal(afterInstall.hooks.PostToolUse.length, 2);
  assert.equal(afterInstall.hooks.Stop.length, 1);

  const removed = unregisterHooks(hooksPath);
  assert.equal(removed.removedCount, 4);
  const afterUninstall = readJsonSafe(hooksPath);
  assert.equal(afterUninstall.hooks.PostToolUse.length, 1);
  assert.equal(afterUninstall.hooks.PostToolUse[0].hooks[0].command, "python3 quota_guard.py");
  assert.equal(afterUninstall.hooks.Stop, undefined);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("handleHookEvent respects Stop vs PostToolUse schema and deduplicates alerts", () => {
  const codexHome = makeTempDir("codex-home-");
  const sessDir = path.join(codexHome, "sessions", "2026", "12", "21");
  fs.mkdirSync(sessDir, { recursive: true });
  const rollout = path.join(sessDir, "rollout-2026-12-21T10-00-00-sess-deg.jsonl");
  fs.writeFileSync(
    rollout,
    makeRolloutLines({
      accountId: "acct-deg-9999",
      sessionId: "sess-deg",
      steps: [
        { rt: 35, ot: 160, summaryCount: 1, durMs: 750 },
        { rt: 90, ot: 180, summaryCount: 1, durMs: 1850 },
      ],
    }),
    "utf8"
  );

  // Stop event MUST NOT include hookSpecificOutput (Codex schema has additionalProperties: false)
  const stopOut = handleHookEvent(
    {
      hook_event_name: "Stop",
      model: "gpt-6.3-astra",
      session_id: "sess-deg",
      transcript_path: rollout,
    },
    { codexHome, dryNotify: true, nowMs: 1_700_000_000_000 }
  );
  assert.ok(stopOut && typeof stopOut.systemMessage === "string");
  assert.equal("hookSpecificOutput" in stopOut, false);

  // Cached state file written
  const state = readJsonSafe(getStatePath(codexHome));
  assert.equal(state.status, "DEGRADED");

  // Second identical call in same session within cooldown is suppressed (no spam)
  const stopOut2 = handleHookEvent(
    {
      hook_event_name: "Stop",
      model: "gpt-6.3-astra",
      session_id: "sess-deg",
      transcript_path: rollout,
    },
    { codexHome, dryNotify: true, nowMs: 1_700_000_010_000 }
  );
  assert.equal(stopOut2, null);

  // New session on PostToolUse DOES include hookSpecificOutput.additionalContext
  const rollout2 = path.join(sessDir, "rollout-2026-12-21T10-10-00-sess-deg2.jsonl");
  fs.writeFileSync(
    rollout2,
    makeRolloutLines({
      accountId: "acct-deg-9999",
      sessionId: "sess-deg2",
      steps: [{ rt: 40, ot: 150, summaryCount: 1, durMs: 800 }],
    }),
    "utf8"
  );
  const ptuOut = handleHookEvent(
    {
      hook_event_name: "PostToolUse",
      model: "gpt-6.3-astra",
      session_id: "sess-deg2",
      transcript_path: rollout2,
    },
    { codexHome, dryNotify: true, nowMs: 1_700_000_020_000 }
  );
  assert.ok(ptuOut && ptuOut.systemMessage);
  assert.equal(ptuOut.hookSpecificOutput.hookEventName, "PostToolUse");
  assert.ok(ptuOut.hookSpecificOutput.additionalContext.includes("codex-canary"));

  // Recovery override check: >= 8 clearly healthy steps in new session clears status to OK
  const rolloutHealthy = path.join(sessDir, "rollout-2026-12-21T11-00-00-sess-ok.jsonl");
  fs.writeFileSync(
    rolloutHealthy,
    makeRolloutLines({
      accountId: "acct-deg-9999",
      sessionId: "sess-ok",
      steps: [
        { rt: 0, ot: 120 },
        { rt: 15, ot: 160, summaryCount: 0, durMs: 500 },
        { rt: 0, ot: 140 },
        { rt: 20, ot: 200, summaryCount: 0, durMs: 600 },
        { rt: 50, ot: 300, summaryCount: 0, durMs: 1450 },
        { rt: 0, ot: 110 },
        { rt: 30, ot: 250, summaryCount: 0, durMs: 900 },
        { rt: 40, ot: 320, summaryCount: 0, durMs: 1200 },
      ],
    }),
    "utf8"
  );
  const recovered = auditActiveSession(codexHome, rolloutHealthy, {
    targetModels: ["gpt-6.3-astra"],
    windowSteps: 20,
    windowHours: 24,
    baselineDays: 14,
    lowRtSummaryMaxTokens: 200,
  });
  assert.equal(recovered.status, "OK");

  fs.rmSync(codexHome, { recursive: true, force: true });
});

test("installCanary and uninstallCanary full roundtrip in isolated CODEX_HOME", () => {
  const codexHome = makeTempDir("codex-install-");
  const installed = installCanary({ codexHome, enableDetailedSummary: true, installSkill: true });

  assert.ok(fs.existsSync(installed.entryPath));
  assert.ok(fs.existsSync(installed.skillPath));
  assert.ok(fs.existsSync(installed.skillPolicyPath));
  assert.ok(
    fs.readFileSync(installed.skillPath, "utf8").includes("disable-model-invocation: true")
  );
  assert.ok(
    fs
      .readFileSync(installed.skillPolicyPath, "utf8")
      .includes("allow_implicit_invocation: false")
  );
  assert.ok(fs.existsSync(path.join(codexHome, "hooks.json")));
  assert.ok(fs.readFileSync(path.join(codexHome, "config.toml"), "utf8").includes('model_reasoning_summary = "detailed"'));

  const uninstalled = uninstallCanary({ codexHome });
  assert.equal(uninstalled.hooksRemoved, 4);
  assert.equal(uninstalled.removedRuntime, true);
  assert.equal(uninstalled.removedSkill, true);

  fs.rmSync(codexHome, { recursive: true, force: true });
});

test("verify helpers: silent WAV header, curl proxy CONNECT parsing, and verdict logic", () => {
  const wavBase64 = buildSilentWavBase64(0.2, 8000);
  const wav = Buffer.from(wavBase64, "base64");
  assert.equal(wav.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(wav.subarray(8, 12).toString("ascii"), "WAVE");
  assert.equal(wav.length, 44 + 0.2 * 8000 * 2);

  const reqBody = buildAudioProbeRequestBody({ model: "gpt-6.3-astra", wavBase64 });
  const audioPart = reqBody.input[0].content[1];
  assert.equal(audioPart.type, "input_audio");
  assert.equal(audioPart.audio_url, `data:audio/wav;base64,${wavBase64}`);
  assert.equal("input_audio" in audioPart, false);

  const rawCurl = [
    "HTTP/1.1 200 Connection established\r\n\r\n",
    "HTTP/2 400 \r\n",
    "content-type: application/json\r\n",
    "x-codex-plan-type: prolite\r\n",
    "x-codex-active-limit: premium\r\n\r\n",
    '{"detail":"Audio input is not supported by this model."}',
  ].join("");

  const parsed = parseCurlHttpOutput(rawCurl);
  assert.equal(parsed.status, 400);
  assert.equal(parsed.headers["x-codex-plan-type"], "prolite");

  const degradedVerdict = interpretAudioProbeResult({ ...parsed, model: "gpt-6.3-astra" });
  assert.equal(degradedVerdict.verdict, "DOWNGRADED");

  const genuineVerdict = interpretAudioProbeResult({
    status: 200,
    headers: { "x-codex-safety-buffering-enabled": "true", "x-codex-plan-type": "plus" },
    body: 'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":28,"output_tokens":5}}}\n\n',
    model: "gpt-6.3-astra",
  });
  assert.equal(genuineVerdict.verdict, "GENUINE");
});
