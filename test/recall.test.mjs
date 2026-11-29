import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { recallShadow } from "../src/recall.mjs";
import { rememberOriginal, sha256 } from "../src/shadow.mjs";
import { logEvent } from "../src/telemetry.mjs";

const root = () => mkdtempSync(join(tmpdir(), "pi-lc-recall-"));
function save(dir, session, toolCallId, text, fullOutputPath) {
  return rememberOriginal({ targetId: `target-${toolCallId}`, toolCallId, toolName: "bash", text, fullOutputPath }, session, dir);
}

test("recall slices 1-based line ranges and limits original text to 20000 characters", () => {
  const dir = root();
  save(dir, "one", "call", "a\nb\n" + "x".repeat(21000), join(tmpdir(), "unused-path"));
  assert.equal(recallShadow({ toolCallId: "call", offset: 2, limit: 1 }, "one", dir).text, "b");
  const result = recallShadow({ toolCallId: "call", offset: 3 }, "one", dir);
  assert.equal(result.text.length, 20000);
  assert.equal(result.truncated, true);
  assert.equal(result.fullOutputPath, join(tmpdir(), "unused-path"));
  save(dir, "one", "outside", "other", "/etc/hosts");
  assert.equal(recallShadow({ toolCallId: "outside" }, "one", dir).fullOutputPath, undefined);
});

test("pattern search and exact recall cannot cross sessions", () => {
  const dir = root();
  save(dir, "one", "a", "needle 17");
  save(dir, "one", "b", "needle 23");
  save(dir, "two", "c", "needle 42");
  assert.deepEqual(recallShadow({ pattern: "needle", limit: 1 }, "one", dir).hits.length, 1);
  assert.deepEqual(recallShadow({ pattern: "/needle \\d+/i" }, "two", dir).hits.map((hit) => hit.toolCallId), ["c"]);
  assert.match(recallShadow({ toolCallId: "c" }, "one", dir).error, /没有/);
  assert.match(recallShadow({ toolCallId: "a" }, "two", dir).error, /没有/);
  assert.match(recallShadow({ toolCallId: "a" }, undefined, dir).error, /无可召回/);
  assert.match(recallShadow({ pattern: "/[/" }, "two", dir).error, /无效/);
});

test("recall validates content and skips corrupt records, symlinks and absent directories", () => {
  const dir = root();
  const corrupted = save(dir, "one", "hash", "original");
  writeFileSync(corrupted.path, "bad-body");
  assert.match(recallShadow({ toolCallId: "hash" }, "one", dir).error, /sha256_mismatch/);
  const folder = join(dir, "v3", sha256("one").slice(0, 32));
  writeFileSync(join(folder, `${"0".repeat(32)}.meta.json`), "bad JSON");
  if (process.platform !== "win32") symlinkSync(corrupted.path, join(folder, `${"1".repeat(32)}.meta.json`));
  const result = recallShadow({ pattern: "original" }, "one", dir);
  assert.deepEqual(result.hits, []);
  assert.equal(result.skipped, process.platform === "win32" ? 2 : 3);
  assert.deepEqual(recallShadow({ pattern: "original" }, "missing", dir), { hits: [], skipped: 0 });
});

test("recall reads v2 and skips a raw output larger than 8 MiB", () => {
  const dir = root();
  const name = "legacy";
  const base = join(dir, "v2", sha256("one").slice(0, 32));
  mkdirSync(base, { recursive: true });
  const key = sha256("one\0" + name).slice(0, 32);
  writeFileSync(join(base, `${key}.json`), JSON.stringify({ targetId: name, toolCallId: name, text: "older content", sha256: sha256("older content") }));
  assert.equal(recallShadow({ toolCallId: name }, "one", dir).text, "older content");
  save(dir, "one", "big", "x".repeat(8 * 1024 * 1024 + 1));
  const result = recallShadow({ pattern: "older" }, "one", dir);
  assert.deepEqual(result.hits.map((hit) => hit.toolCallId), [name]);
  assert.equal(result.skipped, 1);
});

test("the active and rotated logs remain bounded and private", () => {
  const file = join(root(), "events.jsonl");
  const env = { PI_LIVE_COMPACT_LOG: file, PI_LIVE_COMPACT_LOG_MAX_KB: "0.5" };
  writeFileSync(file, "x".repeat(450), { mode: 0o644 });
  logEvent({ event: "test" }, env);
  if (process.platform !== "win32") assert.equal(statSync(file + ".1").mode & 0o777, 0o600);
  for (let turnIndex = 0; turnIndex < 12; turnIndex++) logEvent({ event: "test", turnIndex }, env);
  for (const path of [file, file + ".1"]) {
    assert.ok(existsSync(path));
    const info = statSync(path);
    assert.ok(info.size <= 512);
    if (process.platform !== "win32") assert.equal(info.mode & 0o777, 0o600);
  }
});

test("a long JSON line pages losslessly, including a split surrogate pair", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-recall-cursor-"));
  const line = "a".repeat(19999) + "😀" + "b".repeat(23201);
  const text = "head\n" + line + "\ntail";
  rememberOriginal({ targetId: "id", toolCallId: "call", text }, "s", root);
  const args = { toolCallId: "call", offset: 2, limit: 1 };
  let page = recallShadow(args, "s", root);
  let output = page.text;
  assert.equal(page.nextCharOffset, 20000);
  assert.ok(recallShadow({ ...args, charOffset: 20001 }, "s", root).error);
  while (page.nextCharOffset) {
    page = recallShadow({ ...args, charOffset: page.nextCharOffset }, "s", root);
    output += page.text;
  }
  assert.equal(output, line);
});
