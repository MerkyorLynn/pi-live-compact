import { closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const appendFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0);

export function telemetryPath(env = process.env) {
  return env.PI_LIVE_COMPACT_LOG || join(homedir(), ".pi", "agent", "live-compact", "events.jsonl");
}

export function logEvent(event, env = process.env) {
  try {
    const file = telemetryPath(env);
    const configured = Number(env.PI_LIVE_COMPACT_LOG_MAX_KB) * 1024;
    const maxBytes = Number.isFinite(configured) && configured >= 1 ? configured : 1024 * 1024;
    const line = `${JSON.stringify({ timestamp: new Date().toISOString(), ...event, version, turnIndex: event.turnIndex ?? null, tailTokens: event.tailTokens ?? null })}\n`;
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const current = lstatSync(file, { throwIfNoEntry: false });
    if (current && !current.isFile()) return;
    if (current?.size && current.size + Buffer.byteLength(line) > maxBytes) renameSync(file, `${file}.1`);
    const fd = openSync(file, appendFlags | (constants.O_NONBLOCK ?? 0), 0o600);
    try {
      const info = fstatSync(fd);
      if (!info.isFile()) return;
      if (process.platform !== "win32" && (info.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
      writeFileSync(fd, line);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Telemetry must never affect compaction or the host turn.
  }
}
