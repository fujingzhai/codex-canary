import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getCodexHome, readJsonSafe } from "./config.mjs";

const RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";

/**
 * Generate a minimal valid 0.2s 8kHz 16-bit mono PCM silent WAV buffer (base64).
 */
export function buildSilentWavBase64(durationSec = 0.2, sampleRate = 8000) {
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataSize = numSamples * 2; // 16-bit mono
  const buf = Buffer.alloc(44 + dataSize);

  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  // remaining bytes are already zero (silence)

  return buf.toString("base64");
}

export function decodeJwtPayload(token) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length < 2) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

export function loadCodexAuth(codexHome = getCodexHome()) {
  const authPath = path.join(codexHome, "auth.json");
  const auth = readJsonSafe(authPath, null);
  if (!auth) {
    throw new Error(`Codex auth.json not found or unreadable at ${authPath}`);
  }
  const accessToken = auth.tokens?.access_token || null;
  if (!accessToken) {
    throw new Error(
      `No ChatGPT OAuth access_token found in ${authPath}. Please sign in to Codex first.`
    );
  }
  const jwt = decodeJwtPayload(accessToken);
  const authClaims = jwt?.["https://api.openai.com/auth"] || {};
  const accountId =
    auth.tokens?.account_id || authClaims.chatgpt_account_id || null;
  const planType = authClaims.chatgpt_plan_type || null;
  return { accessToken, accountId, planType, authPath };
}

/**
 * Parse raw HTTP headers + body from curl `-i` output (supports proxy CONNECT preamble).
 */
export function parseCurlHttpOutput(rawText) {
  // Split HTTP response blocks separated by blank lines (\r\n\r\n or \n\n)
  // Proxy CONNECT creates a preliminary "HTTP/1.1 200 Connection established" header block.
  let rest = rawText;
  let status = null;
  let headers = {};

  while (/^HTTP\/\d(?:\.\d)?\s+\d{3}/i.test(rest)) {
    const sepMatch = rest.match(/\r?\n\r?\n/);
    if (!sepMatch) break;
    const headerBlock = rest.slice(0, sepMatch.index);
    rest = rest.slice(sepMatch.index + sepMatch[0].length);

    const headerLines = headerBlock.split(/\r?\n/);
    const statusLine = headerLines.shift() || "";
    const statusMatch = statusLine.match(/^HTTP\/\S+\s+(\d{3})/i);
    const code = statusMatch ? Number(statusMatch[1]) : null;

    const parsedHeaders = {};
    for (const line of headerLines) {
      const idx = line.indexOf(":");
      if (idx > 0) {
        const k = line.slice(0, idx).trim().toLowerCase();
        const v = line.slice(idx + 1).trim();
        parsedHeaders[k] = v;
      }
    }

    status = code;
    headers = parsedHeaders;

    // If this was a 200 Connection Established from an HTTP proxy or 1xx interim, continue to next block
    if (
      (code === 200 && /connection established/i.test(statusLine)) ||
      (code >= 100 && code < 200)
    ) {
      continue;
    }
    break;
  }

  return { status, headers, body: rest };
}

/**
 * Interpret audio-probe HTTP status, headers, and response body into a verdict.
 */
export function interpretAudioProbeResult({ status, headers, body, model }) {
  const safetyBuffering = headers["x-codex-safety-buffering-enabled"] ?? null;
  const fasterModel = headers["x-codex-safety-buffering-faster-model"] ?? null;
  const planType = headers["x-codex-plan-type"] ?? null;
  const activeLimit = headers["x-codex-active-limit"] ?? null;

  let errorMessage = null;
  if (status >= 400 && body) {
    try {
      const parsed = JSON.parse(body);
      errorMessage =
        parsed?.detail ||
        parsed?.error?.message ||
        (typeof parsed?.error === "string" ? parsed.error : null) ||
        body.slice(0, 300);
    } catch {
      errorMessage = body.slice(0, 300).trim();
    }
  }

  const audioUnsupported =
    status === 400 &&
    typeof errorMessage === "string" &&
    /audio input is not supported/i.test(errorMessage);

  let verdict = "INCONCLUSIVE";
  let summary = "";

  if (status === 200) {
    verdict = "GENUINE";
    summary =
      safetyBuffering === "true"
        ? `Confirmed genuine ${model}: audio input accepted (HTTP 200) and x-codex-safety-buffering-enabled=true.`
        : `Audio input accepted (HTTP 200) for ${model} (safety-buffering header: ${safetyBuffering ?? "absent"}).`;
  } else if (audioUnsupported) {
    verdict = "DOWNGRADED";
    summary = `Confirmed silent downgrade: requested ${model} (which natively supports audio), but backend rejected audio with HTTP 400 ("${errorMessage}") and x-codex-safety-buffering-enabled is ${safetyBuffering ?? "absent"}.`;
  } else if (status === 401 || status === 403) {
    verdict = "AUTH_OR_BLOCKED";
    summary = `Request rejected with HTTP ${status} (${errorMessage || "auth expired or Cloudflare challenge"}).`;
  } else {
    verdict = "INCONCLUSIVE";
    summary = `Unexpected HTTP ${status ?? "network error"}${errorMessage ? `: ${errorMessage}` : ""}.`;
  }

  return {
    verdict,
    model,
    httpStatus: status,
    safetyBuffering,
    fasterModel,
    planType,
    activeLimit,
    errorMessage,
    summary,
  };
}

export function buildAudioProbeRequestBody({
  model = "gpt-6.3-astra",
  wavBase64,
  effort = "low",
}) {
  return {
    model,
    instructions: "",
    input: [
      {
        role: "user",
        content: [
          { type: "input_text", text: "Reply with OK only." },
          {
            type: "input_audio",
            audio_url: `data:audio/wav;base64,${wavBase64}`,
          },
        ],
      },
    ],
    reasoning: { effort },
    stream: true,
    store: false,
  };
}

/**
 * Execute a SINGLE manual-only native audio capability probe against the official Codex endpoint.
 * Uses curl with stdin config (`-K -`) so OAuth tokens never appear in process arguments (`ps aux`).
 */
export async function runAudioVerifyProbe(options = {}) {
  const codexHome = options.codexHome || getCodexHome();
  const model = options.model || "gpt-6.3-astra";
  const timeoutSec = options.timeoutSec || 25;

  const { accessToken, accountId, planType } = loadCodexAuth(codexHome);
  const wavBase64 = buildSilentWavBase64(0.2, 8000);

  const requestBody = JSON.stringify(
    buildAudioProbeRequestBody({ model, wavBase64 })
  );

  // Prefer curl because it natively honors HTTP/HTTPS/SOCKS5 proxies & system proxy settings.
  const curlCheck = spawnSync("curl", ["--version"], { encoding: "utf8" });
  if (curlCheck.status === 0) {
    // Pass sensitive Authorization header via curl config on stdin? Note curl cannot read both
    // -K - and --data-binary @- from stdin simultaneously, so write body to a temp 0600 file or
    // config to a temp 0600 file and remove in finally.
    const tmpDir = path.join(codexHome, "cache");
    fs.mkdirSync(tmpDir, { recursive: true });
    const cfgPath = path.join(tmpDir, `.canary-probe-${process.pid}-${Date.now()}.cfg`);
    try {
      const cfgLines = [
        `header = "Authorization: Bearer ${accessToken}"`,
        `header = "Content-Type: application/json"`,
        `header = "Accept: text/event-stream"`,
        `header = "Originator: codex_cli_rs"`,
      ];
      if (accountId) {
        cfgLines.push(`header = "ChatGPT-Account-Id: ${accountId}"`);
      }
      fs.writeFileSync(cfgPath, cfgLines.join("\n") + "\n", { mode: 0o600 });

      const res = spawnSync(
        "curl",
        [
          "-sS",
          "-i",
          "--max-time",
          String(timeoutSec),
          "-K",
          cfgPath,
          "-X",
          "POST",
          "--data-binary",
          "@-",
          RESPONSES_URL,
        ],
        {
          input: requestBody,
          encoding: "utf8",
          maxBuffer: 2 * 1024 * 1024,
        }
      );

      if (res.error) {
        throw res.error;
      }
      if (res.status !== 0 && !res.stdout) {
        throw new Error(`curl failed (exit ${res.status}): ${(res.stderr || "").trim()}`);
      }

      const parsed = parseCurlHttpOutput(res.stdout || "");
      return {
        checkedAt: new Date().toISOString(),
        accountId,
        jwtPlanType: planType,
        transport: "curl",
        ...interpretAudioProbeResult({ ...parsed, model }),
      };
    } finally {
      try {
        fs.unlinkSync(cfgPath);
      } catch {
        // ignore
      }
    }
  }

  // Fallback to Node fetch
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    Originator: "codex_cli_rs",
  };
  if (accountId) headers["ChatGPT-Account-Id"] = accountId;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutSec * 1000);
  try {
    const resp = await fetch(RESPONSES_URL, {
      method: "POST",
      headers,
      body: requestBody,
      signal: controller.signal,
    });
    const respHeaders = {};
    resp.headers.forEach((v, k) => {
      respHeaders[k.toLowerCase()] = v;
    });
    const bodyText = resp.status >= 400 ? await resp.text() : "";
    try {
      await resp.body?.cancel();
    } catch {
      // ignore
    }
    return {
      checkedAt: new Date().toISOString(),
      accountId,
      jwtPlanType: planType,
      transport: "fetch",
      ...interpretAudioProbeResult({
        status: resp.status,
        headers: respHeaders,
        body: bodyText,
        model,
      }),
    };
  } finally {
    clearTimeout(timer);
  }
}
