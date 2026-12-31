import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { getCanaryDir, readJsonSafe, writeJsonAtomic } from "./config.mjs";

const chunkSize = 256 * 1024;
const hash = data => createHash("sha256").update(data).digest("hex");

// Split on LF bytes, not decoded chunks: a UTF-8 character can straddle reads.
// Snapshot the length so a concurrent append can't keep the hook here forever.
function* entries(fd, size, cursor, deadline) {
  const buf = Buffer.allocUnsafe(chunkSize);
  let position = cursor.offset;
  let fragments = [];
  while (position < size) {
    if (Date.now() >= deadline && cursor.offset > cursor.start) {
      cursor.paused = true;
      return;
    }
    const n = fs.readSync(fd, buf, 0, Math.min(size - position, chunkSize), position);
    if (!n) throw new Error("Rollout truncated during read");
    const chunk = buf.subarray(0, n);
    let start = 0;
    while (start < n) {
      const lf = chunk.indexOf(10, start);
      if (lf === -1 && position + n < size) {
        fragments.push(Buffer.from(chunk.subarray(start)));
        break;
      }
      const end = lf === -1 ? n : lf;
      const last = chunk.subarray(start, end);
      const line = (fragments.length ? Buffer.concat([...fragments, last]) : last).toString("utf8");
      fragments = [];
      start = lf === -1 ? n : lf + 1;
      if (line.trimStart()) {
        let entry;
        try {
          entry = JSON.parse(line);
        } catch (error) {
          // Don't commit a partial final record. Retry from its first byte.
          if (lf === -1 && error instanceof SyntaxError && line.trimStart().startsWith("{")) return;
          throw error;
        }
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          throw new SyntaxError("Expected a rollout object");
        }
        yield entry;
      }
      cursor.offset = position + start;
    }
    position += n;
  }
}

// Check both ends of the committed prefix. This catches common in-place
// truncate/rewrite cases even when the file has already regrown past offset.
function fingerprint(fd, offset) {
  const length = Math.min(offset, 4096);
  const bytes = Buffer.allocUnsafe(length * 2);
  if (fs.readSync(fd, bytes, 0, length, 0) !== length ||
      fs.readSync(fd, bytes, length, length, offset - length) !== length) {
    throw new Error("Rollout changed during read");
  }
  return hash(bytes);
}

function resume(file, key, fd, stat) {
  const saved = readJsonSafe(file);
  if (saved?.key !== key || !Number.isSafeInteger(saved.offset) || saved.offset <= 0 ||
      saved.offset > stat.size || saved.size > stat.size ||
      (saved.size === stat.size && saved.mtimeMs !== stat.mtimeMs) ||
      !saved.state?.meta || !Number.isSafeInteger(saved.state.sequence) ||
      !Array.isArray(saved.state.steps) || !Array.isArray(saved.state.responseIds) ||
      saved.fingerprint !== fingerprint(fd, saved.offset)) return null;
  return saved;
}

// Checkpoints are an optimization, not a second source of truth. Only live
// hooks use them; offline reports always see all responses in the file.
export function scanRollout(filePath, { codexHome, targetModels, deadline = Infinity }, parse) {
  const fd = fs.openSync(filePath, "r");
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error("Not a rollout file");
    const file = codexHome && path.join(getCanaryDir(codexHome), "state", "rollouts",
      hash(path.resolve(filePath)) + ".json");
    const key = JSON.stringify([1, stat.dev, stat.ino, stat.birthtimeMs, targetModels]);
    const saved = file && resume(file, key, fd, stat);
    const start = saved?.offset || 0;
    const cursor = { start, offset: start };
    const state = parse(entries(fd, stat.size, cursor, deadline), saved?.state);
    if (file && cursor.offset > start) {
      const checkpoint = {
        key, offset: cursor.offset, size: stat.size, mtimeMs: stat.mtimeMs,
        fingerprint: fingerprint(fd, cursor.offset), state,
      };
      try { writeJsonAtomic(file, checkpoint); }
      catch { /* A read-only or full cache must not invalidate a completed audit. */ }
    }
    return { state, mtimeMs: stat.mtimeMs, paused: cursor.paused };
  } finally {
    fs.closeSync(fd);
  }
}
