import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const MIN_NODE_MAJOR = 18;

function realpath(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    return null;
  }
}

/**
 * `process.execPath` is fully resolved, so under Homebrew it names a versioned
 * Cellar directory that disappears on upgrade. Prefer a link to the same binary.
 */
export function stableNodePath(execPath = process.execPath) {
  const real = realpath(execPath);
  if (!real) return execPath;
  const candidates = [];
  const keg = real.match(/^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/);
  if (keg) {
    // The opt link also covers formulas that are not linked into bin, such as node@24.
    candidates.push(`${keg[1]}/bin/node`, `${keg[1]}/opt/${keg[2]}/bin/node`);
  }
  if (process.platform !== "win32") {
    candidates.push("/opt/homebrew/bin/node", "/usr/local/bin/node");
  }
  return candidates.find((file) => realpath(file) === real) || execPath;
}

function nodeProblem(file) {
  if (typeof file !== "string" || !path.isAbsolute(file)) return "an absolute path is required";
  if (!fs.existsSync(file)) return "file not found: " + file;
  const run = spawnSync(file, ["--version"], { encoding: "utf8", timeout: 10_000, windowsHide: true });
  const major = Number(/^v(\d+)\./.exec(run.stdout || "")?.[1]);
  if (run.status !== 0 || !major) return "not a working Node.js binary: " + file;
  if (major < MIN_NODE_MAJOR) return `Node.js ${MIN_NODE_MAJOR} or later is required: ${file}`;
  return null;
}

/**
 * Pick the Node.js path to write into Codex's configuration.
 * An explicit choice is remembered across upgrades until it stops working or is reset with "auto".
 */
export function resolveNodePath(requested, saved = null) {
  if (requested !== undefined && requested !== "auto") {
    const problem = nodeProblem(requested);
    if (problem) throw new Error("Cannot use --node: " + problem);
    return { nodePath: requested, pinned: requested };
  }
  if (requested === undefined && saved && !nodeProblem(saved)) {
    return { nodePath: saved, pinned: saved };
  }
  return { nodePath: stableNodePath(), pinned: null };
}
