import { setTimeout as sleep } from "node:timers/promises";
import { completeProbe, readThread, reportDelivery, retryDelivery, warningText } from "./alerts.mjs";
import { loadConfig } from "./config.mjs";
import { runCustomAlertCommand, sendDesktopNotification } from "./notify.mjs";
import { runAudioVerifyProbe } from "./verify.mjs";

process.stdin.setEncoding("utf8");
let data = "";
for await (const chunk of process.stdin) data += chunk;
const { codexHome: home, probe, delivery } = JSON.parse(data);
const config = loadConfig(home);

async function deliver(job, retry = true) {
  let failed = false;
  for (const channel of job.channels) {
    const doc = readThread(home, job.sessionId);
    if (!doc?.pending || doc.pending.id !== job.incident) return;
    const acct = doc.accountId?.slice(0, 8) || "unknown";
    const message = warningText(doc.pending) + " (" + acct + ", " + doc.sessionId.slice(0, 12) + ")";
    const ok = channel === "desktop"
      ? sendDesktopNotification("Codex Canary", message)
      : runCustomAlertCommand(config.onAlertCommand, {
          event: "downgrade_suspected", status: doc.status, accountId: doc.accountId,
          planType: doc.planType, sessionId: doc.sessionId, tier: doc.pending.tier,
          metrics: doc.pending.metrics || doc.metrics, reasons: doc.pending.reasons, checkedAt: doc.checkedAt,
          incidentId: job.incident, probe: doc.probe, message,
        });
    reportDelivery(home, job, channel, ok);
    if (!ok) failed = true;
  }
  if (failed && retry) {
    await sleep(15100);
    const next = retryDelivery(home, job, config);
    if (next) await deliver(next, false);
  }
}

const deliveries = delivery ? [delivery] : [];
if (probe && config.autoVerify === true && probe.model === "gpt-6.3-astra") {
  let result = {};
  try {
    result = await runAudioVerifyProbe({
      codexHome: home, expectedAccountId: probe.accountId, model: probe.model,
    });
  } catch { /* Network and auth failures are not evidence of a fallback. */ }
  deliveries.push(...completeProbe(home, probe, result, config));
}
await Promise.all(deliveries.map(job => deliver(job)));
