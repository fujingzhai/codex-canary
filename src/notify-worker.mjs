import { runCustomAlertCommand, sendDesktopNotification } from "./notify.mjs";

process.stdin.setEncoding("utf8");
let data = "";
for await (const chunk of process.stdin) data += chunk;
const { desktop, command, payload } = JSON.parse(data);
if (desktop) sendDesktopNotification("Codex Canary · Possible fallback", payload.message);
if (command) runCustomAlertCommand(command, payload);
