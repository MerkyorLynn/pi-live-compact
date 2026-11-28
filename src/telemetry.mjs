import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const appendFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND
  | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function openLog(file) {
  const fd = openSync(file, appendFlags, 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw new Error("Log is not a file");
    if (process.platform !== "win32" && (info.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    return { fd, info };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export function telemetryPath(env = process.env) {
  return env.PI_LIVE_COMPACT_LOG || join(homedir(), ".pi", "agent", "live-compact", "events.jsonl");
}

export function logEvent(event, env = process.env) {
  let opened;
  try {
    const file = telemetryPath(env);
    const configured = Number(env.PI_LIVE_COMPACT_LOG_MAX_KB) * 1024;
    const maxBytes = Number.isFinite(configured) && configured >= 1 ? configured : 1024 * 1024;
    const line = `${JSON.stringify({ timestamp: new Date().toISOString(), ...event, version, turnIndex: event.turnIndex ?? null, tailTokens: event.tailTokens ?? null })}\n`;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const current = lstatSync(file, { throwIfNoEntry: false });
    if (current && !current.isFile()) return;
    opened = openLog(file);
    if (opened.info.size && opened.info.size + Buffer.byteLength(line) > maxBytes) {
      const old = opened.info;
      closeSync(opened.fd);
      opened = undefined;
      const latest = lstatSync(file, { throwIfNoEntry: false });
      if (latest?.ino === old.ino && latest.dev === old.dev) renameSync(file, `${file}.1`);
      opened = openLog(file);
    }
    writeFileSync(opened.fd, line);
  } catch {
    // Telemetry must never affect compaction or the host turn.
  } finally {
    if (opened) {
      try { closeSync(opened.fd); } catch { /* Best-effort telemetry. */ }
    }
  }
}
