import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_TARGET_MODELS = ["gpt-6.3-astra"];

export const DEFAULT_CONFIG = {
  targetModels: DEFAULT_TARGET_MODELS,
  desktopNotify: true,
  injectContextOnDegraded: true,
  onAlertCommand: null,
  nodePath: null,
  autoVerify: false,
  probeIntervalMinutes: 15,
  maxProbesPerDay: 12,
  cooldownMinutes: 0,
  windowSteps: 20,
  windowHours: 24,
  baselineDays: 14,
  lowRtSummaryMaxTokens: 200,
};

export function getCodexHome() {
  return process.env.CODEX_HOME
    ? path.resolve(process.env.CODEX_HOME)
    : path.join(os.homedir(), ".codex");
}

export function getCanaryDir(codexHome = getCodexHome()) {
  return path.join(codexHome, "codex-canary");
}

export function getConfigPath(codexHome = getCodexHome()) {
  return path.join(getCanaryDir(codexHome), "config.json");
}

export function getStatePath(codexHome = getCodexHome()) {
  return path.join(codexHome, "cache", "codex-canary-state.json");
}

export function getBaselineCachePath(codexHome = getCodexHome()) {
  return path.join(codexHome, "cache", "codex-canary-baseline.json");
}

export function getAlertLogPath(codexHome = getCodexHome()) {
  return path.join(getCanaryDir(codexHome), "alert-history.json");
}

export function readJsonSafe(filePath, fallback = null) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export function loadConfig(codexHome = getCodexHome()) {
  const userCfg = readJsonSafe(getConfigPath(codexHome), {});
  return {
    ...DEFAULT_CONFIG,
    ...userCfg,
    targetModels:
      Array.isArray(userCfg.targetModels) && userCfg.targetModels.length > 0
        ? userCfg.targetModels
        : DEFAULT_CONFIG.targetModels,
  };
}
