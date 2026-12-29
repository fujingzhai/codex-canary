import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { getConfigPath, readJsonSafe, writeJsonAtomic } from "../src/config.mjs";
import { findMissingNodePaths, installCanary } from "../src/installer.mjs";
import { resolveNodePath, stableNodePath } from "../src/node-path.mjs";

const cli = fileURLToPath(new URL("../bin/codex-canary.mjs", import.meta.url));
const posixOnly = { skip: process.platform === "win32" };
const temp = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "canary node's-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const keg = (prefix, formula, version) => {
  const dir = path.join(prefix, "Cellar", formula, version);
  fs.mkdirSync(path.join(dir, "bin"), { recursive: true });
  fs.writeFileSync(path.join(dir, "bin", "node"), version);
  return dir;
};
const relink = (target, link) => {
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.rmSync(link, { force: true });
  fs.symlinkSync(target, link);
};
const hookCommands = (home) => Object.values(readJsonSafe(path.join(home, "hooks.json")).hooks)
  .flat().flatMap((group) => group.hooks.map((hook) => hook.command));

test("Homebrew Cellar paths map to a link that survives an upgrade", posixOnly, (t) => {
  const prefix = temp(t);
  const link = path.join(prefix, "bin", "node");
  const old = keg(prefix, "node", "26.11.1");
  relink(path.join(old, "bin", "node"), link);
  assert.equal(stableNodePath(path.join(old, "bin", "node")), link);

  const next = keg(prefix, "node", "26.12.0");
  relink(path.join(next, "bin", "node"), link);
  fs.rmSync(old, { recursive: true });
  assert.equal(fs.readFileSync(link, "utf8"), "26.12.0");

  // node@24 is not linked into bin, so bin/node is a different binary.
  const versioned = keg(prefix, "node@24", "24.9.0");
  relink(versioned, path.join(prefix, "opt", "node@24"));
  assert.equal(stableNodePath(path.join(versioned, "bin", "node")),
    path.join(prefix, "opt", "node@24", "bin", "node"));
});

test("paths without a matching link are left unchanged", (t) => {
  const dir = temp(t);
  const plain = path.join(dir, "v26.11.1", "bin", "node");
  fs.mkdirSync(path.dirname(plain), { recursive: true });
  fs.writeFileSync(plain, "");
  assert.equal(stableNodePath(plain), plain);
  const missing = path.join(dir, "missing");
  assert.equal(stableNodePath(missing), missing);
});

test("--node is validated before anything is written", (t) => {
  const home = path.join(temp(t), "home");
  const broken = path.join(path.dirname(home), "broken");
  fs.writeFileSync(broken, "not node");
  for (const node of [true, "node", path.join(home, "missing"), broken]) {
    assert.throws(() => installCanary({ codexHome: home, node }), /Cannot use --node/);
  }
  assert.equal(fs.existsSync(home), false);
});

test("a chosen path is used everywhere, kept on upgrade and reset with auto", posixOnly, (t) => {
  const home = temp(t);
  const link = path.join(home, "my node");
  fs.symlinkSync(process.execPath, link);
  const toml = path.join(home, "config.toml");
  installCanary({ codexHome: home, statusline: true });
  const automatic = hookCommands(home);

  installCanary({ codexHome: home, node: link });
  const quoted = "'" + link.replace(/'/g, "'\\''") + "'";
  for (const command of hookCommands(home)) assert.ok(command.startsWith(quoted + " "));
  assert.ok(fs.readFileSync(path.join(home, "skills", "codex-canary", "SKILL.md"), "utf8").includes(quoted));
  assert.ok(fs.readFileSync(toml, "utf8").includes("command = " + JSON.stringify(link)));
  const [hook] = hookCommands(home);
  assert.equal(spawnSync("/bin/sh", ["-c", hook], { input: "{}" }).status, 0);

  assert.equal(installCanary({ codexHome: home }).nodePath, link);
  assert.equal(readJsonSafe(getConfigPath(home)).nodePath, link);
  installCanary({ codexHome: home, node: "auto" });
  assert.deepEqual(hookCommands(home), automatic);
  assert.equal(readJsonSafe(getConfigPath(home)).nodePath, null);
  assert.equal(resolveNodePath(undefined, path.join(home, "gone")).pinned, null);
});

test("status and report warn about a missing binary, install repairs hooks and footer", (t) => {
  const home = temp(t);
  const run = (...args) => spawnSync(process.execPath, [cli, ...args, "--codex-home", home], { encoding: "utf8" });
  installCanary({ codexHome: home, statusline: true });
  assert.deepEqual(findMissingNodePaths(home), []);
  assert.equal(run("status").stderr, "");

  const gone = path.join(home, "Cellar", "node", "26.11.1", "bin", "node");
  const hooksFile = path.join(home, "hooks.json");
  const toml = path.join(home, "config.toml");
  const doc = readJsonSafe(hooksFile);
  const quoted = process.platform === "win32" ? `"${gone}"` : "'" + gone.replace(/'/g, "'\\''") + "'";
  for (const groups of Object.values(doc.hooks)) {
    groups[0].hooks[0].command = quoted + " /x/codex-canary.mjs hook";
  }
  doc.hooks.Stop.push({ hooks: [{ type: "command", command: "/other/missing/tool hook" }] });
  writeJsonAtomic(hooksFile, doc);
  fs.writeFileSync(toml, fs.readFileSync(toml, "utf8")
    .replace(/^command = .*$/m, () => "command = " + JSON.stringify(gone)));

  assert.deepEqual(findMissingNodePaths(home), [gone]);
  for (const command of ["status", "report"]) {
    const result = run(command, "--json");
    assert.ok(result.stderr.includes(gone));
    assert.doesNotThrow(() => JSON.parse(result.stdout));
  }
  assert.equal(run("install").status, 0);
  assert.deepEqual(findMissingNodePaths(home), []);
  assert.equal(fs.readFileSync(toml, "utf8").includes("26.11.1"), false);
  assert.ok(hookCommands(home).includes("/other/missing/tool hook"));
});
