import "./isolate-env.mjs";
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
  const rxRes = recallShadow({ pattern: "/needle \\d+/i" }, "two", dir);
  assert.equal(rxRes.error, undefined);
  assert.deepEqual(rxRes.hits.map((hit) => hit.toolCallId), ["c"]);
  assert.match(recallShadow({ toolCallId: "c" }, "one", dir).error, /没有/);
  assert.match(recallShadow({ toolCallId: "a" }, "two", dir).error, /没有/);
  assert.match(recallShadow({ toolCallId: "a" }, undefined, dir).error, /无可召回/);
  assert.match(recallShadow({ pattern: "/[/" }, "two", dir).error, /无效/);
});

test("pattern search times out on catastrophic regex backtracking", () => {
  const dir = root();
  save(dir, "one", "slow", "a".repeat(40) + "!");
  const result = recallShadow({ pattern: "/(a+)+$/" }, "one", dir);
  assert.equal(result.error, "正则匹配超时。");
  assert.deepEqual(result.hits, []);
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
  const oversized = "x".repeat(8 * 1024 * 1024 + 1);
  assert.equal(save(dir, "one", "big", oversized).status, "full");
  // Recreate an oversized v3 record left by an older writer.
  const prior = save(dir, "one", "big", "short");
  writeFileSync(prior.path, oversized);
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

test("pattern search returns bounded 1-based matchLines, surrogate-safe previews, multiline regex hits, and enforces scan budget", () => {
  const dir = root();
  const many = Array.from({ length: 8 }, (_, i) => `row ${i + 1}: needle ${i === 0 ? "x".repeat(144) + "😀tail" : ""}`).join("\n");
  save(dir, "one", "many", many);
  const plain = recallShadow({ pattern: "needle" }, "one", dir);
  assert.equal(plain.hits.length, 1);
  assert.equal(plain.hits[0].matchLines.length, 5);
  assert.equal(plain.hits[0].moreMatches, true);
  assert.deepEqual(plain.hits[0].matchLines.map((m) => m.line), [1, 2, 3, 4, 5]);
  assert.equal(plain.hits[0].matchLines[0].preview.isWellFormed(), true);
  assert.ok(plain.hits[0].matchLines[0].preview.length <= 160);

  const rx = recallShadow({ pattern: "/needle/" }, "one", dir);
  assert.equal(rx.hits[0].matchLines.length, 5);
  assert.equal(rx.hits[0].moreMatches, true);

  save(dir, "two", "multi", "alpha\nbeta");
  const multi = recallShadow({ pattern: "/alpha\\nbeta/s" }, "two", dir);
  assert.deepEqual(multi.hits.map((h) => h.toolCallId), ["multi"]);
  assert.deepEqual(multi.hits[0].matchLines, []);

  for (let i = 0; i < 4; i++) save(dir, "budget", `b${i}`, `item-${i}-` + "y".repeat(2048));
  const truncated = recallShadow({ pattern: "absent" }, "budget", dir, { maxScanBytes: 3000 });
  assert.equal(truncated.scanTruncated, true);
  assert.ok(truncated.scannedBytes >= 3000 && truncated.scannedBytes < 8192);
});

test("later folded fragments retain logical columns and line-limited previews", () => {
  const dir = root();
  const key = "fold:abc";
  const prefix = "😀".repeat(250) + "z".repeat(999);
  const body = prefix + "needle" + "b".repeat(1600);
  const text = JSON.stringify([{ role: "assistant", content: [{ type: "text", text: body }] }]);
  assert.equal(rememberOriginal({ targetId: key, toolCallId: key, archiveKind: "fold", text }, "s", dir).status, "stored");
  const found = recallShadow({ toolCallId: key, query: "needle" }, "s", dir).hits[0];
  assert.deepEqual([found.line, found.endLine, found.matchColumn], [4, 5, prefix.length]);
  const limited = recallShadow({ toolCallId: key + "#L5", query: "eedle" }, "s", dir).hits[0];
  assert.equal(limited.matchColumn, prefix.length + 1);
  assert.ok(limited.text.startsWith("eedle"));
  assert.deepEqual(recallShadow({ toolCallId: key + "#L4", query: "needle" }, "s", dir).hits, []);
});

test("a Unicode regex reports further matches after a surrogate pair", () => {
  const dir = root();
  save(dir, "s", "call", "abc😀😀");
  const hit = recallShadow({ pattern: "/😀/u" }, "s", dir).hits[0].matchLines[0];
  assert.equal(hit.more, true);
  assert.equal(hit.matchColumn, 3);
  assert.ok(hit.preview.isWellFormed());
});
