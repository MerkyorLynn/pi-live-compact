import "./isolate-env.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pinShadowSession, readShadowRecord, rememberOriginal, sha256, shadowRecords } from "../src/shadow.mjs";

function cut(targetId, text = "body") {
  return { targetId, toolCallId: targetId, toolName: "bash", text };
}

function legacyRecord(root, session, value) {
  const dir = join(root, "v2", sha256(session).slice(0, 32));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = sha256(`${session}\0${value.targetId}`).slice(0, 32);
  writeFileSync(join(dir, `${key}.json`), JSON.stringify({ ...value, sha256: sha256(value.text) }), { mode: 0o600 });
  return dir;
}

test("uses collision-safe target keys and preserves changed-body protection", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-lc-shadow-"));
  assert.equal(rememberOriginal(cut("a/b"), "session", root).status, "stored");
  assert.equal(rememberOriginal(cut("a_b"), "session", root).status, "stored");
  assert.equal(rememberOriginal(cut("a/b"), "session", root).status, "exists");
  assert.equal(rememberOriginal(cut("a/b", "changed"), "session", root).status, "mismatch");
  const dir = join(root, "v3", "sha-missing");
  const sessionDir = readdirSync(join(root, "v3"));
  assert.equal(sessionDir.length, 1);
  const files = readdirSync(join(root, "v3", sessionDir[0]));
  assert.equal(files.length, 4);
  const records = [...shadowRecords("session", root)].map((ref) => readShadowRecord(ref, "session"));
  assert.deepEqual(records.map(({ targetId }) => targetId).sort(), ["a/b", "a_b"]);
  assert.equal(existsSync(dir), false);
});

test("shadow write failures do not block a cut", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-lc-shadow-fail-"));
  const blocked = join(root, "blocked");
  writeFileSync(blocked, "file");
  assert.equal(rememberOriginal(cut("target"), "session", blocked).status, "unavailable");
});

test("a corrupt existing record keeps same-target protection fail-closed", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-lc-shadow-corrupt-"));
  const saved = rememberOriginal(cut("target"), "session", root);
  assert.equal(saved.status, "stored");
  writeFileSync(saved.path.replace(/\.txt$/, ".meta.json"), "not-json");
  assert.equal(rememberOriginal(cut("target", "changed"), "session", root).status, "mismatch");
});

test("stores original bytes and metadata privately and reads legacy records", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-lc-shadow-bytes-"));
  const value = cut("target", "原文\r\nabc\n");
  legacyRecord(root, "session", value);
  const [legacy] = [...shadowRecords("session", root)];
  assert.equal(readShadowRecord(legacy, "session").text, value.text);
  assert.equal(rememberOriginal({ ...value, text: "changed" }, "session", root).status, "mismatch");
  const saved = rememberOriginal(value, "session", root);
  assert.equal(saved.status, "stored");
  assert.equal(readFileSync(saved.path, "utf8"), value.text);
  const [modern] = [...shadowRecords("session", root)];
  const meta = readShadowRecord(modern, "session");
  assert.equal(meta.bytes, Buffer.byteLength(value.text));
  assert.equal(meta.sha256, sha256(value.text));
  assert.equal(meta.lines, 3);
  if (process.platform !== "win32") {
    assert.equal(statSync(dirname(saved.path)).mode & 0o777, 0o700);
    assert.equal(statSync(saved.path).mode & 0o777, 0o600);
    assert.equal(statSync(saved.path.replace(/\.txt$/, ".meta.json")).mode & 0o777, 0o600);
  }
});

test("evicts the oldest other session across both versions and keeps both current directories", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-lc-shadow-quota-"));
  const oldest = legacyRecord(root, "oldest", cut("old", "a".repeat(10240)));
  const currentV2 = legacyRecord(root, "current", cut("old-current"));
  const other = rememberOriginal(cut("other", "b".repeat(10240)), "other", root);
  utimesSync(oldest, new Date(1), new Date(1));
  utimesSync(currentV2, new Date(1), new Date(1));
  const previous = process.env.PI_LIVE_COMPACT_SHADOW_MAX_MB;
  process.env.PI_LIVE_COMPACT_SHADOW_MAX_MB = "0.024";
  try {
    const current = rememberOriginal(cut("now", "c".repeat(10240)), "current", root);
    assert.equal(current.status, "stored");
    assert.ok(existsSync(current.path));
    assert.ok(existsSync(currentV2));
    assert.ok(existsSync(other.path));
    assert.equal(existsSync(oldest), false);
  } finally {
    if (previous === undefined) delete process.env.PI_LIVE_COMPACT_SHADOW_MAX_MB;
    else process.env.PI_LIVE_COMPACT_SHADOW_MAX_MB = previous;
  }
});

test("a writer killed after fsync and before rename publishes no partial body and can retry", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-lc-shadow-interrupted-"));
  const source = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    fs.renameSync = () => process.kill(process.pid, "SIGKILL");
    syncBuiltinESMExports();
    const { rememberOriginal } = await import(${JSON.stringify(new URL("../src/shadow.mjs", import.meta.url).href)});
    rememberOriginal({ targetId: "same", toolCallId: "same", toolName: "bash", text: "complete body" }, "session", process.argv[1]);
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", source, root], { timeout: 5000 });
  if (process.platform === "win32") assert.notEqual(child.status, 0);
  else assert.equal(child.signal, "SIGKILL");
  const dir = join(root, "v3", sha256("session").slice(0, 32));
  assert.ok(readdirSync(dir).some((name) => name.endsWith(".tmp")));
  assert.ok(readdirSync(dir).every((name) => !name.endsWith(".txt") && !name.endsWith(".meta.json")));
  const saved = rememberOriginal(cut("same", "complete body"), "session", root);
  assert.equal(saved.status, "stored");
  assert.equal(readFileSync(saved.path, "utf8"), "complete body");
});

test("a writer in another process cannot evict an active session", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-lc-shadow-active-"));
  const release = pinShadowSession("active", root);
  assert.equal(typeof release, "function");
  const first = rememberOriginal(cut("first", "a".repeat(1024)), "active", root);
  try {
    const source = `
      import { rememberOriginal } from ${JSON.stringify(new URL("../src/shadow.mjs", import.meta.url).href)};
      const result = rememberOriginal({ targetId: "second", text: "b".repeat(1024) }, "other-process", process.argv[1]);
      console.log(result.status);
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", source, root], {
      encoding: "utf8", timeout: 5000, env: { ...process.env, PI_LIVE_COMPACT_SHADOW_MAX_MB: "0.0015" },
    });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout.trim(), "stored");
    assert.equal(readFileSync(first.path, "utf8"), "a".repeat(1024));
  } finally {
    release();
  }
  const previous = process.env.PI_LIVE_COMPACT_SHADOW_MAX_MB;
  process.env.PI_LIVE_COMPACT_SHADOW_MAX_MB = "0.0015";
  try {
    assert.equal(rememberOriginal(cut("third", "c".repeat(1024)), "later", root).status, "stored");
    assert.equal(existsSync(first.path), false);
  } finally {
    if (previous === undefined) delete process.env.PI_LIVE_COMPACT_SHADOW_MAX_MB;
    else process.env.PI_LIVE_COMPACT_SHADOW_MAX_MB = previous;
  }
});

test("a failed rename cleans temporary artifacts", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-lc-shadow-failed-rename-"));
  const source = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    fs.renameSync = () => { throw Object.assign(new Error("fixture failure"), { code: "EIO" }); };
    syncBuiltinESMExports();
    const { rememberOriginal } = await import(${JSON.stringify(new URL("../src/shadow.mjs", import.meta.url).href)});
    const result = rememberOriginal({ targetId: "same", text: "body" }, "session", process.argv[1]);
    console.log(result.status);
  `;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", source, root], { encoding: "utf8", timeout: 5000 });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), "unavailable");
  assert.deepEqual(readdirSync(join(root, "v3", sha256("session").slice(0, 32))), []);
});

test("falls back to exclusive direct write when linkSync reports a linkless filesystem", () => {
  for (const code of ["ENOTSUP", "EPERM"]) {
    const root = mkdtempSync(join(tmpdir(), `pi-lc-shadow-linkless-${code}-`));
    const source = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      fs.linkSync = () => { throw Object.assign(new Error("no hard links"), { code: ${JSON.stringify(code)} }); };
      syncBuiltinESMExports();
      const { rememberOriginal } = await import(${JSON.stringify(new URL("../src/shadow.mjs", import.meta.url).href)});
      const a = rememberOriginal({ targetId: "same", toolCallId: "same", toolName: "bash", text: "linkless body" }, "session", process.argv[1]);
      const b = rememberOriginal({ targetId: "same", toolCallId: "same", toolName: "bash", text: "linkless body" }, "session", process.argv[1]);
      const c = rememberOriginal({ targetId: "same", toolCallId: "same", toolName: "bash", text: "mutated body" }, "session", process.argv[1]);
      console.log(JSON.stringify([a.status, b.status, c.status, a.path]));
    `;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", source, root], { encoding: "utf8", timeout: 5000 });
    assert.equal(child.status, 0, child.stderr);
    const [first, second, third, savedPath] = JSON.parse(child.stdout.trim());
    assert.deepEqual([first, second, third], ["stored", "exists", "mismatch"]);
    assert.equal(readFileSync(savedPath, "utf8"), "linkless body");
    if (process.platform !== "win32") assert.equal(statSync(savedPath).mode & 0o777, 0o600);
    const files = readdirSync(dirname(savedPath));
    assert.equal(files.length, 2);
  }
});

test("pruneShadow caches unchanged sibling sessions and still evicts when growth crosses limit", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-lc-shadow-cache-"));
  const oldA = rememberOriginal(cut("a", "a".repeat(8192)), "old-a", root);
  utimesSync(dirname(oldA.path), new Date(1000), new Date(1000));
  const previous = process.env.PI_LIVE_COMPACT_SHADOW_MAX_MB;
  process.env.PI_LIVE_COMPACT_SHADOW_MAX_MB = "0.020";
  try {
    assert.equal(rememberOriginal(cut("c1", "c".repeat(4096)), "current", root).status, "stored");
    assert.equal(existsSync(oldA.path), true);
    assert.equal(rememberOriginal(cut("c2", "c".repeat(12288)), "current", root).status, "stored");
    assert.equal(existsSync(oldA.path), false);
  } finally {
    if (previous === undefined) delete process.env.PI_LIVE_COMPACT_SHADOW_MAX_MB;
    else process.env.PI_LIVE_COMPACT_SHADOW_MAX_MB = previous;
  }
});
