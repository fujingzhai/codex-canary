import fs from "node:fs";

const begin = "# >>> codex-canary statusline";
const end = "# <<< codex-canary statusline";
const provider = 'status_line_provider = { server = "codex-canary", tool = "statusline" } # codex-canary';
const tui = "[tui] # codex-canary";
const blank = { changed: false };

function save(file, before, after) {
  if (before === after) return blank;
  const backupPath = file + ".bak-codex-canary-statusline-" + Date.now();
  if (fs.existsSync(file)) fs.copyFileSync(file, backupPath);
  fs.writeFileSync(file, after, { mode: 0o600 });
  return { changed: true, backupPath };
}

// Edit only our own marked lines. For unusual TOML forms let the user choose
// a provider from Codex instead of rewriting unrelated TOML.
export function configureStatusline(file, home, entry, nodePath = process.execPath) {
  const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  const eol = before.includes("\r\n") ? "\r\n" : "\n";
  const rows = before.split(/\r?\n/);
  if (rows.includes(begin)) return { ...blank, reason: "already registered" };
  if (rows.some(line => !/^\s*#/.test(line) &&
      (/status_line_provider/.test(line) || /mcp_servers.*codex-canary/.test(line)))) {
    return { ...blank, reason: "existing provider or MCP registration preserved" };
  }
  if (/'''|"""|^\s*["']?(?:tui|mcp_servers)["']?\s*(?:=|\.)/m.test(before)) {
    return { ...blank, reason: "custom TOML layout preserved" };
  }
  const index = rows.findIndex(line => /^\s*\[\s*(?:tui|"tui"|'tui')\s*\]\s*(?:#.*)?$/.test(line));
  if (index < 0) rows.push(tui, provider);
  else rows.splice(index + 1, 0, provider);
  rows.push(begin, "[mcp_servers.codex-canary]", "command = " + JSON.stringify(nodePath),
    "args = " + JSON.stringify([entry, "statusline", "--codex-home", home]), end, "");
  return save(file, before, rows.join(eol));
}

function findManagedBlock(rows) {
  const index = rows.indexOf(begin);
  return index >= 0 && rows[index + 4] === end && rows[index + 1] === "[mcp_servers.codex-canary]" &&
    rows[index + 3].includes("codex-canary.mjs") ? index : -1;
}

export function readStatuslineNode(file) {
  if (!fs.existsSync(file)) return null;
  const rows = fs.readFileSync(file, "utf8").split(/\r?\n/);
  const index = findManagedBlock(rows);
  if (index < 0) return null;
  try {
    const command = JSON.parse(rows[index + 2].replace(/^command = /, ""));
    return typeof command === "string" ? command : null;
  } catch {
    return null;
  }
}

// Point an existing managed block at the current Node.js path.
export function refreshStatuslineNode(file, nodePath) {
  const current = readStatuslineNode(file);
  if (current === null || current === nodePath) return blank;
  const before = fs.readFileSync(file, "utf8");
  const rows = before.split(/\r?\n/);
  rows[findManagedBlock(rows) + 2] = "command = " + JSON.stringify(nodePath);
  return save(file, before, rows.join(before.includes("\r\n") ? "\r\n" : "\n"));
}

export function removeStatusline(file) {
  if (!fs.existsSync(file)) return blank;
  const before = fs.readFileSync(file, "utf8");
  const rows = before.split(/\r?\n/);
  const index = findManagedBlock(rows);
  if (index < 0) return blank;
  rows.splice(index, index + 5 === rows.length - 1 && rows[index + 5] === "" ? 6 : 5);
  const line = rows.indexOf(provider);
  if (line !== -1) rows.splice(line, 1);
  const section = rows.indexOf(tui);
  if (section !== -1 && /^(?:\[|$)/.test(rows.slice(section + 1).join("\n").trimStart())) {
    rows.splice(section, 1);
  }
  return save(file, before, rows.join(before.includes("\r\n") ? "\r\n" : "\n"));
}
