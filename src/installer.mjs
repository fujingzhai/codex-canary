import { migrateAlerts } from "./alerts.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CONFIG,
  getBaselineCachePath,
  getCanaryDir,
  getCodexHome,
  getConfigPath,
  getStatePath,
  readJsonSafe,
  writeJsonAtomic,
} from "./config.mjs";
import { resolveNodePath } from "./node-path.mjs";
import {
  configureStatusline,
  readStatuslineNode,
  refreshStatuslineNode,
  removeStatusline,
} from "./statusline-config.mjs";
import { buildOpenAiYaml, buildSkillMarkdown } from "./skill-template.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(__dirname, "..");

const HOOK_EVENTS = ["PostToolUse", "Stop", "SessionStart", "Interrupt"];

function quoteArg(arg) {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(arg)) return arg;
  if (process.platform === "win32") {
    return `"${arg.replace(/"/g, '\\"')}"`;
  }
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

export function buildRunnerCommand(nodePath, entryPath) {
  return `${quoteArg(nodePath)} ${quoteArg(entryPath)}`;
}

// Inverse of quoteArg for the first word of a command.
function firstArg(command) {
  const double = command.match(/^"([^"]*)"/);
  if (double) return double[1];
  const single = command.match(/^'((?:[^']|'\\'')*)'/);
  if (single) return single[1].replace(/'\\''/g, "'");
  return command.split(/\s/, 1)[0];
}

/**
 * List Node.js paths that the installed hooks or status line still use but no longer exist.
 */
export function findMissingNodePaths(codexHome = getCodexHome()) {
  const groups = Object.values(readJsonSafe(path.join(codexHome, "hooks.json"), {}).hooks || {}).flat();
  const recorded = groups
    .flatMap((group) => (Array.isArray(group?.hooks) ? group.hooks : []))
    .filter(isCanaryHookEntry)
    .map((handler) => firstArg(handler.command));
  recorded.push(readStatuslineNode(path.join(codexHome, "config.toml")));
  return [...new Set(recorded)].filter((file) => file && path.isAbsolute(file) && !fs.existsSync(file));
}

/**
 * Copy the zero-dependency runtime into <codexHome>/codex-canary/runtime/
 * so hooks and skills remain permanent even when installed via ephemeral `npx`.
 */
export function syncRuntimeFiles(codexHome) {
  const runtimeDir = path.join(getCanaryDir(codexHome), "runtime");
  const binDir = path.join(runtimeDir, "bin");
  const srcDir = path.join(runtimeDir, "src");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(srcDir, { recursive: true });

  fs.copyFileSync(
    path.join(PACKAGE_ROOT, "package.json"),
    path.join(runtimeDir, "package.json")
  );
  const srcBin = path.join(PACKAGE_ROOT, "bin", "codex-canary.mjs");
  const dstBin = path.join(binDir, "codex-canary.mjs");
  fs.copyFileSync(srcBin, dstBin);
  try {
    fs.chmodSync(dstBin, 0o755);
  } catch {
    // ignore on Windows
  }

  for (const name of fs.readdirSync(path.join(PACKAGE_ROOT, "src"))) {
    if (!name.endsWith(".mjs")) continue;
    fs.copyFileSync(
      path.join(PACKAGE_ROOT, "src", name),
      path.join(srcDir, name)
    );
  }

  return { runtimeDir, entryPath: dstBin };
}

/**
 * Safely ensure `model_reasoning_summary = "detailed"` in top-level TOML of config.toml.
 * Preserves comments, formatting, and all [tables]. Creates a timestamped backup before editing.
 */
export function ensureDetailedReasoningSummary(configTomlPath) {
  const result = {
    changed: false,
    previousValue: null,
    backupPath: null,
    created: false,
  };

  if (!fs.existsSync(configTomlPath)) {
    fs.mkdirSync(path.dirname(configTomlPath), { recursive: true });
    fs.writeFileSync(
      configTomlPath,
      '# Added by codex-canary to unlock single-step silent downgrade detection\nmodel_reasoning_summary = "detailed"\n',
      "utf8"
    );
    result.changed = true;
    result.created = true;
    return result;
  }

  const original = fs.readFileSync(configTomlPath, "utf8");
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const lines = original.split(/\r?\n/);

  // Find the first TOML section header (`[foo]` or `[[foo]]`)
  let firstTableIdx = lines.length;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i])) {
      firstTableIdx = i;
      break;
    }
  }

  // Search for existing top-level `model_reasoning_summary = ...` before first table
  let existingIdx = -1;
  for (let i = 0; i < firstTableIdx; i++) {
    const m = lines[i].match(
      /^(\s*model_reasoning_summary\s*=\s*)(["'])([^"']*)\2(.*)$/
    );
    if (m) {
      existingIdx = i;
      result.previousValue = m[3];
      if (m[3] === "detailed") {
        return result; // Already detailed!
      }
      lines[i] = `${m[1]}"detailed"${m[4]}`;
      break;
    }
  }

  if (existingIdx === -1) {
    // Insert right after model_reasoning_effort or model if present, else right before first table
    let insertIdx = firstTableIdx;
    for (let i = 0; i < firstTableIdx; i++) {
      if (/^\s*model_reasoning_effort\s*=/.test(lines[i])) {
        insertIdx = i + 1;
        break;
      }
      if (/^\s*model\s*=/.test(lines[i])) {
        insertIdx = i + 1;
      }
    }
    lines.splice(insertIdx, 0, 'model_reasoning_summary = "detailed"');
  }

  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const backupPath = `${configTomlPath}.bak-codex-canary-${stamp}`;
  fs.writeFileSync(backupPath, original, { mode: 0o600 });

  const updated = lines.join(eol);
  fs.writeFileSync(configTomlPath, updated, "utf8");

  result.changed = true;
  result.backupPath = backupPath;
  return result;
}

function isCanaryHookEntry(handler) {
  return (
    handler &&
    typeof handler === "object" &&
    handler.type === "command" &&
    typeof handler.command === "string" &&
    /(?:^|[\\/])codex-canary\.mjs["']?\s+hook\s*$/.test(handler.command)
  );
}

/**
 * Idempotently register Canary hooks in <codexHome>/hooks.json
 * without disturbing any other user hooks.
 */
export function registerHooks(hooksJsonPath, hookCommand, events = HOOK_EVENTS) {
  let doc = readJsonSafe(hooksJsonPath, null);
  let backupPath = null;

  if (fs.existsSync(hooksJsonPath) && (!doc || typeof doc !== "object" || Array.isArray(doc)
      || (doc.hooks != null && (typeof doc.hooks !== "object" || Array.isArray(doc.hooks))))) {
    throw new Error("Cannot modify invalid hooks.json: " + hooksJsonPath);
  }
  const original = JSON.stringify(doc);
  if (!doc || typeof doc !== "object") {
    doc = { hooks: {} };
  }
  if (!doc.hooks || typeof doc.hooks !== "object") {
    doc.hooks = {};
  }

  for (const eventName of events) {
    const hookSpec = { type: "command", command: hookCommand, timeout: eventName === "Interrupt" ? 2 : 5 };
    if (doc.hooks[eventName] != null && !Array.isArray(doc.hooks[eventName])) {
      throw new Error("Invalid hook group: " + eventName);
    }
    const list = doc.hooks[eventName] || [];
    let updatedExisting = false;

    for (const group of list) {
      if (!group || !Array.isArray(group.hooks)) continue;
      for (let i = 0; i < group.hooks.length; i++) {
        if (isCanaryHookEntry(group.hooks[i])) {
          group.hooks[i] = { ...hookSpec };
          updatedExisting = true;
        }
      }
    }

    if (!updatedExisting) {
      list.push({ hooks: [{ ...hookSpec }] });
    }
    doc.hooks[eventName] = list;
  }

  if (JSON.stringify(doc) !== original) {
    if (fs.existsSync(hooksJsonPath)) {
      backupPath = hooksJsonPath + ".bak-codex-canary-" + Date.now();
      fs.copyFileSync(hooksJsonPath, backupPath);
    }
    writeJsonAtomic(hooksJsonPath, doc);
  }
  return { hooksJsonPath, backupPath, events, hookCommand };
}

/**
 * Remove only codex-canary hook entries from <codexHome>/hooks.json.
 */
export function unregisterHooks(hooksJsonPath) {
  const doc = readJsonSafe(hooksJsonPath, null);
  if (!doc || !doc.hooks || typeof doc.hooks !== "object") {
    return { removedCount: 0 };
  }

  let removedCount = 0;
  for (const eventName of Object.keys(doc.hooks)) {
    const list = doc.hooks[eventName];
    if (!Array.isArray(list) || !list.some(group => group?.hooks?.some?.(isCanaryHookEntry))) continue;

    const newList = [];
    for (const group of list) {
      if (!group || !Array.isArray(group.hooks)) {
        newList.push(group);
        continue;
      }
      const kept = group.hooks.filter((h) => {
        if (isCanaryHookEntry(h)) {
          removedCount += 1;
          return false;
        }
        return true;
      });
      if (kept.length > 0 || group.hooks.length === 0) {
        newList.push({ ...group, hooks: kept });
      }
    }

    if (newList.length > 0) {
      doc.hooks[eventName] = newList;
    } else {
      delete doc.hooks[eventName];
    }
  }

  if (removedCount > 0) {
    writeJsonAtomic(hooksJsonPath, doc);
  }
  return { removedCount };
}

export function installCanary(options = {}) {
  const codexHome = options.codexHome || getCodexHome();
  const enableDetailedSummary = options.enableDetailedSummary !== false;
  const installSkill = options.installSkill !== false;
  const desktopNotify = options.desktopNotify !== false;
  const onAlertCommand = options.onAlertCommand ?? undefined;

  const cfgPath = getConfigPath(codexHome);
  const existingCfg = readJsonSafe(cfgPath, {});
  const { nodePath, pinned } = resolveNodePath(options.node, existingCfg.nodePath);

  // 1. Copy permanent self-contained runtime under ~/.codex/codex-canary/runtime/
  const { runtimeDir, entryPath } = syncRuntimeFiles(codexHome);
  const runnerCmd = buildRunnerCommand(nodePath, entryPath);
  const hookCommand = `${runnerCmd} hook`;

  // 2. Write/merge config.json (preserving existing user preferences unless overridden)
  const mergedCfg = {
    ...DEFAULT_CONFIG,
    ...existingCfg,
    ...(options.autoVerify !== undefined ? { autoVerify: options.autoVerify } : {}),
    ...(options.desktopNotify !== undefined ? { desktopNotify } : {}),
    ...(onAlertCommand !== undefined ? { onAlertCommand } : {}),
    nodePath: pinned,
  };
  writeJsonAtomic(cfgPath, mergedCfg);
  migrateAlerts(codexHome, mergedCfg.autoVerify);

  // 3. Register hooks in ~/.codex/hooks.json
  const hooksJsonPath = path.join(codexHome, "hooks.json");
  const hooksResult = registerHooks(hooksJsonPath, hookCommand);

  // 4. Optionally enable model_reasoning_summary = "detailed" in config.toml
  const configTomlPath = path.join(codexHome, "config.toml");
  let summaryResult = { changed: false, skipped: !enableDetailedSummary };
  if (enableDetailedSummary) {
    summaryResult = ensureDetailedReasoningSummary(configTomlPath);
  }

  const refreshed = refreshStatuslineNode(configTomlPath, nodePath);
  const statuslineResult = refreshed.changed ? refreshed : options.statusline
    ? configureStatusline(configTomlPath, codexHome, entryPath, nodePath) : null;

  // 5. Install explicit-only Codex Skill (zero context pollution on normal turns)
  let skillPath = null;
  let skillPolicyPath = null;
  if (installSkill) {
    const skillDir = path.join(codexHome, "skills", "codex-canary");
    skillPath = path.join(skillDir, "SKILL.md");
    skillPolicyPath = path.join(skillDir, "agents", "openai.yaml");
    fs.mkdirSync(path.dirname(skillPolicyPath), { recursive: true });
    fs.writeFileSync(skillPath, buildSkillMarkdown(runnerCmd), "utf8");
    fs.writeFileSync(skillPolicyPath, buildOpenAiYaml(), "utf8");
  }

  return {
    codexHome,
    runtimeDir,
    entryPath,
    nodePath,
    runnerCmd,
    configPath: cfgPath,
    autoVerify: mergedCfg.autoVerify,
    hooksResult,
    summaryResult,
    statuslineResult,
    skillPath,
    skillPolicyPath,
  };
}

export function uninstallCanary(options = {}) {
  const codexHome = options.codexHome || getCodexHome();
  const hooksJsonPath = path.join(codexHome, "hooks.json");
  const canaryDir = getCanaryDir(codexHome);
  const skillDir = path.join(codexHome, "skills", "codex-canary");
  const statePath = getStatePath(codexHome);

  const hooksRemoved = unregisterHooks(hooksJsonPath);
  const statuslineResult = removeStatusline(path.join(codexHome, "config.toml"));

  let removedRuntime = false;
  if (fs.existsSync(canaryDir)) {
    fs.rmSync(canaryDir, { recursive: true, force: true });
    removedRuntime = true;
  }

  let removedSkill = false;
  if (fs.existsSync(skillDir)) {
    fs.rmSync(skillDir, { recursive: true, force: true });
    removedSkill = true;
  }

  let removedState = false;
  for (const p of [statePath, getBaselineCachePath(codexHome)]) {
    if (fs.existsSync(p)) {
      fs.rmSync(p, { force: true });
      removedState = true;
    }
  }

  // Check if any config.toml backup exists so we can inform the user
  let configBackups = [];
  try {
    configBackups = fs
      .readdirSync(codexHome)
      .filter((n) => n.startsWith("config.toml.bak-codex-canary-"))
      .map((n) => path.join(codexHome, n));
  } catch {
    // ignore
  }

  return {
    codexHome,
    hooksRemoved: hooksRemoved.removedCount,
    statuslineResult,
    removedRuntime,
    removedSkill,
    removedState,
    configBackups,
  };
}
