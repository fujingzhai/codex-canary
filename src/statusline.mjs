import { createInterface } from "node:readline";
import { readThread } from "./alerts.mjs";

const uri = "ui://codex-canary/status";
const tool = {
  name: "statusline", title: "Codex Canary", description: "Local status for the displayed Codex thread.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  _meta: { "openai/ui": { entrypoints: [{ type: "statusline", resourceUri: uri }] } },
};

export function renderStatus(home, snapshot) {
  const thread = snapshot?.thread;
  let state;
  try { state = readThread(home, thread?.id); } catch { return "Canary · waiting"; }
  const model = [thread?.model?.display_name || thread?.model?.id, thread?.model?.reasoning_level]
    .filter(Boolean).join(" ").replace(/[\x00-\x1f\x7f]/g, "").slice(0, 80);
  const pending = state?.pending?.status;
  let label;
  if (pending) {
    const kind = pending === "DEGRADED" ? "Possible fallback" : "Unusual routing";
    label = (state.status !== pending ? "Earlier alert" : kind) + " · $codex-canary ack";
    if (state.status === "UNAVAILABLE") label = "audit unavailable · " + label;
    return { type: "text", props: { color: pending === "DEGRADED" ? "#ff6157" : "#efb341", weight: "bold" },
      children: ["⚠ Canary · " + label + (model ? " · " + model : "")] };
  }
  if (state?.status === "OK") label = "OK";
  else if (state?.status === "UNAVAILABLE") label = "audit unavailable";
  else if (state?.status === "CHECKING") label = "checking";
  else if (state?.status === "INCONCLUSIVE") label = "unverified";
  else if (state?.status === "INSUFFICIENT") label = "sampling";
  else if (state?.acknowledgedAt) label = state.status + " (ack)";
  else label = "waiting";
  return [model, "Canary " + label].filter(Boolean).join(" · ");
}

// A read-only MCP resource. The host supplies the displayed thread on each
// read, even if one server process is shared between multiple terminals.
export function respond(home, request) {
  if (!request || request.id === undefined) return null;
  const reply = { jsonrpc: "2.0", id: request.id };
  const params = request.params || {};
  let result;
  switch (request.method) {
    case "initialize":
      result = { protocolVersion: params.protocolVersion || "2025-06-18",
        capabilities: { tools: {}, resources: {} }, serverInfo: { name: "codex-canary", version: "1" } };
      break;
    case "ping": result = {}; break;
    case "tools/list": result = { tools: [tool] }; break;
    case "resources/list":
      result = { resources: [{ uri, name: "Codex Canary", mimeType: "application/json" }] };
      break;
    case "resources/templates/list": result = { resourceTemplates: [] }; break;
    case "resources/read": {
      if (params.uri !== uri) return { ...reply, error: { code: -32602, message: "Unknown resource" } };
      const tree = renderStatus(home, params._meta?.["com.openai/codex-statusline-state"]);
      result = { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(tree) }] };
      break;
    }
    case "tools/call":
      result = { isError: true, content: [{ type: "text", text: "Display only. Use the local Canary CLI for status." }] };
      break;
    default: return { ...reply, error: { code: -32601, message: "Unknown method" } };
  }
  return { ...reply, result };
}

export async function serveStatusline(home) {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let reply;
    try { reply = respond(home, JSON.parse(line)); }
    catch { reply = { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Invalid JSON" } }; }
    if (reply) process.stdout.write(JSON.stringify(reply) + "\n");
  }
}
