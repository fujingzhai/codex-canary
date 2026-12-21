import { spawnSync } from "node:child_process";

/**
 * Send a best-effort cross-platform OS desktop notification (macOS / Linux / Windows).
 * Never uses a shell for untrusted strings (prevents injection) and never throws.
 */
export function sendDesktopNotification(title, body) {
  const safeTitle = String(title || "codex-canary").slice(0, 120);
  const safeBody = String(body || "").replace(/\s+/g, " ").slice(0, 260);

  try {
    if (process.platform === "darwin") {
      // Pass title & body via argv so AppleScript cannot be injected
      spawnSync(
        "osascript",
        [
          "-e",
          "on run argv",
          "-e",
          "display notification (item 2 of argv) with title (item 1 of argv)",
          "-e",
          "end run",
          safeTitle,
          safeBody,
        ],
        { timeout: 2500, stdio: "ignore" }
      );
      return true;
    }

    if (process.platform === "linux") {
      const res = spawnSync("notify-send", ["-u", "critical", safeTitle, safeBody], {
        timeout: 2500,
        stdio: "ignore",
      });
      return res.status === 0;
    }

    if (process.platform === "win32") {
      // Safe Windows PowerShell balloon/toast via env vars
      const psScript = `
Add-Type -AssemblyName System.Windows.Forms
$n = New-Object System.Windows.Forms.NotifyIcon
$n.Icon = [System.Drawing.SystemIcons]::Warning
$n.BalloonTipTitle = $env:CODEX_CANARY_TITLE
$n.BalloonTipText = $env:CODEX_CANARY_BODY
$n.Visible = $true
$n.ShowBalloonTip(6000)
Start-Sleep -Milliseconds 1500
$n.Dispose()
`;
      spawnSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", psScript],
        {
          timeout: 4000,
          stdio: "ignore",
          env: {
            ...process.env,
            CODEX_CANARY_TITLE: safeTitle,
            CODEX_CANARY_BODY: safeBody,
          },
        }
      );
      return true;
    }
  } catch {
    // Best effort only
  }
  return false;
}

/**
 * Execute an optional user-configured alert command, passing structured alert JSON on stdin
 * and convenience summary fields in env vars.
 */
export function runCustomAlertCommand(commandStr, payload) {
  if (!commandStr || typeof commandStr !== "string" || !commandStr.trim()) {
    return false;
  }
  try {
    const res = spawnSync(commandStr, {
      shell: true,
      input: JSON.stringify(payload, null, 2) + "\n",
      timeout: 4500,
      stdio: ["pipe", "ignore", "ignore"],
      env: {
        ...process.env,
        CODEX_CANARY_STATUS: String(payload.status || ""),
        CODEX_CANARY_ACCOUNT: String(payload.accountId || ""),
        CODEX_CANARY_MESSAGE: String(payload.message || ""),
      },
    });
    return res.status === 0;
  } catch {
    return false;
  }
}
