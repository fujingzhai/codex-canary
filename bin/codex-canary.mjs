#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { acknowledge, pendingThreads, readThread } from "../src/alerts.mjs";
import { serveStatusline } from "../src/statusline.mjs";
import { auditHistory, classifyWindow } from "../src/analyzer.mjs";
import {
  getCodexHome,
  getConfigPath,
  getStatePath,
  loadConfig,
  readJsonSafe,
} from "../src/config.mjs";
import { handleHookEvent } from "../src/hook.mjs";
import { findMissingNodePaths, installCanary, uninstallCanary } from "../src/installer.mjs";
import { parseRolloutFile } from "../src/rollout.mjs";
import { runAudioVerifyProbe } from "../src/verify.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "..", "package.json"), "utf8")
);

function parseArgs(argv) {
  const args = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const cur = argv[i];
    if (cur.startsWith("--")) {
      const eq = cur.indexOf("=");
      if (eq !== -1) {
        flags[cur.slice(2, eq)] = cur.slice(eq + 1);
      } else {
        const key = cur.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (cur === "-h") {
      flags.help = true;
    } else if (cur === "-v") {
      flags.version = true;
    } else {
      args.push(cur);
    }
  }
  return { command: args[0] || "report", rest: args.slice(1), flags };
}

function pct(v) {
  return v === null || v === undefined ? "  n/a" : `${(v * 100).toFixed(1).padStart(5)}%`;
}

function num(v, digits = 1) {
  return v === null || v === undefined ? "  n/a" : v.toFixed(digits).padStart(5);
}

function formatLocalTime(isoStr) {
  if (!isoStr) return "                   ";
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return isoStr.slice(0, 19).replace("T", " ");
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function statusBadge(status) {
  switch (status) {
    case "UNAVAILABLE":
    case "INCONCLUSIVE":
    case "CHECKING":
      return "[" + status + "]";
    case "DEGRADED":
      return "[DEGRADED]";
    case "SUSPECT":
      return "[SUSPECT ]";
    case "OK":
      return "[   OK   ]";
    default:
      return "[  WAIT  ]";
  }
}

function exitCodeForStatus(status) {
  if (status === "DEGRADED") return 2;
  if (["SUSPECT", "INCONCLUSIVE", "CHECKING", "UNAVAILABLE"].includes(status)) return 1;
  return 0;
}

// Goes to stderr so --json output stays parseable.
function warnMissingNode(codexHome) {
  const missing = findMissingNodePaths(codexHome);
  if (!missing.length) return;
  console.error("Warning: codex-canary is not monitoring. The Node.js binary it was installed with is gone: " +
    missing.join(", ") + "\nRepair: npx -y codex-canary@latest install");
}

function printHelp() {
  console.log(`codex-canary v${PKG.version} — Local Codex routing audit and optional audio verification

Usage:
  codex-canary [command] [options]

Commands:
  report            Offline audit of recent local Codex sessions (default, 0 API requests)
  status            Show current thread, --session <id>, --latest or --pending
  ack               Acknowledge an alert in this thread or --session <id>
  statusline        Serve the optional MCP status line over stdio
  install           Register Codex lifecycle hooks, built-in Skill, and optional detailed summary
  uninstall         Remove codex-canary hooks, runtime, Skill, and cached state
  verify            Manual 1-request audio capability check
  hook              Internal hook handler invoked by Codex hooks.json (reads JSON from stdin)

Options (report):
  --days <N>        Lookback days for session table (default: 7)
  --min-steps <N>   Minimum target-model steps per session row (default: 3)
  --session <path>  Audit a single rollout JSONL file
  --account <id>    Filter by account ID prefix
  --all             Include non-target models in session parsing
  --json            Output machine-readable JSON
  --codex-home <p>  Override ~/.codex directory

Options (install):
  --auto-verify         Allow one background audio probe on suspicious activity
  --no-auto-verify      Disable background network requests
  --statusline          Opt into the CLI footer (keeps existing providers)
  --no-summary-config   Leave model_reasoning_summary unchanged
  --node <path>         Node.js binary for the hooks, kept on upgrade ("auto" to reset)
  --no-skill            Do not install ~/.codex/skills/codex-canary/SKILL.md
  --no-desktop-notify   Disable OS desktop notifications
  --on-alert <cmd>      Custom shell command executed on DEGRADED alert (receives JSON on stdin)

Options (verify):
  --model <slug>    Model to probe (default: gpt-6.3-astra)
  --json            Output machine-readable JSON

Exit codes (report / status / verify):
  0 = OK / GENUINE / INSUFFICIENT   1 = SUSPECT / uncertain / unavailable / incomplete report
  2 = DEGRADED / DOWNGRADED
`);
}

function printReportText(report) {
  console.log(
    `codex-canary v${PKG.version} — Offline Audit (0 API requests | models: ${report.targetModels.join(", ")} | last ${report.days}d)`
  );
  console.log("");

  if (report.skippedFiles) {
    console.log(`Incomplete report: skipped ${report.skippedFiles} rollout file(s) due to read or parse errors.`);
  }
  if (report.accounts.length === 0) {
    console.log("No readable local Codex sessions found for target model(s).");
    return;
  }

  console.log("=== Accounts ===");
  for (const a of report.accounts) {
    const acctShort = a.accountId ? a.accountId.slice(0, 12) : "unknown";
    const plan = a.planType || "unknown";
    const m = a.metrics;
    console.log(
      `${statusBadge(a.status)} account=${acctShort} plan=${plan.padEnd(7)} steps=${String(m.count).padStart(2)} | R/O=${pct(m.ro)} 0-reas=${pct(m.zeroReasRate)} sum=${pct(m.summaryRate)} lowRT=${m.lowRtSummaryCount} speed=${num(m.reasTpsMedian)} tok/s`
    );
    if (a.baselineComparison && a.baselineComparison.roRatio) {
      console.log(
        `           vs personal baseline (${a.baselineComparison.sessionCount} healthy sessions): R/O ${(a.baselineComparison.baselineRo * 100).toFixed(1)}% -> ${(m.ro * 100).toFixed(1)}% (${a.baselineComparison.roRatio.toFixed(1)}x)`
      );
    }
    if (a.status === "DEGRADED" || a.status === "SUSPECT") {
      console.log(`           reason: ${a.reasons.join("; ")}`);
    }
    if (a.reasoningSummarySetting !== "detailed") {
      console.log(
        `           tip: reasoning_summary is "${a.reasoningSummarySetting || "none"}"; enabling "detailed" cuts median detection latency in half (step #5 vs #10).`
      );
    }
  }

  if (report.sessions.length > 0) {
    console.log("");
    console.log(`=== Recent Sessions (${report.sessions.length}) ===`);
    for (const s of report.sessions.slice(0, 25)) {
      const m = s.metrics;
      const dt = formatLocalTime(s.timestamp);
      const acct = s.accountId ? s.accountId.slice(0, 8) : "unknown ";
      console.log(
        `${statusBadge(s.status)} ${dt} | ${acct} | n=${String(m.count).padStart(3)} | R/O=${pct(m.ro)} | 0r=${pct(m.zeroReasRate)} | sum=${pct(m.summaryRate)} | lowRT=${String(m.lowRtSummaryCount).padStart(2)} | tps=${num(m.reasTpsMedian)}`
      );
    }
  }

  const worst = report.accounts.some((a) => a.status === "DEGRADED")
    ? "DEGRADED"
    : report.accounts.some((a) => a.status === "SUSPECT")
      ? "SUSPECT"
      : "OK";
  if (worst !== "OK") {
    console.log("");
    console.log(
      'Next step: run `codex-canary verify` (1 lightweight audio probe request) for a separate capability check.'
    );
  }
}

async function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(""));
  });
}

async function main() {
  const { command, flags } = parseArgs(process.argv.slice(2));

  if (flags.help || command === "help") {
    printHelp();
    return;
  }
  if (flags.version || command === "version") {
    console.log(PKG.version);
    return;
  }

  const codexHome = flags["codex-home"]
    ? path.resolve(flags["codex-home"])
    : getCodexHome();
  const config = loadConfig(codexHome);

  if (command === "hook") {
    try {
      const raw = await readStdin();
      if (!raw.trim()) return;
      const payload = JSON.parse(raw);
      const out = handleHookEvent(payload, { codexHome, config });
      if (out) {
        process.stdout.write(JSON.stringify(out) + "\n");
      }
    } catch {
      // Never break Codex's main loop on malformed hook input or transient I/O errors
    }
    return;
  }

  if (command === "install") {
    if (flags["auto-verify"] && flags["no-auto-verify"]) throw new Error("Choose one verification mode.");
    const res = installCanary({
      autoVerify: flags["auto-verify"] ? true : flags["no-auto-verify"] ? false : undefined,
      statusline: Boolean(flags.statusline),
      codexHome,
      node: flags.node,
      enableDetailedSummary: !flags["no-summary-config"],
      installSkill: !flags["no-skill"],
      desktopNotify: flags["no-desktop-notify"] ? false : undefined,
      onAlertCommand:
        typeof flags["on-alert"] === "string" ? flags["on-alert"] : undefined,
    });

    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    console.log(`codex-canary v${PKG.version} installed successfully!`);
    console.log(`  Runtime  : ${res.runtimeDir}`);
    console.log(`  Node.js  : ${res.nodePath}`);
    console.log(`  Config   : ${res.configPath}`);
    console.log("  Checks   : " + (res.autoVerify ? "background audio on suspicion" : "local only"));
    console.log(
      `  Hooks    : ${res.hooksResult.hooksJsonPath} (${res.hooksResult.events.join(", ")})`
    );
    if (res.statuslineResult) {
      console.log("  Status line: " + (res.statuslineResult.changed ? "registered" : res.statuslineResult.reason));
    }
    if (res.skillPath) {
      console.log(
        `  Skill    : ${res.skillPath} (explicit-only via $codex-canary, zero context overhead)`
      );
    }
    if (res.summaryResult.skipped) {
      console.log(
        `  Summary  : untouched (--no-summary-config); summary-free detector active`
      );
    } else if (res.summaryResult.changed) {
      console.log(
        `  Summary  : set model_reasoning_summary = "detailed" in config.toml${res.summaryResult.backupPath ? ` (backup: ${res.summaryResult.backupPath})` : ""}`
      );
    } else {
      console.log(`  Summary  : model_reasoning_summary already "detailed"`);
    }
    console.log("");
    console.log(
      "IMPORTANT: Codex requires a one-time trust confirmation for new hooks."
    );
    console.log(
      "  -> In Codex CLI or Codex Desktop App, open `/hooks` (or click Trust when prompted) to approve codex-canary."
    );
    return;
  }

  if (command === "uninstall") {
    const res = uninstallCanary({ codexHome });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log("codex-canary uninstalled:");
    console.log(`  Removed hook entries : ${res.hooksRemoved}`);
    console.log(`  Removed runtime dir  : ${res.removedRuntime}`);
    console.log(`  Removed Codex skill  : ${res.removedSkill}`);
    console.log(`  Removed cached state : ${res.removedState}`);
    if (res.configBackups.length > 0) {
      console.log(
        `  Note: Config backup(s): ${res.configBackups.join(", ")}`
      );
    }
    return;
  }

  if (command === "statusline") return serveStatusline(codexHome);

  if (command === "status" || command === "report") warnMissingNode(codexHome);

  if (command === "status" || command === "ack") {
    if (flags.session !== undefined && typeof flags.session !== "string") {
      throw new Error("Provide the full session ID after --session.");
    }
    if (command === "status" && flags.pending) {
      const list = pendingThreads(codexHome);
      if (flags.json) console.log(JSON.stringify(list, null, 2));
      else if (!list.length) console.log("No unacknowledged alerts.");
      else for (const s of list) console.log(s.sessionId, s.pending.at, s.pending.status, "current=" + s.status);
      return;
    }
    let id = flags.session || process.env.CODEX_THREAD_ID;
    if (command === "ack") {
      if (flags.latest || flags.pending) throw new Error("Use ack --session <id> to select one session.");
      if (!id) {
        const list = pendingThreads(codexHome);
        if (list.length !== 1) throw new Error("Use status --pending, then ack --session <id>.");
        id = list[0].sessionId;
      }
      const state = acknowledge(codexHome, id);
      if (flags.json) console.log(JSON.stringify(state, null, 2));
      else console.log("Acknowledged · " + id + " · current check: " + state.status);
      return;
    }
    const state = id && !flags.latest ? readThread(codexHome, id) : readJsonSafe(getStatePath(codexHome));
    if (flags.json) {
      console.log(JSON.stringify(state || { status: "UNKNOWN" }, null, 2));
    } else if (!state) {
      console.log(
        "No cached status yet. Run `codex-canary report` for an immediate offline audit, or `codex-canary install` to enable automatic hooks."
      );
    } else {
      if (state.status === "UNAVAILABLE") {
        const last = state.lastSuccessfulCheck;
        console.log(`${statusBadge(state.status)} failed=${state.failedAt}`);
        console.log("  last successful check: " + (last ? last.checkedAt + " " + last.status : "none"));
      } else {
        const m = state.metrics || {};
        console.log(
          `${statusBadge(state.status)} account=${(state.accountId || "unknown").slice(0, 12)} checked=${state.checkedAt}`
        );
        console.log(
          `  steps=${m.count ?? 0} | R/O=${pct(m.ro)} | 0-reas=${pct(m.zeroReasRate)} | sum=${pct(m.summaryRate)} | lowRT=${m.lowRtSummaryCount ?? 0} | speed=${num(m.reasTpsMedian)} tok/s`
        );
      }
      console.log("  session: " + state.sessionId);
      if (state.autoVerify) {
        console.log("  local=" + state.localStatus + " | probe=" + (state.probeState || "idle"));
        if (state.probe) console.log("  last check: " + state.probe.checkedAt + " " + state.probe.verdict +
          " | tokens=" + (state.probe.usage?.total ?? "unknown"));
      }
      if (state.lastAlert) console.log("  prior incident: " + state.lastAlert.resolution + " at " + state.lastAlert.closedAt);
      if (state.pending) {
        console.log("  unacknowledged: " + state.pending.status + " at " + state.pending.at);
        if (state.pending.reasons?.length) console.log("  at detection: " + state.pending.reasons.join("; "));
        console.log("  ack: codex-canary ack --session " + state.sessionId);
      }
      if (state.reasons?.length) {
        console.log(`  reasons: ${state.reasons.join("; ")}`);
      }
      console.log(`  config : ${getConfigPath(codexHome)}`);
    }
    process.exitCode = exitCodeForStatus(state?.status);
    return;
  }

  if (command === "verify") {
    const model = typeof flags.model === "string" ? flags.model : "gpt-6.3-astra";
    try {
      const res = await runAudioVerifyProbe({ codexHome, model });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`=== codex-canary Protocol Verification (1 request) ===`);
        console.log(`Verdict : ${res.verdict}`);
        console.log(`Model   : ${res.model}`);
        console.log(
          `Account : ${(res.accountId || "unknown").slice(0, 12)} (plan: ${res.planType || res.jwtPlanType || "unknown"})`
        );
        console.log(`HTTP    : ${res.httpStatus}`);
        console.log(
          `Headers : x-codex-safety-buffering-enabled=${res.safetyBuffering ?? "(absent)"} | active-limit=${res.activeLimit ?? "(absent)"}`
        );
        if (res.usage) console.log("Tokens  : " + JSON.stringify(res.usage));
        if (res.errorMessage) {
          console.log(`Error   : ${res.errorMessage}`);
        }
        console.log(`Summary : ${res.summary}`);
      }
      process.exitCode =
        res.verdict === "DOWNGRADED" ? 2 : res.verdict === "GENUINE" ? 0 : 1;
    } catch (err) {
      if (flags.json) {
        console.log(JSON.stringify({ verdict: "ERROR", error: err.message }, null, 2));
      } else {
        console.error(`Verification failed: ${err.message}`);
      }
      process.exitCode = 1;
    }
    return;
  }

  if (command === "report") {
    if (typeof flags.session === "string") {
      const parsed = parseRolloutFile(path.resolve(flags.session), {
        targetModels: flags.all ? null : config.targetModels,
      });
      if (!parsed) {
        if (flags.json) console.log(JSON.stringify({ status: "UNAVAILABLE", skippedFiles: 1 }));
        else console.error(`Failed to read or parse rollout file: ${flags.session}`);
        process.exitCode = 1;
        return;
      }
      const res = classifyWindow(parsed.steps, {
        lowRtSummaryMaxTokens: config.lowRtSummaryMaxTokens,
      });
      const out = { meta: parsed.meta, ...res };
      if (flags.json) {
        console.log(JSON.stringify(out, null, 2));
      } else {
        const m = res.metrics;
        console.log(
          `${statusBadge(res.status)} ${parsed.meta.fileName} | steps=${m.count} | R/O=${pct(m.ro)} | 0-reas=${pct(m.zeroReasRate)} | sum=${pct(m.summaryRate)} | lowRT=${m.lowRtSummaryCount} | speed=${num(m.reasTpsMedian)} tok/s`
        );
        console.log(`  reasons: ${res.reasons.join("; ")}`);
      }
      process.exitCode = exitCodeForStatus(res.status);
      return;
    }

    const days = flags.days ? Number(flags.days) : 7;
    const minSteps = flags["min-steps"] ? Number(flags["min-steps"]) : 3;
    const report = auditHistory(codexHome, config, {
      days: Number.isFinite(days) ? days : 7,
      minSteps: Number.isFinite(minSteps) ? minSteps : 3,
      accountId: typeof flags.account === "string" ? flags.account : null,
      allModels: Boolean(flags.all),
    });

    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printReportText(report);
    }

    const worst = report.accounts.some((a) => a.status === "DEGRADED")
      ? "DEGRADED"
      : report.accounts.some((a) => a.status === "SUSPECT")
        ? "SUSPECT"
        : "OK";
    process.exitCode = exitCodeForStatus(worst) || (report.skippedFiles ? 1 : 0);
    return;
  }

  console.error(`Unknown command: ${command}`);
  printHelp();
  process.exitCode = 1;
}

main().catch(error => {
  console.error("codex-canary: " + error.message);
  process.exitCode = 1;
});
