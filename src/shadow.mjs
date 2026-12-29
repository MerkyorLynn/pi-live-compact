import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync,
  mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { logEvent } from "./telemetry.mjs";

export const RECALL_MAX_BYTES = 8 * 1024 * 1024;
const META_MAX_BYTES = 64 * 1024;
const VERSIONS = ["v3", "v2"];
const KEY = /^[0-9a-f]{32}$/;
const ACTIVITY_MARKER = /^([0-9a-f]{32})\.(pin|evict)\.([1-9]\d{0,9})\.[0-9a-f-]{36}$/;
const PRIVATE_MODES = process.platform !== "win32";
const LINKLESS_ERROR_CODES = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "ENOSYS", "EINVAL"]);
const PRUNE_CACHE_TTL_MS = 60_000;
const PRUNE_CACHE_MAX_ENTRIES = 4096;
const dirBytesCache = new Map();

class InvalidRecord extends Error {
  constructor(reason = "invalid_record", toolCallId) {
    super(reason);
    this.toolCallId = toolCallId;
  }
}

export function isPersisted(manager) {
  if (typeof manager?.isPersisted === "function") return manager.isPersisted() !== false;
  if (typeof manager?.getSessionFile === "function") return Boolean(manager.getSessionFile());
  return true;
}

export function shadowRoot(env = process.env) {
  return env.PI_LIVE_COMPACT_SHADOW || join(homedir(), ".pi", "agent", "live-compact", "shadow");
}

export function sha256(value) {
  return createHash("sha256").update(Buffer.isBuffer(value) ? value : String(value)).digest("hex");
}

function sessionKey(sessionId) {
  return sha256(sessionId).slice(0, 32);
}

function targetKey(sessionId, targetId) {
  return sha256(`${sessionId}\0${targetId}`).slice(0, 32);
}

function directoryInfo(path) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && !info.isDirectory()) throw new Error("unsafe_shadow_directory");
  return info;
}

function makePrivateDirectory(path) {
  if (!directoryInfo(path)) {
    const created = mkdirSync(path, { recursive: true, mode: 0o700 });
    if (created && PRIVATE_MODES) chmodSync(path, 0o700);
  }
  const info = directoryInfo(path);
  if (!info || (PRIVATE_MODES && (info.mode & 0o777) !== 0o700)) throw new Error("unprotected_shadow_directory");
}

function activityMarker(dir, key, kind) {
  const marker = join(dir, `${key}.${kind}.${process.pid}.${randomUUID()}`);
  writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
  return () => {
    try { rmSync(marker, { force: true }); } catch { /* An unreadable marker remains conservative. */ }
  };
}

function activeKeys(dir, kind, key) {
  const keys = new Set();
  for (const name of readdirSync(dir)) {
    const match = ACTIVITY_MARKER.exec(name);
    if (!match || match[2] !== kind || (key && match[1] !== key)) continue;
    const pid = Number(match[3]);
    if (pid > 0x7fffffff) continue;
    try {
      if (pid !== process.pid) process.kill(pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") {
        rmSync(join(dir, name), { force: true });
        continue;
      }
    }
    keys.add(match[1]);
  }
  return keys;
}

export function pinShadowSession(sessionId, root = shadowRoot()) {
  if (!sessionId) return undefined;
  let release;
  try {
    const base = resolve(root);
    makePrivateDirectory(base);
    const dir = join(base, ".active");
    makePrivateDirectory(dir);
    const key = sessionKey(sessionId);
    release = activityMarker(dir, key, "pin");
    // A new session pins before it checks for eviction, so either it sees the
    // evictor or the evictor sees this live session before removing files.
    if (!activeKeys(dir, "evict", key).size) return release;
  } catch {
    // Storage may be unavailable or an eviction may be finishing.
  }
  release?.();
}

function sessionDirectory(root, version, key) {
  const versionPath = join(root, version);
  const path = join(versionPath, key);
  if (directoryInfo(root) && directoryInfo(versionPath) && directoryInfo(path)) return path;
}

export function hasShadowSession(sessionId, root) {
  if (!sessionId) return false;
  try {
    return VERSIONS.some((version) => sessionDirectory(root, version, sessionKey(sessionId)));
  } catch {
    return false;
  }
}

function readRegularFile(path, limit) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return undefined;
  if (!info.isFile() || info.size > limit) throw new InvalidRecord();
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > limit) throw new InvalidRecord();
    const bytes = readFileSync(fd);
    if (bytes.length > limit) throw new InvalidRecord();
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function parseRecord(data, sessionId, key) {
  let meta;
  try {
    meta = JSON.parse(data.toString("utf8"));
  } catch {
    throw new InvalidRecord();
  }
  if (typeof meta?.targetId !== "string" || targetKey(sessionId, meta.targetId) !== key
    || !/^[0-9a-f]{64}$/.test(meta.sha256)) throw new InvalidRecord();
  return meta;
}

export function* shadowRecords(sessionId, root = shadowRoot()) {
  if (!sessionId) return;
  const key = sessionKey(sessionId);
  for (const version of VERSIONS) {
    try {
      const dir = sessionDirectory(root, version, key);
      if (!dir) continue;
      const suffix = version === "v3" ? ".meta.json" : ".json";
      for (const name of readdirSync(dir).sort()) {
        if (!name.endsWith(suffix)) continue;
        const target = name.slice(0, -suffix.length);
        if (KEY.test(target)) yield { dir, key: target, version };
      }
    } catch {
      // An unreadable version directory does not obscure records in the other version.
    }
  }
}

export function readShadowRecord({ dir, key, version }, sessionId, { maxBytes = RECALL_MAX_BYTES, toolCallId, cutId, metadataOnly = false } = {}) {
  const legacy = version === "v2";
  const file = join(dir, `${key}${legacy ? ".json" : ".meta.json"}`);
  const data = readRegularFile(file, legacy ? maxBytes : Math.min(META_MAX_BYTES, maxBytes));
  if (!data) return undefined;
  const meta = parseRecord(data, sessionId, key);
  if (toolCallId !== undefined && meta.toolCallId !== toolCallId) return undefined;
  if (cutId !== undefined && (meta.archiveKind || (meta.targetId !== cutId && meta.toolCallId !== cutId))) return undefined;
  if (metadataOnly) return meta;
  if (legacy && typeof meta.text !== "string") throw new InvalidRecord("invalid_record", meta.toolCallId);
  const path = join(dir, `${key}.txt`);
  const body = legacy ? Buffer.from(meta.text) : readRegularFile(path, maxBytes);
  if (!body || (!legacy && meta.bytes !== body.length)) throw new InvalidRecord("bytes_mismatch", meta.toolCallId);
  if (sha256(body) !== meta.sha256) throw new InvalidRecord("sha256_mismatch", meta.toolCallId);
  const text = legacy ? meta.text : body.toString("utf8");
  const lines = text.split("\n").length;
  if (!legacy && lines !== meta.lines) throw new InvalidRecord("lines_mismatch", meta.toolCallId);
  return { ...meta, text, lines, bytes: body.length, ...(legacy ? {} : { path }) };
}

// Direct, session-scoped lookup. A queued edit must still have a readable
// original when the host is ready to commit it.
export function verifyFold(target, checksum, sessionId, root) {
  const dir = sessionDirectory(root, "v3", sessionKey(sessionId));
  if (!dir) return false;
  const ref = { dir, key: targetKey(sessionId, target), version: "v3" };
  const record = readShadowRecord(ref, sessionId, { toolCallId: target });
  return record?.archiveKind === "fold" && record.sha256 === checksum;
}

function writeExclusiveDirect(path, data) {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  let fd;
  try {
    fd = openSync(path, flags, 0o600);
  } catch (error) {
    if (error.code === "EEXIST") return false;
    throw error;
  }
  let completed = false;
  try {
    if (PRIVATE_MODES && (fstatSync(fd).mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    writeFileSync(fd, data);
    fsyncSync(fd);
    completed = true;
    return true;
  } finally {
    closeSync(fd);
    if (!completed) {
      try { rmSync(path, { force: true }); } catch { /* A later quota pass can reclaim this session. */ }
    }
  }
}

function writeNewFile(path, data) {
  const staging = `${path}.${randomUUID()}`;
  const temp = `${staging}.tmp`;
  try {
    const fd = openSync(temp, "wx", 0o600);
    try {
      if (PRIVATE_MODES && (fstatSync(fd).mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
      writeFileSync(fd, data);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    // Publish the fsynced file with no replacement, even if a second process targets the same ID.
    renameSync(temp, staging);
    try {
      linkSync(staging, path);
      return true;
    } catch (error) {
      if (error.code === "EEXIST") return false;
      if (!LINKLESS_ERROR_CODES.has(error.code)) throw error;
      return writeExclusiveDirect(path, data);
    }
  } finally {
    for (const candidate of [temp, staging]) {
      try { rmSync(candidate, { force: true }); } catch { /* A later quota pass can reclaim this session. */ }
    }
  }
}

function shadowMaxBytes(env = process.env) {
  const bytes = Number(env.PI_LIVE_COMPACT_SHADOW_MAX_MB) * 1024 * 1024;
  return Number.isFinite(bytes) && bytes >= 1 ? Math.floor(bytes) : 512 * 1024 * 1024;
}

function directoryBytes(path, info, forceRefresh, now) {
  if (!forceRefresh) {
    const cached = dirBytesCache.get(path);
    if (cached && cached.dev === info.dev && cached.ino === info.ino
      && cached.mtimeMs === info.mtimeMs && cached.ctimeMs === info.ctimeMs
      && now - cached.ts < PRUNE_CACHE_TTL_MS) {
      return cached.bytes;
    }
  }
  const bytes = readdirSync(path).reduce((sum, name) => {
    const file = lstatSync(join(path, name), { throwIfNoEntry: false });
    return sum + (file?.isFile() ? file.size : 0);
  }, 0);
  if (dirBytesCache.size >= PRUNE_CACHE_MAX_ENTRIES && !dirBytesCache.has(path)) {
    dirBytesCache.delete(dirBytesCache.keys().next().value);
  }
  dirBytesCache.set(path, { dev: info.dev, ino: info.ino, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, bytes, ts: now });
  return bytes;
}

export function pruneShadow(root, sessionId, turnIndex) {
  const currentKey = sessionKey(sessionId);
  const maxBytes = shadowMaxBytes();
  const directories = [];
  const now = Date.now();
  let totalBytes = 0;
  try {
    for (const version of VERSIONS) {
      const folder = join(root, version);
      if (!directoryInfo(folder)) continue;
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (!entry.isDirectory() || !KEY.test(entry.name)) continue;
        const path = join(folder, entry.name);
        const info = directoryInfo(path);
        if (!info) continue;
        const bytes = directoryBytes(path, info, entry.name === currentKey, now);
        totalBytes += bytes;
        if (entry.name !== currentKey) directories.push({ path, key: entry.name, info, bytes });
      }
    }
    if (totalBytes <= maxBytes) return;
    const activityDir = join(root, ".active");
    makePrivateDirectory(activityDir);
    const pinned = activeKeys(activityDir, "pin");
    for (const { path, key, info, bytes } of directories.sort((a, b) => a.info.mtimeMs - b.info.mtimeMs)) {
      if (totalBytes <= maxBytes) break;
      if (pinned.has(key)) continue;
      let release;
      try {
        release = activityMarker(activityDir, key, "evict");
        if (activeKeys(activityDir, "pin", key).size) continue;
        const currentInfo = directoryInfo(path);
        if (!currentInfo || currentInfo.ino !== info.ino || currentInfo.mtimeMs !== info.mtimeMs) continue;
        rmSync(path, { recursive: true, force: true });
        dirBytesCache.delete(path);
        totalBytes -= bytes;
        logEvent({ event: "shadow_eviction", result: "removed", bytes, totalBytes, turnIndex });
      } catch {
        logEvent({ event: "shadow_eviction", result: "failed", turnIndex });
      } finally {
        release?.();
      }
    }
    if (totalBytes > maxBytes) logEvent({ event: "shadow_eviction", result: "over_limit", totalBytes, maxBytes, turnIndex });
  } catch {
    logEvent({ event: "shadow_eviction", result: "failed", turnIndex });
  }
}

// A card can be priced before creating the backup. Only rememberOriginal
// verifies that a readable copy actually exists at this destination.
export function shadowTarget(sessionId, targetId, root) {
  const dir = vaultDirectory(sessionId, root);
  const key = targetKey(sessionId, targetId);
  return { dir, key, path: join(dir, `${key}.txt`) };
}

export function rememberOriginal(cut, sessionId, root = shadowRoot(), { turnIndex, deferPrune = false } = {}) {
  const targetId = String(cut.targetId || cut.toolCallId || "");
  function unavailable(status, reason) {
    logEvent({ event: "shadow", result: status, targetId, reason, turnIndex });
    return { status };
  }
  if (!targetId || !sessionId) return unavailable("unavailable", !targetId ? "missing_target" : "missing_session");
  if (Buffer.byteLength(cut.text) > RECALL_MAX_BYTES) return unavailable("full", "archive_limit");

  const base = resolve(root);
  const { dir, key, path } = shadowTarget(sessionId, targetId, base);
  const body = Buffer.from(cut.text);
  const checksum = sha256(body);
  function verify(record) {
    if (record?.sha256 !== checksum) throw new InvalidRecord("changed_body");
    if (record.toolCallId !== (cut.toolCallId || "") || record.archiveKind !== cut.archiveKind) {
      throw new InvalidRecord("changed_identity");
    }
  }
  try {
    makePrivateDirectory(base);
    const folder = join(base, "v3");
    makePrivateDirectory(folder);
    makePrivateDirectory(dir);
    const ref = { dir, key, version: "v3" };
    const prior = readShadowRecord(ref, sessionId);
    if (prior) {
      verify(prior);
      return { status: "exists", path: prior.path };
    }

    const oldDir = sessionDirectory(base, "v2", sessionKey(sessionId));
    if (oldDir) {
      const old = readShadowRecord({ dir: oldDir, key, version: "v2" }, sessionId, {
        maxBytes: Math.max(RECALL_MAX_BYTES, body.length * 6 + META_MAX_BYTES),
      });
      if (old && old.sha256 !== checksum) throw new InvalidRecord("changed_body");
    }

    if (cut.archiveKind && directoryBytes(dir, directoryInfo(dir), true, Date.now()) + body.length + 2048 > shadowMaxBytes()) {
      return unavailable("full", "archive_limit");
    }
    const metaPath = join(dir, `${key}.meta.json`);
    const meta = {
      targetId,
      ...(cut.archiveKind ? { archiveKind: cut.archiveKind } : {}),
      ...(cut.archiveKind === "fold" ? { transcriptVersion: 2 } : {}),
      toolCallId: cut.toolCallId || "",
      toolName: cut.toolName || "",
      sha256: checksum,
      bytes: body.length,
      lines: cut.text.split("\n").length,
      ts: new Date().toISOString(),
      ...(typeof cut.fullOutputPath === "string" && cut.fullOutputPath.length <= 4096 ? { fullOutputPath: cut.fullOutputPath } : {}),
    };
    const metadata = JSON.stringify(meta);
    if (Buffer.byteLength(metadata) > META_MAX_BYTES) return unavailable("full", "archive_limit");
    if (!writeNewFile(path, body)) {
      const existing = readRegularFile(path, body.length);
      if (!existing || sha256(existing) !== checksum) throw new InvalidRecord("changed_body");
    }
    const stored = writeNewFile(metaPath, metadata);
    if (!stored || !cut.archiveKind) verify(readShadowRecord(ref, sessionId));
    if (!deferPrune) pruneShadow(base, sessionId, turnIndex);
    return { status: stored ? "stored" : "exists", path };
  } catch (error) {
    if (error instanceof InvalidRecord) return unavailable("mismatch", error.message);
    return unavailable("unavailable", error.code || "storage_error");
  }
}

// Preferences are private per-session metadata. Keep them out of the projection,
// archive index and eviction pool. Reading defaults never creates storage.
export function loadPreferences(id, root) {
  if (!id) return;
  try {
    const dir = join(root, ".settings");
    if (!directoryInfo(root) || !directoryInfo(dir)) return;
    makePrivateDirectory(root);
    makePrivateDirectory(dir);
    const bytes = readRegularFile(join(dir, sessionKey(id) + ".json"), 1024);
    if (!bytes) return;
    const { preset, frozen, enabled, panel, statusbar } = JSON.parse(bytes.toString("utf8"));
    if (!["latest", "experimental", "paper-v1"].includes(preset) || typeof frozen !== "boolean") return;
    const preferences = { preset, frozen };
    if (typeof enabled === "boolean") preferences.enabled = enabled;
    if (typeof panel === "boolean") preferences.panel = panel;
    if (typeof statusbar === "boolean") preferences.statusbar = statusbar;
    return preferences;
  } catch { /* Untrusted or incomplete metadata cannot set options. */ }
}

export function savePreferences(id, root, { preset, frozen, enabled, panel, statusbar }) {
  if (!id) return false;
  const dir = join(root, ".settings");
  const target = join(dir, sessionKey(id) + ".json");
  const staging = target + "." + randomUUID();
  try {
    makePrivateDirectory(root);
    makePrivateDirectory(dir);
    writeFileSync(staging, JSON.stringify({ preset, frozen, enabled, panel, statusbar }), { mode: 0o600, flag: "wx" });
    try { renameSync(staging, target); }
    finally { rmSync(staging, { force: true }); }
    return true;
  } catch { return false; }
}

export function vaultDirectory(id, root = shadowRoot()) {
  return join(resolve(root), "v3", sessionKey(id));
}

// Adapted from Penro Loop v1.2.1 integrations/pi-cache.ts. Counters are
// auxiliary. A failed write must never change the outcome of a projected edit.
const counterFields = ["saved", "cuts", "folds", "foldCalls", "native", "offloads"];

function countersOf(value) {
  if (!counterFields.every(k => Number.isSafeInteger(value?.[k]) && value[k] >= 0) ||
      value.foldCalls > value.folds || (value.foldCalls === 0 && value.folds !== 0)) return;
  return Object.fromEntries(counterFields.map(k => [k, value[k]]));
}

export function loadCounters(id, root = shadowRoot()) {
  if (!id) return;
  try {
    const dir = sessionDirectory(root, "v3", sessionKey(id));
    if (!dir) return;
    const bytes = readRegularFile(join(dir, "counters.json"), META_MAX_BYTES);
    if (!bytes) return;
    const data = JSON.parse(bytes.toString("utf8"));
    if (data?.version === 1 && data.session === id) return countersOf(data.value);
  } catch { /* Invalid counters never block a session. */ }
}

export function saveCounters(id, root, stats) {
  if (!id || !root) return false;
  const value = countersOf(stats);
  if (!value) return false;
  const dir = vaultDirectory(id, root);
  const target = join(dir, "counters.json");
  const staging = target + "." + randomUUID();
  try {
    const bytes = JSON.stringify({ version: 1, session: id, value });
    if (Buffer.byteLength(bytes) > META_MAX_BYTES) return false;
    makePrivateDirectory(root);
    makePrivateDirectory(join(root, "v3"));
    makePrivateDirectory(dir);
    writeFileSync(staging, bytes, { mode: 0o600, flag: "wx" });
    try { renameSync(staging, target); }
    finally { rmSync(staging, { force: true }); }
    return true;
  } catch { return false; }
}
