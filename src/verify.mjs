import { spawnSync } from "node:child_process";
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
  let structuredError = false;
  if (status >= 400 && body) {
    try {
      const parsed = JSON.parse(body);
      structuredError = typeof (parsed?.detail ?? parsed?.error?.message ?? parsed?.error) === "string";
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
    status === 400 && structuredError &&
    typeof errorMessage === "string" &&
    /^audio input is not supported\b/i.test(errorMessage);

  let verdict = "INCONCLUSIVE";
  let summary = "";

  let usage = null;
  let completed = false;
  if (status === 200) {
    for (const line of (body || "").split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      let event;
      try { event = JSON.parse(line.slice(5)); } catch { continue; }
      if (event.type !== "response.completed" || event.response?.status !== "completed") continue;
      completed = true;
      const u = event.response.usage;
      if (u && Number.isSafeInteger(u.input_tokens) && Number.isSafeInteger(u.output_tokens)) {
        usage = { input: u.input_tokens, output: u.output_tokens, total: u.input_tokens + u.output_tokens };
      }
    }
  }

  if (completed) {
    verdict = "GENUINE";
    summary =
      safetyBuffering === "true"
        ? `${model}: audio input accepted (HTTP 200) and x-codex-safety-buffering-enabled=true.`
        : `Audio input accepted (HTTP 200) for ${model} (safety-buffering header: ${safetyBuffering ?? "absent"}).`;
  } else if (audioUnsupported) {
    verdict = "DOWNGRADED";
    summary = `Possible fallback: requested ${model}, backend rejected audio with HTTP 400 ("${errorMessage}") and x-codex-safety-buffering-enabled is ${safetyBuffering ?? "absent"}.`;
  } else if (status === 401 || status === 403) {
    verdict = "AUTH_OR_BLOCKED";
    summary = `Request rejected with HTTP ${status} (${errorMessage || "auth expired or Cloudflare challenge"}).`;
  } else {
    verdict = "INCONCLUSIVE";
    summary = `Unexpected HTTP ${status ?? "network error"}${errorMessage ? `: ${errorMessage}` : ""}.`;
  }

  return {
    verdict, completed, usage,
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

// Fixed destination, no redirects, no prompt history. Keep credentials off argv and disk.
export async function runAudioVerifyProbe(options = {}) {
  const { codexHome = getCodexHome(), model = "gpt-6.3-astra", timeoutSec = 20,
    expectedAccountId } = options;
  const { accessToken, accountId, planType } = loadCodexAuth(codexHome);
  if (expectedAccountId && accountId !== expectedAccountId) {
    throw new Error("Codex account changed");
  }
  if ([accessToken, accountId].some(v => v && !/^[a-zA-Z0-9_.~+\/=:-]+$/.test(v))) {
    throw new Error("Invalid credential format");
  }
  const requestBody = JSON.stringify(buildAudioProbeRequestBody({
    model, wavBase64: buildSilentWavBase64(),
  }));
  const headers = {
    Authorization: 'Bearer ' + accessToken,
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    Originator: 'codex_cli_rs',
  };
  if (accountId) headers['ChatGPT-Account-Id'] = accountId;
  const config = Object.entries(headers).map(([k, v]) => 'header = ' + JSON.stringify(k + ': ' + v));
  config.push('data-binary = ' + JSON.stringify(requestBody));
  const curl = spawnSync("curl", ["-q", "-sS", "-i", "--max-time", String(timeoutSec),
    "-K", "-", RESPONSES_URL], {
    input: config.join("\n") + "\n", encoding: "utf8", timeout: (timeoutSec + 2) * 1000,
    maxBuffer: 2 * 1024 * 1024,
  });
  let parsed;
  let transport = "curl";
  if (curl.error?.code === "ENOENT") {
    transport = "fetch";
    const response = await fetch(RESPONSES_URL, {
      method: "POST", headers, body: requestBody, redirect: "error",
      signal: AbortSignal.timeout(timeoutSec * 1000),
    });
    parsed = { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
  } else {
    if (curl.status !== 0) throw new Error("Audio check transport failed (curl " + (curl.status ?? "timeout") + ")");
    parsed = parseCurlHttpOutput(curl.stdout || "");
  }
  return {
    checkedAt: new Date().toISOString(), accountId, jwtPlanType: planType, transport,
    ...interpretAudioProbeResult({ ...parsed, model }),
  };
}
