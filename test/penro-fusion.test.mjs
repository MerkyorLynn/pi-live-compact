import "./isolate-env.mjs";
import assert from "node:assert/strict";
import { readdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import piLiveCompact from "../src/extension.js";
import { CARD_HEADER, estimateTokens, resolveMaxRewriteRatio, textOf, tokenQuarters } from "../src/plan.mjs";
import { appendOnlyReason, settings } from "../src/penro-route.js";
import { checkpointMinima, checkpointMinimum, directory, directoryText } from "../src/penro-directory.js";
import { foldDrafts, groupsOf, makeGrant, planFold, planUrgentWork, soloCall } from "../src/penro-fold.js";
import { deletionBoundaryError, inventoryContext, PolicyController } from "../src/penro-policy.js";
import { PAUSED, PenroSessionController } from "../src/penro-session.js";
import { jsonArraySamples, jsonPreview } from "../src/penro-structure-view.js";
import { hasRoom } from "../src/pi-compaction.js";
import { loadPreferences, readShadowRecord, rememberOriginal, shadowRecords } from "../src/shadow.mjs";

const text = value => [{ type: "text", text: value }];
const call = (id, name = "bash") => ({ type: "toolCall", id, name, arguments: {} });
const toolName = "live_compact_context";
const raw = "numbered line\n".repeat(6000);
const event = (id, value = raw, extra = {}) => ({
  type: "tool_result", toolCallId: id, toolName: "bash", input: {}, content: text(value), details: { ok: true }, isError: false, ...extra,
});

function setup(t, env = {}) {
  const root = mkdtempSync(join(tmpdir(), "penro-test-"));
  const shadow = join(root, "vault");
  const log = join(root, "events");
  const overrides = { SHADOW: shadow, LOG: log, ...env };
  const initial = { ...process.env };
  for (const k of Object.keys(initial)) if (k.startsWith("PI_LIVE_COMPACT_")) delete process.env[k];
  for (const [k, v] of Object.entries(overrides)) process.env["PI_LIVE_COMPACT_" + k] = v;
  const hooks = {}, tools = {}, entries = [];
  const commands = {}, peers = { tools: [], commands: [] };
  piLiveCompact({
    on(name, fn) { hooks[name] = fn; },
    registerTool(tool) { tools[tool.name] = tool; },
    registerCommand(name, command) { commands[name] = command; },
    getAllTools: () => peers.tools, getCommands: () => peers.commands,
  });
  t.after(() => {
    hooks.session_shutdown();
    for (const k of Object.keys(process.env)) if (k.startsWith("PI_LIVE_COMPACT_")) delete process.env[k];
    for (const [k, v] of Object.entries(initial)) if (k.startsWith("PI_LIVE_COMPACT_")) process.env[k] = v;
    rmSync(root, { recursive: true, force: true });
  });
  const ctx = {
    model: { id: "glm-5.3-flash", api: "openai-completions" },
    getContextUsage: () => ({ tokens: 182000, contextWindow: 200000 }),
    sessionManager: { getSessionId: () => "test", buildSessionProjection: () => ({ entries }) },
  };
  const add = (id, message) => entries.push({ sourceEntry: { id }, messages: [message] });
  const user = id => add(id, { role: "user", content: id });
  const assistant = (id, content, extra = {}) => add(id, { role: "assistant", content, ...extra });
  const result = (id, content, name = "bash", toolCallId = id) => add("res" + id, { role: "toolResult", toolCallId, toolName: name, content });
  const round = (id, content = text(raw)) => { assistant(id, [call(id)]); result(id, content); };
  const boundary = (id, args = {}) => hooks.turn_end({
    messageEntryId: id, message: entries.find(e => e.sourceEntry.id === id)?.messages[0],
    toolResultEntryIds: ["res" + id], outcome: "completed", context: { contextEntries: entries }, entries: [], ...args,
  }, ctx);
  const notice = () => hooks.context({ messages: entries.flatMap(e => e.messages) }, ctx)?.messages.at(-1).content;
  const execute = (args, id = "action", name = toolName) => tools[name].execute(id, args, undefined, undefined, ctx);
  const apply = drafts => {
    for (const edit of drafts) {
      const entry = entries.find(e => e.sourceEntry.id === edit.targetId);
      entry.messages = edit.replacement ? [{ ...entry.messages[0], content: edit.replacement.content }] : [];
    }
  };
  const command = args => commands["live-compact"].handler(args, ctx);
  return { command, peers, root, hooks, tools, entries, user, assistant, result, round, boundary, notice, execute, apply, shadow, ctx, log };
}

test("Classic registers only original hooks and preserves the adaptive task boundary", t => {
  const f = setup(t, { INGRESS_OFFLOAD: "0", STAGE_FOLD: "false", KEEP_ROUNDS: "0", GUARD_USER_SPANS: "1" });
  assert.equal(f.hooks.tool_result, undefined);
  assert.equal(f.hooks.context, undefined);
  assert.deepEqual(f.tools, {});
  f.ctx.getContextUsage = () => ({ tokens: 80000, contextWindow: 200000 });
  f.user("old");
  f.round("one");
  assert.equal(f.boundary("one"), undefined);
  f.user("new");
  f.round("two");
  assert.deepEqual(f.boundary("two").entries.map(e => e.targetId), ["resone"]);
});

test("Pure Penro disables local edits including settle but keeps both dynamic layers", t => {
  const f = setup(t, { LOCAL_CUT: "0", SETTLE_SWEEP: "1" });
  f.user("old");
  f.round("one");
  f.user("new");
  f.round("two");
  assert.equal(f.boundary("two"), undefined);
  assert.equal(f.hooks.agent_before_settle({ entries: [], context: { contextEntries: f.entries } }, f.ctx), undefined);
  assert.match(f.notice(), /rone/);
  assert.ok(f.hooks.tool_result(event("three"), f.ctx));
});

test("L1 preserves error, details, diagnostic, protected vault and exact line/query recall", async t => {
  const f = setup(t, { RECALL: "1" });
  const input = event("call|item", raw + "fatal error here\n" + raw + "tail", { isError: true });
  const output = f.hooks.tool_result(input, f.ctx);
  assert.equal(output.details, input.details);
  assert.equal(output.isError, true);
  assert.match(textOf(output.content), /fatal error here[\s\S]*tail[\s\S]*\[shadow:ingress:call\|item\]/);
  const [ref] = [...shadowRecords("test", f.shadow)];
  const record = readShadowRecord(ref, "test");
  assert.equal(record.text, textOf(input.content));
  if (process.platform !== "win32") {
    assert.equal(statSync(ref.dir).mode & 0o777, 0o700);
    assert.equal(statSync(record.path).mode & 0o777, 0o600);
  }
  const target = "ingress:call|item";
  assert.equal((await f.execute({ action: "find", target, query: "fatal" })).details.hits[0].line, 6001);
  assert.match(textOf((await f.execute({ action: "read", target: target + "#L6001-L6001" })).content), /fatal error here$/);
  assert.match(textOf((await f.execute({ toolCallId: target, offset: 6001, limit: 1 }, "id", "live_compact_recall")).content), /fatal error here$/);
  assert.equal(f.hooks.tool_result(input, f.ctx), undefined);
  writeFileSync(record.path, "changed");
  assert.ok((await f.execute({ action: "read", target })).details.error);
});

test("L1 excludes mutations, nested results, images, structured results, vault reads and peer ownership", t => {
  const f = setup(t);
  for (const name of ["write", "edit", "todo_write", toolName, "live_compact_recall", "subagent_run"]) {
    assert.equal(f.hooks.tool_result(event(name, raw, { toolName: name }), f.ctx), undefined);
  }
  for (const extra of [{ parentToolCallId: "outer" }, { structuredContent: {} }, { content: [...text(raw), { type: "image" }] },
    { input: { path: join(f.shadow, "file") } }, { input: { command: "cat " + f.shadow + "/file" } }]) {
    assert.equal(f.hooks.tool_result(event("call", raw, extra), f.ctx), undefined);
  }
  process.env.PI_LIVE_COMPACT_OWNER = "billion";
  assert.equal(f.hooks.tool_result(event("peer"), f.ctx), undefined);
  assert.equal(f.notice(), undefined);
  assert.deepEqual([...shadowRecords("test", f.shadow)], []);
});

test("L1 handles Pi 1.11 builtin bash/read/powershell text structuredContent while skipping others", t => {
  const f = setup(t);
  const longRead = "z".repeat(48004);
  for (const [id, tool, body, structuredContent] of [
    ["pi111-bash", "bash", raw, { output: raw, truncated: false, exit_code: 0, wall_time_seconds: 0.1 }],
    ["pi111-ps", "powershell", raw, { output: raw, truncated: false, exit_code: 0 }],
    ["pi111-read", "read", longRead, longRead],
  ]) {
    const input = event(id, body, { toolName: tool, structuredContent });
    const output = f.hooks.tool_result(input, f.ctx);
    assert.ok(output?.content[0].text.includes(`[shadow:ingress:${id}]`), `${tool} should offload`);
    assert.equal(output.structuredContent, structuredContent, `${tool} should preserve structuredContent`);
  }
  // Non-text or non-builtin structuredContent must stay skipped.
  assert.equal(f.hooks.tool_result(event("skip-custom", raw, { toolName: "custom_mcp", structuredContent: { output: raw } }), f.ctx), undefined);
  assert.equal(f.hooks.tool_result(event("skip-read-obj", longRead, { toolName: "read", structuredContent: { lines: [] } }), f.ctx), undefined);
  assert.equal(f.hooks.tool_result(event("skip-bash-num", raw, { toolName: "bash", structuredContent: { output: 123 } }), f.ctx), undefined);
});

test("L1 read and error floors, structured preview, overrides and long fast path", t => {
  const f = setup(t);
  const send = (id, chars, extra) => f.hooks.tool_result(event(id, "z".repeat(chars), extra), f.ctx);
  assert.equal(send("read", 48000, { toolName: "read" }), undefined);
  assert.ok(send("read", 48004, { toolName: "read" }));
  assert.equal(send("error", 32000, { isError: true }), undefined);
  const json = f.hooks.tool_result(event("json", JSON.stringify({ evidence: raw })), f.ctx);
  assert.match(textOf(json.content), /JSON object keys: evidence/);
  assert.equal(settings({ PI_LIVE_COMPACT_INGRESS_MIN_TOKENS: "13500" }).ingressMinTokens, 13500);
  assert.equal(settings({ PI_LIVE_COMPACT_INGRESS_MIN_TOKENS: "-3" }).ingressMinTokens, 0);
  assert.equal(settings({ PI_LIVE_COMPACT_FOLD_CONSERVATISM: "1.65" }).foldConservatism, 1.65);
});

test("L1 clips only between complete JSON tokens, even at a valid numeric prefix", () => {
  const suffix = " [partial]";
  for (const token of ["9007199254740993", "0.123456789012345678901", "-0", "1e400", "-2.50E-03",
    "true", "false", "null", String.raw`"escaped \" braces ,[] \\ \u0061 🐈"`]) {
    const prefix = '{"x":';
    const source = prefix + token + ',"more":true}';
    for (let i = 0; i < token.length; i++) {
      assert.equal(jsonPreview(source, prefix.length + i + suffix.length), prefix + suffix, token + " @" + i);
    }
    assert.equal(jsonPreview(source, prefix.length + token.length + suffix.length), prefix + token + suffix);
    assert.equal(jsonPreview(source, source.length), source);
    assert.equal(jsonPreview(token, token.length - 1), token.length > 9 ? "[partial]" : "");
  }
  assert.equal(jsonPreview('{"q":"' + "x".repeat(1000000) + '"}', 1000), '{"q": [partial]');
});

test("L1 reserves the partial marker inside every sample budget but preserves exact fits", () => {
  for (const limit of [500, 700, 1000]) {
    const complete = '{"x":"' + "a".repeat(limit - 8) + '"}';
    assert.equal(jsonPreview(complete, limit), complete);
    const overflow = '{"x":"' + "a".repeat(limit - 7) + '"}';
    assert.equal(jsonPreview(overflow, limit), '{"x": [partial]');
    const prefix = '{"x":"' + "a".repeat(limit - 17) + '"';
    const result = jsonPreview(prefix + ',"more":true}', limit);
    assert.equal(result, prefix + " [partial]");
    assert.equal(result.length, limit);
  }
  for (let limit = 0; limit <= 16; limit++) {
    assert.ok(jsonPreview('{"x":"unterminated', limit).length <= limit);
  }
});

test("L1 keeps complete keys and the partial marker within 500 characters", t => {
  const f = setup(t);
  const keys = (id, names) => {
    const source = JSON.stringify(Object.fromEntries(names.map(name => [name, 1]))) + " ".repeat(50000);
    const result = f.hooks.tool_result(event(id, source, { toolName: "read" }), f.ctx);
    return textOf(result.content).split("\n")[0].slice("JSON object keys: ".length);
  };
  const full = "a".repeat(500);
  assert.equal(keys("full", [full]), full);
  const long = "b".repeat(497);
  assert.equal(keys("full-list", [long, "z"]), long + ", z");
  assert.equal(keys("overflow", [full, "next"]), "[partial]");
  assert.equal(keys("rollback", ["a", long, "next"]), "a [partial]");
  const fit = "a".repeat(490);
  assert.equal(keys("fit", [fit, "next", "more"]), fit + " [partial]");
  const names = Array.from({ length: 33 }, (_, i) => "k" + i);
  assert.equal(keys("count", names), names.slice(0, 32).join(", ") + " [partial]");
});

test("L1 samples array edges without interpreting nested separators or escaped quotes", () => {
  const nested = String.raw`{ "a": [1, {"s": "q\",] }\\", "s": "\\\",["}], "a": -0 }`;
  const huge = '"' + "x".repeat(250000) + '"';
  for (const value of [nested, "[" + nested + ", true]", '"a,b"', "1e400", "null", "false"]) {
    const source = " \n[ " + value + ", " + huge + ",\t" + value + " \n] ";
    assert.deepEqual(jsonArraySamples(source, JSON.parse(source).length), [value, value]);
    assert.deepEqual(jsonArraySamples("[" + value + "]", 1), [value, value]);
  }
  assert.deepEqual(jsonArraySamples("[1, [2," + huge + "]]", 2), ["1", "[2, [partial]"]);
  assert.deepEqual(jsonArraySamples("[" + nested + ', "a,b", [1e400,' + huge + "]]", 3),
    [nested, "[1e400, [partial]"]);
  assert.deepEqual(jsonArraySamples("[" + huge + "," + huge + "]", 2), ["[partial]", "[partial]"]);
});

test("L1 bounds whitespace scans at both array edges and after the last comma", () => {
  const gap = " ".repeat(4194304);
  const partial = "[partial]";
  assert.deepEqual(jsonArraySamples(gap + "[1,2]", 2), [partial, "2"]);
  assert.deepEqual(jsonArraySamples("[" + gap + "1,2]", 2), [partial, "2"]);
  assert.deepEqual(jsonArraySamples("[" + gap + "1]", 1), [partial, partial]);
  assert.deepEqual(jsonArraySamples("[1," + gap + "2]", 2), ["1", partial]);
  const long = '"' + "a".repeat(3000) + '"';
  assert.deepEqual(jsonArraySamples("[1," + long + ",2" + gap + "]", 3), ["1", partial]);
  assert.deepEqual(jsonArraySamples("[1," + long + ",2]" + gap, 3), ["1", partial]);
  // A validated count can still establish the last boundary from the front.
  assert.deepEqual(jsonArraySamples("[1, 2" + gap + "]", 2), ["1", "2"]);
});

test("L1 handles huge JSON prefixes without rescanning for the opener", async t => {
  const f = setup(t);
  const gap = " ".repeat(4194304);
  const object = '{"n":-0, "s":"' + "x".repeat(1000) + '"}';
  for (const preset of ["paper-v1", "latest", "experimental"]) {
    await f.command("preset " + preset);
    const paper = preset === "paper-v1";
    const body = (id, json) => {
      const source = gap + json;
      // A full indexOf scan would still produce the correct sample.
      const scan = t.mock.method(String.prototype, "indexOf");
      const result = f.hooks.tool_result(event(preset + id, source, { toolName: "read" }), f.ctx);
      scan.mock.restore();
      assert.ok(!scan.mock.calls.some(call => call.this === source && call.arguments[0] === json[0]));
      return textOf(result.content).split("\n[shadow:")[0];
    };
    assert.equal(body("object", object), "JSON object keys: n, s\nSample: " + (paper ? object.slice(0, 1000) : "[partial]"));
    assert.equal(body("array", "[-0,1e+2]"), paper
      ? "JSON array (2)\nFirst: 0\nLast: 100"
      : "JSON array (2)\nFirst: [partial]\nLast: 1e+2");
  }
});

test("L1 preserves verbatim JSON and NDJSON samples and the complete ingress source", t => {
  const f = setup(t);
  const first = '{"n":9007199254740993, "n":0.123456789012345678901, "a":[-0,1e400]}';
  const last = '{"v": [1e400, -0], "v":9007199254740993}';
  const pad = " ".repeat(50000);
  const middle = '{"data":"' + "x".repeat(50000) + '"}';
  function check(id, source, body) {
    const preview = f.hooks.tool_result(event(id, source, { toolName: "read" }), f.ctx);
    assert.equal(textOf(preview.content).split("\n[shadow:")[0], body);
    const record = [...shadowRecords("test", f.shadow)].map(ref => readShadowRecord(ref, "test"))
      .find(r => r.targetId === "ingress:" + id);
    assert.equal(record.text, source);
  }
  check("array", "[" + [first, middle, last].join(",") + "]", `JSON array (3)\nFirst: ${first}\nLast: ${last}`);
  check("empty", "[" + pad + "]", "JSON array (0)");
  check("one", "[" + pad + first + "]", "JSON array (1)\nFirst: [partial]\nLast: [partial]");
  check("object", first + pad, `JSON object keys: n, a\nSample: ${first}`);
  check("key-clip", '{"a":-0,"' + "b".repeat(50000) + '":1}', 'JSON object keys: a [partial]\nSample: {"a":-0, [partial]');
  check("records", [first, "", middle, last].join("\r\n"),
    `NDJSON (3 records) keys: n, a\nFirst: ${first}\nLast: ${last}`);

  const prefix = limit => '{"x":"' + "a".repeat(limit - 22) + '","n":';
  const clipped = limit => prefix(limit) + "9007199254740993}";
  const sample = limit => prefix(limit) + " [partial]";
  check("array-clip", "[" + [clipped(500), middle, clipped(500)].join(",") + "]",
    `JSON array (3)\nFirst: ${sample(500)}\nLast: ${sample(500)}`);
  check("object-clip", clipped(1000) + pad, `JSON object keys: x, n\nSample: ${sample(1000)}`);
  check("records-clip", [clipped(700), middle, clipped(700)].join("\n"),
    `NDJSON (3 records) keys: x, n\nFirst: ${sample(700)}\nLast: ${sample(700)}`);
});

test("L1 paper-v1 retains the frozen Bash offload decision for 1,250 Chinese characters", async t => {
  const f = setup(t, { PRESET: "paper-v1" });
  f.ctx.getContextUsage = () => ({ tokens: 50000, contextWindow: 200000 });
  const source = JSON.stringify(["中".repeat(1250)]);
  assert.equal(f.hooks.tool_result(event("baseline", source), f.ctx), undefined);
  assert.equal([...shadowRecords("test", f.shadow)].length, 0);
  await f.command("preset latest");
  const preview = f.hooks.tool_result(event("latest", source), f.ctx);
  assert.match(textOf(preview.content), /First: \[partial\]\nLast: \[partial\]/);
});

test("L1 switches between frozen paper-v1 formatting and verbatim JSON and NDJSON", async t => {
  const f = setup(t);
  const first = '{"n":1, "n":-0, "big":9007199254740993}';
  const last = '{"x":"' + "z".repeat(50000) + '"}';
  for (const preset of ["paper-v1", "latest", "experimental"]) {
    await f.command("preset " + preset);
    const frozen = preset === "paper-v1";
    const body = (id, value) => {
      const preview = f.hooks.tool_result(event(preset + id, value, { toolName: "read" }), f.ctx);
      return textOf(preview.content).split("\n[shadow:")[0];
    };
    assert.equal(body("array", "[" + first + "," + last + "]"),
      "JSON array (2)\nFirst: " + (frozen ? '{"n":0,"big":9007199254740992}' : first) +
      "\nLast: " + (frozen ? last.slice(0, 500) : '{"x": [partial]'));
    assert.equal(body("object", "  " + last),
      "JSON object keys: x\nSample: " + (frozen ? last.slice(0, 1000) : '{"x": [partial]'));
    assert.equal(body("records", first + "\n" + last),
      "NDJSON (2 records) keys: n, big\nFirst: " + first +
      "\nLast: " + (frozen ? last.slice(0, 700) : '{"x": [partial]'));
  }
});

test("L1 scalar JSON error previews preserve the whole lexeme or mark it partial", async t => {
  const f = setup(t);
  const big = "900719925474099312345";
  const pad = " ".repeat(50000);
  for (const preset of ["latest", "experimental"]) {
    await f.command("preset " + preset);
    const check = (id, source, expected, isError = true) => {
      const input = event(preset + id, source + pad, { isError, toolName: "read" });
      const result = f.hooks.tool_result(input, f.ctx);
      assert.equal(result.isError, isError);
      const body = textOf(result.content).split("\n[shadow:")[0];
      assert.equal(body, expected);
      assert.ok(body.isWellFormed() && !body.includes("\uFFFD"));
    };
    check("clipped", " ".repeat(1491) + big, "[partial]");
    check("big", big, big);
    check("exponent", "-2.50E-03", "-2.50E-03", false);
    check("long", big.repeat(100), "[partial]");
    check("emoji", JSON.stringify("x".repeat(1498) + "😀 error"), "[partial]");
    for (const [id, token] of [["string", '"😀"'], ["true", "true"], ["false", "false"], ["null", "null"]]) {
      check(id, token, token);
    }
  }
});

test("L1 configured floor and fast path, storage failure leaves original intact", t => {
  const f = setup(t, { INGRESS_MIN_TOKENS: "100000" });
  assert.equal(f.hooks.tool_result(event("small"), f.ctx), undefined);
  assert.ok(f.hooks.tool_result(event("large", "x".repeat(200001)), f.ctx));
  const file = join(f.shadow, "not-a-directory");
  writeFileSync(file, "x");
  process.env.PI_LIVE_COMPACT_SHADOW = file;
  const original = event("unchanged", "x".repeat(210000));
  assert.equal(f.hooks.tool_result(original, f.ctx), undefined);
  assert.equal(original.content[0].text.length, 210000);
});

test("L2 retains ingress pointers and retires only confirmed net reductions before L3", async t => {
  const f = setup(t, { CHUNK_MIN: "200", GUARD_USER_SPANS: "1", KEEP_ROUNDS: "0" });
  f.ctx.getContextUsage = () => ({ tokens: 75000, contextWindow: 200000 });
  f.user("old");
  const preview = f.hooks.tool_result(event("one", "x".repeat(100000)), f.ctx);
  f.round("one", preview.content);
  f.user("new");
  f.round("two");
  // Recutting this small preview would rewrite the entire 21K-token result.
  // Verify deferral first, then exercise the original pointer and rent contract.
  assert.equal(f.boundary("two"), undefined);
  assert.match(readFileSync(f.log, "utf8"), /cache_rewrite/);
  process.env.PI_LIVE_COMPACT_MAX_REWRITE_RATIO = "0";
  const cuts = f.boundary("two").entries;
  assert.equal(cuts.length, 1);
  const card = textOf(cuts[0].replacement.content);
  assert.match(card, /\[shadow:ingress:one\]/);
  const saved = estimateTokens(textOf(preview.content)) - estimateTokens(card);
  assert.ok(saved >= 200);
  assert.doesNotMatch(readFileSync(f.log, "utf8"), /local_prune/);
  f.apply(cuts);
  f.notice();
  const observed = readFileSync(f.log, "utf8").trim().split("\n").map(JSON.parse).find(e => e.event === "local_prune");
  assert.equal(observed.delta, -saved);
  assert.equal(observed.done, saved);
  assert.equal(f.boundary("two"), undefined);
  assert.equal((await f.execute({ action: "read", target: "one" })).details.bytes, 100000);
  assert.equal((await f.execute({ action: "read", target: "cut:resone" })).details.bytes, Buffer.byteLength(textOf(preview.content)));
  assert.equal((await f.execute({ action: "read", target: "cut:one" })).details.bytes, Buffer.byteLength(textOf(preview.content)));
});

test("L2 rewrite ratio accepts zero and positive overrides and defaults to eight", () => {
  assert.equal(resolveMaxRewriteRatio({}), 8);
  for (const value of ["", "  ", "-1", "Infinity", "bad"]) {
    assert.equal(resolveMaxRewriteRatio({ PI_LIVE_COMPACT_MAX_REWRITE_RATIO: value }), 8);
  }
  assert.equal(resolveMaxRewriteRatio({ PI_LIVE_COMPACT_MAX_REWRITE_RATIO: "0" }), 0);
  assert.equal(resolveMaxRewriteRatio({ PI_LIVE_COMPACT_MAX_REWRITE_RATIO: " 2.5 " }), 2.5);
});

function longRewrite(t, count) {
  const f = setup(t, { GUARD_USER_SPANS: "1", STAGE_FOLD: "0", KEEP_ROUNDS: "0" });
  const usage = { tokens: 200000, contextWindow: 1000000 };
  f.ctx.getContextUsage = () => usage;
  f.user("old");
  for (let i = 0; i < count; i++) f.round("item" + i, text("x".repeat(4000)));
  f.user("current");
  f.round("tail", text("x".repeat(138076 * 4)));
  const events = () => readFileSync(f.log, "utf8").trim().split("\n").map(JSON.parse);
  const turn = () => events().findLast(e => e.event === "turn");
  return { ...f, usage, events, turn };
}

test("L2 defers a 21-cut batch with a long suffix, then applies it at the pressure threshold", t => {
  const f = longRewrite(t, 21);
  assert.equal(f.boundary("tail"), undefined);
  const deferred = f.turn();
  assert.equal(deferred.reason, "cache_rewrite");
  assert.equal(deferred.maxRewriteRatio, 8);
  assert.equal(deferred.candidates, 21);
  assert.equal(deferred.accepted, 0);
  assert.ok(deferred.rewriteTokens > 138076);
  assert.ok(deferred.rewriteTokens > 8 * deferred.netSaved);
  assert.ok(!f.events().some(e => ["cut", "local_prune"].includes(e.event)));
  assert.deepEqual([...shadowRecords("test", f.shadow)], []);
  f.usage.tokens = 850000;
  const { entries } = f.boundary("tail");
  assert.equal(entries.length, 21);
  const cuts = f.events().filter(e => e.event === "cut");
  assert.equal(cuts.length, 21);
  assert.equal(deferred.netSaved, cuts.reduce((sum, c) => sum + c.originalTokens - c.cardTokens, 0));
  assert.equal(deferred.rewriteTokens, cuts[0].cardTokens + cuts[0].tailTokens);
  f.apply(entries);
  assert.equal(f.boundary("tail"), undefined);
  assert.equal(f.events().find(e => e.event === "local_prune").delta, -deferred.netSaved);
});

test("L2 counts the post-cut suffix once and admits exactly 8x net savings", t => {
  const f = longRewrite(t, 3);
  assert.equal(f.boundary("tail"), undefined);
  const { netSaved, rewriteTokens } = f.turn();
  const exact = 8 * netSaved - (rewriteTokens - 138076);
  assert.ok(exact > 0);
  const tail = f.entries.at(-1).messages[0];
  tail.content = text("x".repeat((exact + 1) * 4));
  assert.equal(f.boundary("tail"), undefined);
  assert.equal(f.turn().rewriteTokens, 8 * netSaved + 1);
  tail.content = text("x".repeat(exact * 4));
  assert.equal(f.boundary("tail").entries.length, 3);
  assert.equal(f.turn().rewriteTokens, 8 * netSaved);
});

test("L2 reprices the remaining batch when a mismatched archive blocks one planned cut", t => {
  const f = longRewrite(t, 3);
  assert.equal(f.boundary("tail"), undefined);
  const { netSaved, rewriteTokens } = f.turn();
  const exact = 8 * netSaved - (rewriteTokens - 138076);
  f.entries.at(-1).messages[0].content = text("x".repeat(exact * 4));
  // All three cards together would qualify exactly. The last cannot be
  // backed up and must stay at its original size in the suffix estimate.
  const prior = rememberOriginal({ targetId: "resitem2", text: "different body" }, "test", f.shadow);
  assert.equal(prior.status, "stored");
  assert.equal(f.boundary("tail"), undefined);
  assert.equal(f.turn().reason, "cache_rewrite");
  assert.ok(f.turn().rewriteTokens > 8 * netSaved);
  assert.ok(f.turn().netSaved < netSaved);
  assert.ok(f.events().some(e => e.event === "shadow" && e.result === "mismatch"));
});

test("Responses and signed items block edits across model switches but allow L1 and recall", async t => {
  const f = setup(t);
  f.user("old");
  f.round("one");
  f.user("new");
  for (let i = 2; i <= 5; i++) f.round(String(i));
  for (const id of ["openai/gpt-6.2", "gpt-6.10", "gpt-7", "o3-mini", "o4"]) {
    f.ctx.model = { id, api: "openai-responses" };
    assert.equal(f.notice(), undefined);
    assert.equal(f.boundary("5"), undefined);
    await assert.rejects(f.execute({ action: "fold" }), /Append-only/);
  }
  assert.ok(f.hooks.tool_result(event("guarded"), f.ctx));
  assert.ok((await f.execute({ action: "read", target: "ingress:guarded" })).details.bytes);
  f.ctx.model = { id: "gpt-6.1", api: "openai-responses" };
  for (const block of [{ type: "thinking", thinkingSignature: "signed" }, { type: "thinking", signature: "sig" },
    { type: "reasoning", encrypted_content: "cipher" }, { type: "redacted_thinking" }]) {
    f.entries[1].messages[0].content.push(block);
    assert.equal(f.boundary("5"), undefined);
    assert.equal(f.notice(), undefined);
    f.entries[1].messages[0].content.pop();
  }
  assert.ok(f.boundary("5").entries.length);
  assert.equal(appendOnlyReason("auto", { id: "o3", api: "openai-completions" }, []), undefined);
  assert.equal(appendOnlyReason("on", {}, []), "forced");
  assert.equal(appendOnlyReason("off", { id: "o4", api: "openai-responses" }, []), undefined);
});

function history(f, count = 1) {
  f.user("old");
  for (let i = 0; i < count; i++) f.round("item" + i);
  f.user("current");
}
const fold = (id = "ritem0") => ({ action: "fold", changes: [{ start_id: id, text: "Completed prior work." }] });

test("only shown entries are authorized and two rejections silence 40 urgent steps", async t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  // The cap is now eight blocks. Use ten distinct turns so item8 is
  // genuinely outside the grant, not an interior member of one long block.
  for (let i = 0; i < 10; i++) { f.user("task" + i); f.round("item" + i); }
  f.user("current");
  const notice = f.notice();
  assert.ok(estimateTokens(notice) <= 800);
  assert.equal(notice.match(/ritem\d+ \(/g).length, 8);
  assert.doesNotMatch(notice, /ritem8/);
  assert.match(notice, /Keep exact names/);
  for (let i = 0; i < 2; i++) {
    const id = "attempt" + i;
    f.assistant(id, [call(id, toolName)]);
    await assert.rejects(f.execute(fold("ritem8"), id), /Protected|No current/);
    f.result(id, text("rejected"), toolName);
    f.boundary(id);
    if (!i) assert.match(f.notice(), /ritem0/);
  }
  for (let i = 0; i < 40; i++) {
    assert.equal(f.notice(), undefined);
    f.round("more" + i, text("short"));
    f.boundary("more" + i);
  }
  await assert.rejects(f.execute(fold()), { message: PAUSED });
  assert.deepEqual([...shadowRecords("test", f.shadow)], []);
});

test("storage-full pauses immediately, carries cooldown across turns, native compaction resets", async t => {
  const f = setup(t, { LOCAL_CUT: "0", SHADOW_MAX_MB: "1" });
  f.user("old");
  f.round("item0", text("x".repeat(1100000)));
  f.user("current");
  assert.match(f.notice(), /ritem0/);
  f.assistant("tool", [call("tool", toolName)]);
  await assert.rejects(f.execute(fold(), "tool"), /backup is full/);
  await assert.rejects(f.execute(fold(), "tool"), { message: PAUSED });
  f.hooks.before_agent_start({}, f.ctx);
  await assert.rejects(f.execute(fold(), "tool"), { message: PAUSED });
  f.hooks.session_compact({}, f.ctx);
  await assert.rejects(f.execute(fold(), "tool"), /No current/);
});

test("consecutive cross-turn failures have a finite cooldown, reset by success", () => {
  const c = new PenroSessionController(settings(), () => {}).configure({});
  for (let n = 0; n < 3; n++) { c.onUserTurn(); c.reject("bad request"); }
  c.onUserTurn();
  for (let i = 0; i < 16; i++) { assert.ok(c.foldPaused()); c.observe({}); }
  assert.equal(c.foldPaused(), false);
  c.resetRejections();
  assert.equal(c.consecutive, 0);
});

function alwaysEligible() {
  const controller = new PenroSessionController(settings(), () => {}).configure({});
  const items = [
    { sourceId: "old", message: { role: "assistant", content: text("old work".repeat(500)) } },
    { sourceId: "new", message: { role: "user", content: "Continue" } },
  ];
  const decision = { shouldNotify: true, authorizedIds: ["rold"], authorizedWorkIds: ["rold"], authorizedSummaryIds: [] };
  controller.policy.decide = () => ({ ...decision });
  return { controller, items, decision };
}

test("ignored notices skip 8, 16, then 32 steps even if every step qualifies", () => {
  const { controller: c, items, decision } = alwaysEligible();
  const delivered = [];
  for (let step = 0; step < 100; step++) {
    const notice = c.notice(items);
    assert.equal(c.notice(items), notice, "repeated context callbacks are the same request");
    if (notice) delivered.push(step);
    c.observe({ role: "assistant", content: [call("build" + step)] });
    assert.equal(c.grant, undefined);
  }
  assert.deepEqual(delivered, [0, 9, 26, 59, 92]);
  assert.equal(c.ignoreStreak, 5);
  c.onUserTurn();
  assert.equal(c.ignoreStreak, 0);
  assert.ok(c.notice(items));
  c.observe({ role: "assistant", content: text("Continue") });
  assert.equal(c.ignoreStreak, 1);
  c.onNativeCompacted();
  assert.equal(c.ignoreStreak, 0);
  decision.shouldNotify = false;
  assert.equal(c.notice(items), undefined);
  c.observe({ role: "assistant", content: [call("edit")] });
  assert.equal(c.ignoreStreak, 0, "a suppressed notice cannot count as ignored");
  decision.shouldNotify = true;
  assert.ok(c.notice(items));
});

test("sustained urgent pressure leaves four quiet requests after every ignored invitation", t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  history(f);
  const delivered = [];
  for (let step = 0; step < 16; step++) {
    const notice = f.notice();
    if (notice) {
      assert.match(notice, /Low headroom/);
      delivered.push(step);
    }
    f.round("edit" + step, text("ok"));
    f.boundary("edit" + step);
  }
  assert.deepEqual(delivered, [0, 5, 10, 15]);
  assert.doesNotMatch(JSON.stringify(f.entries), /live_compact_notice/);
});

test("a rejected fold gets one scoped follow-up, even under pressure and repeated find", async t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  history(f);
  assert.ok(f.notice());
  f.assistant("bad", [call("bad", toolName)]);
  await assert.rejects(f.execute(fold("runknown"), "bad"), /Unknown start_id/);
  f.result("bad", text("rejected"), toolName);
  f.boundary("bad");
  const retry = f.notice();
  assert.match(retry, /ritem0/);
  assert.doesNotMatch(retry, /Completed ranges: .*rbad/);
  assert.match(retry, /Protected tail: rbad/);
  assert.equal(f.notice(), retry);
  f.assistant("find", [call("find", toolName)]);
  const found = await f.execute({ action: "find", queries: ["numbered"] }, "find");
  f.result("find", found.content, toolName);
  f.boundary("find");
  assert.equal(f.notice(), undefined);
  assert.equal(f.notice(), undefined);
});

test("two rejections pause the turn and retain a short cooldown across user turns", () => {
  const { controller: c, items } = alwaysEligible();
  c.reject("bad change");
  c.reject("bad retry");
  assert.ok(c.paused);
  c.onUserTurn();
  for (let i = 0; i < 8; i++) {
    assert.equal(c.notice(items), undefined);
    c.observe({});
  }
  assert.ok(c.notice(items));
});

test("only a confirmed fold clears ignores and starts an eight-step quiet window", () => {
  const { controller: c, items, decision } = alwaysEligible();
  assert.ok(c.notice(items));
  c.observe({ content: [call("continue")] });
  assert.equal(c.ignoreStreak, 1);
  const proposed = {
    callId: "fold", exchangeIds: ["request", "result"], minimumSaving: 1,
    plans: [{ ids: ["old"], summary: null, observation: {
      kind: "delete", pool: "done", removedTokens: 1000, summaryTokens: 0, removedSummaryCount: 0,
    } }],
  };
  c.proposed = proposed;
  c.reconcile(items);
  assert.equal(c.ignoreStreak, 1);
  assert.equal(c.postFoldUntil, 0);
  // A new hard-window trigger may interrupt the long ordinary backoff.
  decision.urgent = true;
  for (let i = 0; i < 4; i++) {
    assert.equal(c.notice(items), undefined);
    c.observe({});
  }
  assert.ok(c.notice(items));
  c.proposed = proposed;
  c.reconcile([...items.slice(1),
    { sourceId: "request", message: { role: "assistant", content: [call("fold", toolName)] } },
    { sourceId: "result", message: { role: "toolResult", toolName, toolCallId: "fold", content: text("ok") } },
  ]);
  assert.equal(c.ignoreStreak, 0);
  assert.equal(c.stats.folds, 1);
  decision.urgent = false;
  c.onUserTurn();
  for (let i = 0; i < 8; i++) {
    assert.equal(c.notice(items), undefined);
    c.observe({});
  }
  assert.ok(c.notice(items));
  c.onNativeCompacted();
  assert.equal(c.postFoldUntil, 0);
});

test("an urgent fold remains available immediately after a confirmed commit", async t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  f.ctx.getContextUsage = () => ({ tokens: 198000, contextWindow: 200000 });
  history(f, 2);
  assert.match(f.notice(), /ritem0\.\.ritem1/);
  const { drafts } = await submit(f, fold().changes);
  f.apply(drafts);
  assert.match(f.notice(), /Low headroom/);
  assert.match(f.notice(), /ritem1/);
  assert.match(await f.command("status"), /L3 folds 1/);
});

test("reject bundled and stale-user calls", async t => {
  const f = setup(t);
  history(f);
  assert.ok(f.notice());
  f.assistant("tool", [call("tool", toolName), call("other")]);
  await assert.rejects(f.execute(fold(), "tool"), /alone/);
  f.entries.pop();
  f.hooks.before_agent_start({}, f.ctx);
  f.user("changed");
  f.assistant("next", [call("next", toolName)]);
  await assert.rejects(f.execute(fold(), "next"), /No current/);
  assert.deepEqual([...shadowRecords("test", f.shadow)], []);
});

test("queued fold cannot overwrite an intervening edit or commit on a different turn", async t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  history(f);
  assert.ok(f.notice());
  f.assistant("tool", [call("tool", toolName)]);
  const response = await f.execute(fold(), "tool");
  f.result("tool", response.content, toolName);
  f.entries[2].messages[0].content = text("intervening change");
  assert.equal(f.boundary("tool"), undefined);
  assert.equal(f.boundary("tool"), undefined);
});

test("multi-entry replace preserves active pair and navigable catalog, old recall tool reads folds", async t => {
  const f = setup(t, { RECALL: "1" });
  history(f, 2);
  assert.match(f.notice(), /ritem1/);
  f.assistant("tool", [call("tool", toolName)]);
  const args = { action: "replace", changes: [{ ...fold().changes[0], end_id: "ritem1" }] };
  const response = await f.execute(args, "tool");
  const [target] = response.details.queued;
  f.result("tool", response.content, toolName);
  const edits = f.boundary("tool").entries;
  assert.deepEqual(edits.map(e => e.targetId), ["item0", "resitem0", "item1", "resitem1"]);
  assert.ok(edits.slice(1).every(e => e.replacement === null));
  f.apply(edits);
  const body = textOf(f.entries[1].messages[0].content);
  assert.match(body, /<penro_directory>/);
  assert.ok(body.includes(target + ":catalog"));
  const read = async target => textOf((await f.execute({ action: "read", target })).content);
  assert.ok((await read("fold:index")).includes(target + ":catalog"));
  assert.ok((await read(target + ":catalog")).includes(target + "#L1-L"));
  assert.match(await read(target + "#L1-L5"), /numbered line/);
  assert.match(textOf((await f.execute({ toolCallId: target + "#L1-L5" }, "old", "live_compact_recall")).content), /numbered line/);
  assert.equal(f.entries.at(-1).messages[0].toolCallId, "tool");
});

test("commit checks the stored SHA again and pauses on archive loss", async t => {
  const f = setup(t);
  history(f);
  assert.ok(f.notice());
  f.assistant("tool", [call("tool", toolName)]);
  const response = await f.execute(fold(), "tool");
  const [ref] = [...shadowRecords("test", f.shadow)];
  const record = readShadowRecord(ref, "test");
  writeFileSync(record.path, "X" + record.text.slice(1));
  f.result("tool", response.content, toolName);
  assert.equal(f.boundary("tool"), undefined);
  await assert.rejects(f.execute(fold()), { message: PAUSED });
});

test("directory follows only direct earlier stages and keeps tool pointers", () => {
  const child = "fold:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const messages = [
    { role: "assistant", content: text(`Prior\n[shadow:${child}]\n<penro_directory>\n[shadow:ingress:grandchild]\n</penro_directory>`) },
    { role: "toolResult", toolCallId: "call", content: text("[shadow:ingress:call]") },
  ];
  const { catalog, text: inline } = directory(messages, "fold:parent");
  assert.ok(catalog.includes(child + ":catalog"));
  assert.match(catalog, /shadow:ingress:call/);
  assert.doesNotMatch(catalog, /grandchild/);
  assert.ok(estimateTokens(inline) <= 800);
});

test("cached directory pricing keeps late links and repacks lines at each suffix", () => {
  const target = "fold:00000000-0000-0000-0000-000000000000";
  const repeated = { role: "assistant", content: text("logdata\n".repeat(750)) };
  const messages = [
    { role: "assistant", content: text("汉".repeat(1200)) },
    ...Array(40).fill(repeated),
    { role: "toolResult", toolCallId: "late", content: text("[shadow:ingress:late]") },
  ];
  const views = new Map();
  for (const start of [0, 1, 38]) {
    const suffix = messages.slice(start);
    const full = directory(suffix, target);
    assert.equal(directoryText(suffix, target, views), full.text);
    assert.match(full.text, /shadow:ingress:late/);
    assert.equal(full.transcript.match(/logdata/g).length, Math.min(40, 41 - start) * 750);
    if (!start) assert.ok(full.catalog.length > full.text.length);
  }
});

test("streaming checkpoint minima match rendered slices at every group boundary", t => {
  let seed = 0x51a9e2;
  const random = n => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * n);
  };
  const assistant = body => ({ role: "assistant", content: text(body) });
  const repeated = assistant("logdata\n".repeat(750));
  const long = assistant("汉字🍵".repeat(1900));
  const target = "fold:00000000-0000-0000-0000-000000000000";
  let pairs = 0;
  for (let trial = 0; trial < 3; trial++) {
    const messages = [], offsets = [0];
    const append = (...group) => {
      messages.push(...group);
      offsets.push(messages.length);
    };
    // Force span overflow before late links, then link-only overflow.
    if (!trial) for (let i = 0; i < 41; i++) append(repeated);
    while (offsets.length <= 96) {
      const i = offsets.length;
      const id = "tool-" + i + "|" + "a".repeat(trial ? random(45) + 1 : 160);
      switch (trial ? random(7) : 0) {
        case 0:
          append({ role: "assistant", content: [call(id)] },
            { role: "toolResult", toolCallId: id, toolName: "bash",
              content: text(CARD_HEADER + "\n[shadow:ingress:" + id + "]\n" + "行\n".repeat(random(70))) });
          break;
        case 1: append(assistant("prior\n[shadow:fold:" + random(10) + "]\n<penro_directory>\n</penro_directory>")); break;
        case 2: append(assistant("中文\n".repeat(random(600)))); break;
        case 3: append(long); break;
        case 4: append(repeated); break;
        case 5: append(assistant(JSON.stringify({ nested: [i, "test", "漢字"] }))); break;
        case 6: append(assistant("x".repeat(random(8000)))); break;
      }
    }
    const batch = checkpointMinima(messages, offsets);
    const views = new Map(), growing = [], reference = new Map();
    for (let end = 1; end < offsets.length; end++) {
      checkpointMinima(messages.slice(0, offsets[end]), offsets.slice(0, end + 1), views, growing);
      for (let start = 0; start < end; start++) {
        const slice = messages.slice(offsets[start], offsets[end]);
        const expected = checkpointMinimum(slice, reference);
        assert.equal(batch[start].minima[end], expected, `batch ${trial} [${start},${end})`);
        assert.equal(growing[start].minima[end], expected, `growing ${trial} [${start},${end})`);
        pairs++;
      }
    }
    const full = directory(messages, target);
    assert.ok(full.catalog.length > full.text.length);
    assert.equal(batch[0].minima[96], estimateTokens("a\n[shadow:" + target + "]\n" + full.text));
    if (!trial) {
      assert.match(full.text, /shadow:ingress:tool-42/);
      assert.doesNotMatch(full.text, /#L1-/);
    }
  }
  assert.equal(pairs, 13968);
  t.diagnostic(`${pairs} rendered slices checked against both batch and growing rows`);
});

test("one fold cannot cross two user tasks, even if both ends are shown", async t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  history(f);
  f.round("extra");
  f.user("last");
  const notice = f.notice();
  assert.match(notice, /ritem0/);
  assert.match(notice, /rextra/);
  f.assistant("tool", [call("tool", toolName)]);
  const change = { ...fold().changes[0], end_id: "rextra" };
  await assert.rejects(f.execute({ action: "fold", changes: [change] }, "tool"), /Protected/);
});

test("incomplete call sets are never offered and cannot authorize a solo fold", async t => {
  const f = setup(t);
  f.user("old");
  f.assistant("partial", [call("a"), call("b")]);
  f.result("a", text(raw));
  f.round("good");
  f.user("current");
  assert.doesNotMatch(f.notice() ?? "", /rpartial/);
  f.assistant("tool", [call("tool", toolName)]);
  await assert.rejects(f.execute(fold("rgood"), "tool"), /alone/);
});

test("L2 proportional rent retirement and repeated context callbacks do not count extra steps", () => {
  const c = new PenroSessionController(settings(), () => {}).configure({ getContextUsage: () => ({ tokens: 30000, contextWindow: 200000 }) });
  const items = [
    { sourceId: "a", message: { role: "assistant", content: text("a".repeat(4000)) } },
    { sourceId: "b", message: { role: "user", content: "next" } },
  ];
  c.notice(items);
  const rent = c.policy.rentDone;
  assert.ok(rent > 0);
  c.notice(items);
  assert.equal(c.policy.rentDone, rent);
  c.onLocalPrune([{ targetId: "a", tokens: 2000, cardTokens: 1000 }], items);
  assert.equal(c.policy.rentDone, rent / 2);
  assert.equal(c.policy.est.prevLatest, 29000);
  assert.equal(c.latest, 29000);
});

test("read-only in-memory host never creates an archive or issues a fold notice", async t => {
  const f = setup(t);
  f.ctx.sessionManager.getSessionFile = () => undefined;
  history(f);
  assert.equal(f.hooks.tool_result(event("hidden"), f.ctx), undefined);
  assert.equal(f.notice(), undefined);
  assert.deepEqual([...shadowRecords("test", f.shadow)], []);
  assert.ok((await f.execute({ action: "read", target: "fold:index" })).details.error);
});

test("a model switch invalidates a live grant even on an unguarded route", async t => {
  const f = setup(t);
  history(f);
  assert.ok(f.notice());
  f.ctx.model.id = "new-model";
  f.assistant("tool", [call("tool", toolName)]);
  await assert.rejects(f.execute(fold(), "tool"), /No current fold notice/);
  assert.deepEqual([...shadowRecords("test", f.shadow)], []);
});

test("small adjacent groups may fund one summary while both IDs remain visible", async t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  f.user("old");
  f.assistant("tiny1", text("a".repeat(1200)));
  f.assistant("tiny2", text("b".repeat(1200)));
  f.user("new");
  const notice = f.notice();
  assert.match(notice, /rtiny1[\s\S]+rtiny2/);
  f.assistant("tool", [call("tool", toolName)]);
  const response = await f.execute({ action: "fold", changes: [
    { start_id: "rtiny1", end_id: "rtiny2", text: "Done." },
  ] }, "tool");
  f.result("tool", response.content, toolName);
  assert.equal(f.boundary("tool").entries.length, 2);
});

const summary = (id, length = 100) => text("fact ".repeat(length) + "\n[shadow:fold:" + id + "]\n<penro_directory>\n</penro_directory>");
async function submit(f, changes, id = "tool", callId = id) {
  f.assistant(id, [call(callId, toolName)]);
  const response = await f.execute({ action: "fold", changes }, callId);
  f.result(id, response.content, toolName, callId);
  const assistant = f.entries.at(-2).messages[0];
  assistant.usage = { input: 100, cacheRead: 300, output: 125 };
  return { drafts: f.boundary(id).entries, queued: response.details.queued, assistant };
}

test("fold schema explains inclusive range endpoints and single IDs without a pattern", t => {
  const f = setup(t);
  const { properties, required } = f.tools[toolName].parameters.properties.changes.items;
  assert.deepEqual(required, ["start_id", "text"]);
  assert.match(properties.start_id.description, /A\.\.B.*start_id: "A", end_id: "B".*omit end_id/);
  assert.match(properties.end_id.description, /inclusive.*A\.\.B.*single group/);
  for (const field of [properties.start_id, properties.end_id]) assert.equal(Object.hasOwn(field, "pattern"), false);
});

test("fold normalizes a six-digit range without mutating tool arguments or reordering by ID", async t => {
  const f = setup(t);
  f.user("old");
  f.round("000020");
  f.round("000002");
  f.user("current");
  assert.match(f.notice(), /r000020[\s\S]*r000002/);
  const change = Object.freeze({ start_id: "r000020..r000002", text: "Both steps complete." });
  const { drafts, queued } = await submit(f, Object.freeze([change]));
  assert.deepEqual(drafts.map(d => d.targetId), ["000020", "res000020", "000002", "res000002"]);
  assert.match(textOf(drafts[0].replacement.content), /^Both steps complete\./);
  assert.ok(drafts.slice(1).every(d => d.replacement === null));
  assert.equal(queued.length, 1);
  assert.equal([...shadowRecords("test", f.shadow)].length, 1);
});

test("replace normalizes Pi summary IDs and preserves null deletion", async t => {
  const f = setup(t);
  const ids = ["f012abcd", "5ba78141-0cfc-464a-8faa-3bf6186d188a"];
  for (const id of ids) f.assistant(id, summary(id, 6000));
  f.user("current");
  const notice = f.notice();
  for (const id of ids) assert.ok(notice.includes("x" + id));
  f.assistant("tool", [call("tool", toolName)]);
  const changes = [{ start_id: "x" + ids.join("..x"), text: null }];
  const response = await f.execute({ action: "replace", changes }, "tool");
  f.result("tool", response.content, toolName);
  const drafts = f.boundary("tool").entries;
  assert.deepEqual(drafts.map(d => d.targetId), ids);
  assert.ok(drafts.every(d => d.replacement === null));
});

test("single-summary shorthand keeps the canonical ID in an experimental correction", async t => {
  const f = setup(t, { PRESET: "experimental" });
  f.assistant("000001", summary("abc"));
  f.user("current");
  f.hooks.before_agent_start({}, f.ctx);
  const notice = f.notice();
  assert.match(notice, /x000001/);
  assert.match(notice, /No summary merges or deletions/);
  assert.doesNotMatch(notice, /text:null|Merge adjacent/);
  const { drafts } = await submit(f, [{ start_id: "x000001..x000001", text: "Corrected.", correction: true }]);
  assert.match(textOf(drafts[0].replacement.content), /^Factual correction to x000001: Corrected\./);
});

function foldFixture(allowed = ["r000001", "r000002", "r000003"]) {
  const groups = groupsOf([
    ...["000001", "000002", "000003"].map(sourceId => ({
      sourceId, message: { role: "assistant", content: text("work ".repeat(600)) },
    })),
    { sourceId: "user", message: { role: "user", content: "Next task" } },
    { sourceId: "active", message: { role: "assistant", content: [call("active", toolName)] } },
  ]);
  const grant = makeGrant(groups, {
    authorizedIds: allowed, authorizedWorkIds: allowed, authorizedSummaryIds: [],
  }, { preset: "latest" });
  return { groups, grant };
}

test("one completed range includes all twelve small interior groups and produces one checkpoint", () => {
  const ids = ["d2af1413", ...Array.from({ length: 12 }, (_, i) => String(i).padStart(8, "0")), "a0753c53"];
  const groups = groupsOf([
    ...ids.map((sourceId, i) => ({ sourceId, message: { role: "assistant",
      content: text(i === 0 || i === ids.length - 1 ? "a".repeat(4000) : "ok") } })),
    { sourceId: "user", message: { role: "user", content: "Next" } },
    { sourceId: "tail", message: { role: "assistant", content: [call("tail", toolName)] } },
  ]);
  const work = ids.map(id => "r" + id);
  const grant = makeGrant(groups, {
    authorizedIds: work, authorizedWorkIds: work, authorizedSummaryIds: [], protectedTailStartId: "rtail",
  }, { preset: "latest" });
  assert.match(grant.notice, /Completed ranges: rd2af1413\.\.ra0753c53 \(2012 tokens, work:/);
  assert.match(grant.notice, /Each listed entry is a separate block\. Never span across listed entries or user\/protected turns\./);
  assert.match(grant.notice, /Protected tail: rtail/);
  assert.match(grant.notice, /one summary per completed block/);
  assert.deepEqual([...grant.spans.keys()], work);
  assert.deepEqual(grant.decision.authorizedWorkIds, work);
  const plans = planFold(groups, grant, [{ start_id: "rd2af1413..ra0753c53", text: "Done." }]);
  assert.equal(plans.length, 1);
  assert.deepEqual(plans[0].ids, ids);
  assert.equal(plans[0].observation.removedTokens, 2012);
});

test("notice filters unprofitable and over-budget blocks without granting hidden members", () => {
  const item = (sourceId, content) => ({ sourceId, message: { role: "assistant", content } });
  const user = sourceId => ({ sourceId, message: { role: "user", content: "Next" } });
  const items = [item("tiny", text("tiny")), item("first", summary("abc", 1))];
  for (let i = 0; i < 8; i++) {
    items.push(user("u" + i), item("a" + i, text("文".repeat(200))), item("b" + i, text("字".repeat(200))));
  }
  items.push(item("last", summary("def")), user("current"));
  const groups = groupsOf(items);
  const work = groups.filter(g => g.kind === "work").map(g => g.id);
  const summaries = ["xfirst", "xlast"];
  const decision = { urgent: true, authorizedIds: [...summaries, ...work], authorizedWorkIds: work, authorizedSummaryIds: summaries };
  const grant = makeGrant(groups, decision, { preset: "latest", fidelityContract: true });
  assert.ok(estimateTokens(grant.notice) <= 800);
  const blocks = grant.notice.match(/ra\d\.\.rb\d/g);
  assert.ok(blocks.length > 0 && blocks.length < 7, "the token budget trims whole ranges before the count cap");
  const visible = blocks.flatMap(pair => pair.split(".."));
  // xlast saves 76 tokens while xfirst cannot pay for its checkpoint.
  assert.doesNotMatch(grant.notice, /xfirst|rtiny/);
  assert.match(grant.notice, /xlast \(/);
  assert.deepEqual([...grant.spans.keys()], [...visible, "xlast"]);
  assert.deepEqual(grant.decision.authorizedIds, ["xlast", ...visible]);
  assert.deepEqual(grant.decision.authorizedSummaryIds, ["xlast"]);
  assert.deepEqual(grant.decision.authorizedWorkIds, visible);
  assert.equal(makeGrant(groups.slice(0, 1).concat(groups.at(-1)), decision, { preset: "latest" }), undefined);
});

test("a retry never bridges an interior group whose fingerprint changed", () => {
  const { groups, grant } = foldFixture();
  groups[1].messages[0].content = text("changed");
  const retry = makeGrant(groups, grant.decision, { preset: "latest" }, grant);
  assert.deepEqual([...retry.spans.keys()], ["r000001"]);
  assert.doesNotMatch(retry.notice, /r000002|r000003/);
  assert.match(deletionBoundaryError(grant.decision, ["r000001", "r000003"]), /work skips r000002/);
  assert.match(deletionBoundaryError(retry.decision, ["r000001", "r000003"]), /Protected/);
  assert.throws(() => planFold(groups, retry, [{ start_id: "r000001..r000003", text: null }]),
    /r000002.*unauthorized.*Split around/);
});

test("fold errors identify unknown endpoints, reversed or overlapping spans, active call and invalid text", () => {
  const { groups, grant } = foldFixture();
  const check = (change, error) => assert.throws(() =>
    planFold(groups, grant, [{ start_id: "r000001", text: "Done.", ...change }]), error);
  check({ start_id: "r999999" }, /Unknown start_id/);
  check({ end_id: "r999999" }, /Unknown end_id/);
  check({ start_id: "r000001..r999999" }, /Unknown end_id/);
  check({ start_id: "r000003..r000001" }, /Reversed.*end_id.*start_id/);
  check({ end_id: "ractive" }, /current tool call/);
  check({ text: "  " }, /Invalid fold summary/);
  check({ text: "[shadow:fold:forged]" }, /Invalid fold summary/);
  assert.throws(() => planFold(groups, grant, [
    { start_id: "r000001..r000002", text: null }, { start_id: "r000002", text: null },
  ]), /overlap/);
});

test("shorthand is exact and never overwrites an explicit end_id", () => {
  const { groups, grant } = foldFixture();
  const check = change => planFold(groups, grant, [{ ...change, text: null }]);
  for (const start_id of ["..r000002", "r000001..", "r000001...r000002", "r000001..r000002..r000003",
    "r000001 ..r000002", "r000001..z000002", "r000001..r000002 trailing"]) {
    assert.throws(() => check({ start_id }), /Invalid start_id range.*end_id/);
  }
  for (const end_id of ["r000002", "r000003", "", null]) {
    assert.throws(() => check({ start_id: "r000001..r000002", end_id }), /single start_id when end_id is provided/);
  }
});

test("shorthand enforces current grants, intermediate fingerprints, completeness and contiguous work", () => {
  const changes = [{ start_id: "r000001..r000003", text: "Done." }];
  const partial = foldFixture(["r000001", "r000003"]);
  assert.throws(() => planFold(partial.groups, partial.grant, changes), /r000002.*unauthorized.*Split around/);
  const { groups, grant } = foldFixture();
  assert.throws(() => planFold(groups, undefined, changes), /No current fold notice/);
  assert.throws(() => planFold(groups, grant, [
    { start_id: "r000001..r000001", text: "One" }, { start_id: "r000003..r000003", text: "Three" },
  ]), /work skips/);
  groups[1].complete = false;
  assert.throws(() => planFold(groups, grant, changes), /r000002.*incomplete.*Split around/);
  groups[1].complete = true;
  groups[1].messages[0].content = text("changed");
  assert.throws(() => planFold(groups, grant, changes), /r000002.*stale.*Split around/);
});

test("a shorthand spanning a user turn writes nothing and suggests a legal retry", async t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  f.user("old");
  f.round("000001");
  f.user("next");
  f.round("000002");
  f.round("000003");
  f.user("current");
  const notice = f.notice();
  assert.match(notice, /r000001[\s\S]*r000002\.\.r000003/);
  const tokens = notice.match(/r000002\.\.r000003 \((\d+) tokens/)[1];
  let hint;
  await assert.rejects(submit(f, [{ start_id: "r000001..r000002", text: null }]), error => {
    assert.match(error.message, /^Protected range r000001\.\.r000002 blocked by rnext \(user turn\).*Split around/);
    hint = error.message.match(/Largest legal block: (\S+) \(~(\d+) tokens\)\.$/);
    assert.deepEqual(hint.slice(1), ["r000002..r000003", tokens]);
    return true;
  });
  assert.deepEqual([...shadowRecords("test", f.shadow)], []);
  f.result("tool", text("rejected"), toolName);
  f.boundary("tool");
  assert.match(f.notice(), /r000002\.\.r000003/);
  const { drafts } = await submit(f, [{ start_id: hint[1], text: "Completed." }], "retry");
  assert.deepEqual(drafts.map(d => d.targetId), ["000002", "res000002", "000003", "res000003"]);
});

test("largest legal block excludes changed, missing and unsafe groups across the entire block", () => {
  const work = () => ({ role: "assistant", content: text("x".repeat(4000)) });
  const { groups, grant } = rangeFixture([work(), { role: "user", content: "Next" }, work(), work(), work()]);
  assert.deepEqual(grant.ranges.map(r => [r.startId, r.endId, r.tokens]),
    [["r000001", "r000001", 1000], ["r000003", "r000005", 3000]]);
  const invalid = () => planFold(groups, grant, [{ start_id: "r000001..r000005", text: "Done." }]);
  const single = /Largest legal block: r000001 \(~1000 tokens\)\.$/;
  assert.throws(invalid, /Protected range r000001\.\.r000005 blocked by r000002 \(user turn\).*Use separate changes: r000001, r000003\.\.r000005\./);
  assert.throws(invalid, /Largest legal block: r000003\.\.r000005 \(~3000 tokens\)\.$/);
  groups[3].archivable = false;
  assert.throws(invalid, single);
  groups[3].archivable = true;
  groups[3].messages[0].content = text("stale");
  assert.throws(invalid, single);
  assert.throws(invalid, /Use separate changes: r000001\. Largest legal block/);
  groups.splice(3, 1);
  assert.throws(invalid, single);
  assert.deepEqual(planFold(groups, grant, [{ start_id: "r000001", text: "Done." }])[0].ids, ["000001"]);
  groups[0].complete = false;
  assert.throws(invalid, error => {
    assert.match(error.message, /incomplete group/);
    assert.doesNotMatch(error.message, /Largest legal block/);
    return true;
  });
});

test("shorthand cannot combine work and a summary even when both are listed", () => {
  const groups = groupsOf([
    { sourceId: "000001", message: { role: "assistant", content: text(raw) } },
    { sourceId: "000002", message: { role: "assistant", content: summary("abcd") } },
    { sourceId: "current", message: { role: "user", content: "Next task" } },
    { sourceId: "active", message: { role: "assistant", content: [call("active", toolName)] } },
  ]);
  const grant = makeGrant(groups, {
    authorizedIds: ["r000001", "x000002"], authorizedWorkIds: ["r000001"], authorizedSummaryIds: ["x000002"],
  }, { preset: "latest" });
  assert.deepEqual([...grant.spans.keys()], ["r000001", "x000002"]);
  assert.throws(() => planFold(groups, grant, [{ start_id: "r000001..x000002", text: null }]), /x000002.*different kind.*Split around/);
});

test("pure deletion archives all messages, charges projected savings and guards only a stale threshold", async t => {
  const f = setup(t);
  history(f);
  assert.match(f.notice(), /ritem0/);
  const original = f.entries.slice(1, 3).flatMap(row => row.messages);
  const { drafts, queued, assistant } = await submit(f, [{ start_id: "ritem0", text: null }]);
  assert.deepEqual(drafts.map(d => [d.targetId, d.replacement]), [["item0", null], ["resitem0", null]]);
  const [ref] = [...shadowRecords("test", f.shadow)];
  assert.deepEqual(JSON.parse(readShadowRecord(ref, "test").text), original);
  assert.ok((await f.execute({ action: "read", target: queued[0] + "#L1-L8" })).details.bytes);
  f.apply(drafts);
  f.ctx.model.contextWindow = 200000;
  const guard = (reason, ...entries) => f.hooks.session_before_compact({
    reason, branchEntries: [{ type: "message", id: "tool", message: assistant }, ...entries],
  }, f.ctx);
  assert.equal(guard("manual"), undefined);
  assert.equal(guard("overflow"), undefined);
  assert.deepEqual(guard("threshold"), { cancel: true });
  assert.equal(guard("threshold", { type: "message", id: "other", message: structuredClone(assistant) }), undefined);
  assert.equal(guard("threshold", { type: "message", message: assistant }), undefined);
  f.ctx.settings = { compaction: { reserveTokens: 195000 } };
  assert.equal(guard("threshold"), undefined, "a confirmed receipt cannot override the native reserve");
  delete f.ctx.settings;
  assert.deepEqual(guard("threshold"), { cancel: true });
  assert.equal(guard("threshold", { type: "compaction" }), undefined);
  assert.equal(guard("threshold", { message: { role: "assistant", content: [], usage: {} } }), undefined);
  assert.match(await f.command("status"), /cache 75%.*\nL2 cuts 0 · L3 folds 1/);
  f.hooks.session_compact({}, f.ctx);
  assert.equal(guard("threshold"), undefined);
});

test("experimental correction preserves original and replaces only the tail pair", async t => {
  const f = setup(t, { PRESET: "experimental" });
  f.assistant("prior", summary("abc"));
  f.user("current");
  f.hooks.before_agent_start({}, f.ctx);
  const before = structuredClone(f.entries[0]);
  assert.match(f.notice(), /xprior/);
  const { drafts } = await submit(f, [{ start_id: "xprior", text: "The count is 4.", correction: true }]);
  assert.deepEqual(drafts.map(d => d.targetId), ["tool", "restool"]);
  assert.equal(drafts[1].replacement, null);
  f.apply(drafts);
  assert.deepEqual(f.entries[0], before);
  assert.match(textOf(f.entries.at(-2).messages[0].content), /Factual correction to xprior: The count is 4/);
});

test("disjoint summary merge preserves intervening checkpoint and links both originals", async t => {
  const f = setup(t);
  for (const id of ["a", "b", "c"]) f.assistant(id, summary(id, 6000));
  f.user("current");
  const middle = structuredClone(f.entries[1]);
  // The notice names only the endpoints. The unselected interior checkpoint
  // must still survive an explicit disjoint merge.
  assert.match(f.notice(), /xa\.\.xc/);
  const { drafts, queued } = await submit(f, [
    { start_id: "xa", text: null }, { start_id: "xc", text: "Merged state" },
  ]);
  assert.deepEqual(drafts.map(d => d.targetId), ["a", "c"]);
  assert.equal(drafts[0].replacement, null);
  f.apply(drafts);
  assert.deepEqual(f.entries[1], middle);
  const retained = textOf(f.entries[2].messages[0].content);
  for (const target of queued) assert.ok(retained.includes(target + ":catalog"));
  assert.equal([...shadowRecords("test", f.shadow)].length, 2);
});

test("summary-only notice leaves the frozen prefix intact and invites one explicit merge", async t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  for (const id of ["000001", "000002", "000003"]) f.assistant(id, summary(id, 6000));
  f.user("current");
  const messages = f.entries.flatMap(e => e.messages);
  const frozen = structuredClone(messages);
  const outgoing = f.hooks.context({ messages }, f.ctx).messages;
  assert.deepEqual(outgoing.slice(0, -1), frozen);
  assert.equal(outgoing.at(-1).role, "user");
  assert.match(outgoing.at(-1).content, /x000001\.\.x000003/);
  assert.match(outgoing.at(-1).content, /Merge adjacent summaries.*one current-state summary/);
  assert.deepEqual(f.entries.flatMap(e => e.messages), frozen);
  const { drafts } = await submit(f, [{ start_id: "x000001..x000003", text: "Combined state." }]);
  assert.deepEqual(drafts.map(d => d.replacement !== null), [true, false, false]);
  assert.match(textOf(drafts[0].replacement.content), /Combined state/);
});

test("override explicitly permits a larger experimental rewrite in place", async t => {
  const f = setup(t, { PRESET: "experimental" });
  f.assistant("prior", summary("abc"));
  f.user("current");
  f.hooks.before_agent_start({}, f.ctx);
  assert.match(f.notice(), /xprior/);
  const { drafts } = await submit(f, [{ start_id: "xprior", text: "new fact ".repeat(300), override: true }]);
  assert.deepEqual(drafts.map(d => d.targetId), ["prior"]);
  assert.match(textOf(drafts[0].replacement.content), /^new fact/);
});

test("latest rejects experimental flags before writing", async t => {
  const f = setup(t);
  history(f);
  f.notice();
  await assert.rejects(submit(f, [{ start_id: "ritem0", text: "wrong", override: true }]), /experimental/);
  assert.equal([...shadowRecords("test", f.shadow)].length, 0);
});

function observeUi(f) {
  const status = [], widgets = [];
  f.ctx.ui = {
    setStatus(key, value) { assert.equal(key, "live-compact"); status.push(value); },
    setWidget(key, value) { assert.equal(key, "live-compact"); widgets.push(value); },
  };
  f.hooks.session_start({}, f.ctx);
  return { status, widgets };
}

async function rejectFold(f, id) {
  assert.match(f.notice(), /ritem0/);
  f.assistant(id, [call(id, toolName)]);
  await assert.rejects(f.execute(fold("runknown"), id), /Unknown start_id/);
  f.result(id, text("rejected"), toolName);
  f.boundary(id);
}

test("L3-paused stays visible across cooldown and warns once at the configured pressure", async t => {
  const f = setup(t, { LOCAL_CUT: "0", PRESSURE: "99.5%" });
  const { status, widgets } = observeUi(f);
  await f.command("panel on");
  const warnings = [];
  f.ctx.ui.notify = (message, level) => { if (level === "warning") warnings.push(message); };
  f.user("old");
  f.round("item0");
  f.user("current");
  await rejectFold(f, "bad");
  assert.doesNotMatch(status.at(-1), /L3-paused/);
  await rejectFold(f, "retry");
  assert.match(status.at(-1), /L3-paused/);
  assert.match(widgets.at(-1)[0], /L3-paused/);
  assert.match(await f.command("status"), /L3-paused/);
  assert.match(await f.command("freeze"), /frozen/);
  assert.match(status.at(-1), /frozen L3-paused/);
  await f.command("disable");
  assert.match(widgets.at(-1)[0], /disabled L3-paused/);
  await f.command("enable");
  await f.command("unfreeze");
  f.hooks.before_agent_start({}, f.ctx);
  const warnAt = Math.floor(0.995 * (200000 - 16384));
  const usage = { tokens: warnAt - 1, contextWindow: 200000 };
  f.ctx.getContextUsage = () => usage;
  assert.equal(f.notice(), undefined);
  assert.match(status.at(-1), /L3-paused/);
  assert.match(widgets.at(-1)[0], /L3-paused/);
  assert.deepEqual(warnings, []);
  usage.tokens++;
  assert.equal(f.notice(), undefined);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /L3 stage fold.*paused.*high context pressure.*\/compact.*automatic compaction.*if enabled/i);
  f.hooks.before_agent_start({}, f.ctx);
  for (let i = 0; i < 7; i++) {
    usage.tokens = i === 1 ? warnAt - 1 : warnAt;
    assert.equal(f.notice(), undefined);
    assert.equal(f.notice(), undefined);
    f.round("step" + i, text("ok"));
    f.boundary("step" + i);
  }
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(status.at(-1), /L3-paused/);
  assert.doesNotMatch(widgets.at(-1)[0], /L3-paused/);
  await rejectFold(f, "again");
  assert.equal(warnings.length, 2);
});

for (const preset of ["latest", "paper-v1", "experimental"]) {
  test(`L3-paused warns at turn end and rearms after compaction and session reset (${preset})`, async t => {
    const f = setup(t, { LOCAL_CUT: "0", PRESET: preset });
    const { status } = observeUi(f);
    const warnings = [];
    f.ctx.ui.notify = message => warnings.push(message);
    f.user("old");
    f.round("item0");
    f.user("current");
    for (let i = 0; i < 3; i++) {
      if (i === 1) f.hooks.session_compact({}, f.ctx);
      if (i === 2) f.hooks.session_start({}, f.ctx);
      assert.ok(status.at(-1).includes(preset));
      assert.doesNotMatch(status.at(-1), /L3-paused/);
      await rejectFold(f, "first" + i);
      assert.equal(warnings.length, i);
      await rejectFold(f, "second" + i);
      assert.match(status.at(-1), /L3-paused/);
      assert.equal(warnings.length, i + 1);
      f.hooks.agent_settled({}, f.ctx);
      assert.equal(f.notice(), undefined);
      assert.equal(warnings.length, i + 1);
    }
  });
}

for (const unavailable of ["hasUI=false", "throwing notifier"]) {
  test(`L3-paused retries after ${unavailable} and warns a healthy UI only once`, async t => {
    const f = setup(t, { LOCAL_CUT: "0" });
    const { status } = observeUi(f);
    f.ctx.hasUI = unavailable !== "hasUI=false";
    let attempts = 0;
    f.ctx.ui.notify = () => {
      attempts++;
      if (f.ctx.hasUI) throw Error("UI disconnected");
    };
    f.user("old");
    f.round("item0");
    f.user("current");
    await rejectFold(f, "first");
    await rejectFold(f, "second");
    assert.match(status.at(-1), /L3-paused/);
    assert.equal(attempts, f.ctx.hasUI ? 1 : 0);

    const warnings = [];
    f.ctx.hasUI = true;
    f.ctx.ui.notify = (message, level) => warnings.push({ message, level });
    f.hooks.agent_settled({}, f.ctx);
    f.notice();
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].level, "warning");
    assert.match(warnings[0].message, /\/compact/);
  });
}

test("native compaction in standby clears the pause and rearms warnings without updating the peer UI", async t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  const { status, widgets } = observeUi(f);
  await f.command("panel on");
  const warnings = [];
  f.ctx.ui.notify = (message, level) => { if (level === "warning") warnings.push(message); };
  f.user("old");
  f.round("item0");
  f.user("current");
  await rejectFold(f, "first");
  await rejectFold(f, "second");
  assert.match(status.at(-1), /L3-paused/);
  assert.equal(warnings.length, 1);

  f.peers.tools.push({ name: "penro_context" });
  assert.equal(f.notice(), undefined);
  assert.equal(status.at(-1), undefined);
  assert.equal(widgets.at(-1), undefined);
  const before = [status.length, widgets.length, warnings.length];
  f.hooks.session_compact({}, f.ctx);
  assert.equal(f.notice(), undefined);
  assert.deepEqual([status.length, widgets.length, warnings.length], before);
  assert.match(await f.command("status"), /standby/);

  f.peers.tools.length = 0;
  assert.doesNotMatch(await f.command("status"), /standby|L3-paused/);
  assert.doesNotMatch(widgets.at(-1)[0], /L3-paused/);
  await rejectFold(f, "fresh");
  assert.doesNotMatch(status.at(-1), /L3-paused/);
  assert.equal(warnings.length, 1);
  await rejectFold(f, "retry");
  assert.match(status.at(-1), /L3-paused/);
  assert.equal(warnings.length, 2);
});

test("L3-paused keeps append-only visible, ignores stale pressure and clears on a fresh turn", async t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  const { status } = observeUi(f);
  f.user("old");
  f.round("item0");
  f.user("current");
  await rejectFold(f, "first");
  await rejectFold(f, "second");
  const warnings = [];
  f.ctx.ui.notify = message => warnings.push(message);
  f.assistant("protected", [{ type: "thinking", thinkingSignature: "signed" }]);
  f.ctx.getContextUsage = () => undefined;
  f.notice();
  assert.match(status.at(-1), /append-only L3-paused/);
  assert.deepEqual(warnings, []);
  f.ctx.getContextUsage = () => ({ tokens: 170000, contextWindow: 200000 });
  for (let i = 0; i < 7; i++) {
    f.round("step" + i, text("ok"));
    f.boundary("step" + i);
  }
  assert.equal(warnings.length, 1);
  assert.match(status.at(-1), /append-only L3-paused/);
  f.hooks.before_agent_start({}, f.ctx);
  assert.doesNotMatch(status.at(-1), /L3-paused/);
});

test("statusbar off clears once, leaves the panel and compaction active, and on redraws immediately", async t => {
  const f = setup(t);
  const { status, widgets } = observeUi(f);
  assert.match(status[0], /^LC\[hybrid\/latest\].*saved/);
  assert.equal(widgets.length, 0);
  assert.match(await f.command("status"), /statusbar on$/);
  await f.command("panel on");
  status.length = 0;
  await f.command("statusbar off");
  assert.deepEqual(status, [undefined]);
  assert.equal(widgets.at(-1).length, 3);
  assert.match(await f.command("status"), /statusbar off$/);
  const help = await f.command("help");
  assert.match(help, /statusbar on\|off.*status-bar on\|off/);
  assert.match(help, /statusbar off$/);
  assert.ok(f.hooks.tool_result(event("hidden"), f.ctx));
  history(f);
  assert.match(f.notice(), /ritem0/);
  const { drafts } = await submit(f, [{ start_id: "ritem0", text: "Done." }]);
  f.apply(drafts);
  f.hooks.agent_settled({}, f.ctx);
  assert.match(widgets.at(-1)[1], /L3 folds 1.*L1 offload 1/);
  await f.command("widget off");
  assert.equal(widgets.at(-1), undefined);
  assert.deepEqual(status, [undefined]);
  await f.command("status-bar on");
  assert.equal(status.length, 2);
  assert.match(status.at(-1), /L3 1.*offload 1/);
  assert.match(await f.command("help"), /statusbar on$/);
});

test("panel and statusbar persist independently across restart and session switches", async t => {
  const f = setup(t);
  const { status, widgets } = observeUi(f);
  await f.command("status-bar off");
  await f.command("widget on");
  await f.command("preset paper-v1");
  await f.command("freeze");
  assert.deepEqual(loadPreferences("test", f.shadow), { preset: "paper-v1", frozen: true, panel: true, statusbar: false });
  status.length = 0;
  f.hooks.session_shutdown({}, f.ctx);
  f.hooks.session_start({ reason: "resume" }, f.ctx);
  assert.match(widgets.at(-1)[0], /paper-v1\] frozen/);
  assert.match(await f.command("status"), /statusbar off$/);
  assert.deepEqual(status, []);
  f.ctx.sessionManager.getSessionId = () => "other";
  f.hooks.session_start({}, f.ctx);
  assert.match(status.at(-1), /hybrid\/latest/);
  assert.equal(widgets.at(-1), undefined);
  f.ctx.sessionManager.getSessionId = () => "test";
  f.hooks.session_start({ reason: "resume" }, f.ctx);
  assert.equal(status.length, 2);
  assert.equal(status.at(-1), undefined);
  assert.equal(widgets.at(-1).length, 3);
});

test("PI_LIVE_COMPACT_STATUS defaults on and only an explicit override is saved", async t => {
  assert.equal(settings({}).statusbar, true);
  for (const value of ["0", "false", " OFF "]) assert.equal(settings({ PI_LIVE_COMPACT_STATUS: value }).statusbar, false);
  const f = setup(t, { STATUS: "0" });
  const { status } = observeUi(f);
  await f.command("preset experimental");
  assert.deepEqual(loadPreferences("test", f.shadow), { preset: "experimental", frozen: false });
  f.hooks.session_start({ reason: "resume" }, f.ctx);
  assert.match(await f.command("status"), /experimental\][\s\S]*statusbar off$/);
  assert.deepEqual(status, []);
  await f.command("statusbar on");
  assert.match(status[0], /experimental/);
  await f.command("panel off");
  f.hooks.session_shutdown({}, f.ctx);
  f.hooks.session_start({ reason: "resume" }, f.ctx);
  assert.match(status.at(-1), /experimental/);
  assert.equal(loadPreferences("test", f.shadow).statusbar, true);
});

test("in-memory visibility changes do not create preferences or survive a restart", async t => {
  const f = setup(t);
  f.ctx.sessionManager.isPersisted = () => false;
  const { status } = observeUi(f);
  assert.match(await f.command("statusbar off"), /memory only/);
  assert.equal(loadPreferences("test", f.shadow), undefined);
  f.hooks.session_start({}, f.ctx);
  assert.match(status.at(-1), /^LC\[/);
});

test("invalid saved UI values cannot override defaults or discard a valid freeze", async t => {
  const f = setup(t, { STATUS: "off" });
  const { status, widgets } = observeUi(f);
  await f.command("freeze");
  const folder = join(f.shadow, ".settings");
  const path = join(folder, readdirSync(folder)[0]);
  writeFileSync(path, JSON.stringify({ preset: "latest", frozen: true, statusbar: "true", panel: 1 }));
  f.hooks.session_start({ reason: "resume" }, f.ctx);
  assert.match(await f.command("status"), /frozen[\s\S]*statusbar off$/);
  assert.deepEqual(status, []);
  assert.deepEqual(widgets, []);
});

test("Classic mode still cuts completed work with the status bar disabled", t => {
  const f = setup(t, { STATUS: "false", INGRESS_OFFLOAD: "0", STAGE_FOLD: "0" });
  const { status } = observeUi(f);
  history(f, 3);
  f.round("current-step");
  assert.deepEqual(f.boundary("current-step").entries.map(e => e.targetId), ["resitem0"]);
  assert.deepEqual(status, []);
});

test("freeze survives restart, preserves projected cards and pauses all three layers", async t => {
  const f = setup(t, { GUARD_USER_SPANS: "1", KEEP_ROUNDS: "0" });
  history(f);
  const preview = f.hooks.tool_result(event("earlier"), f.ctx);
  assert.ok(preview);
  f.ctx.getContextUsage = () => ({ tokens: 75000, contextWindow: 200000 });
  f.round("card-trigger");
  const edits = f.boundary("card-trigger").entries;
  assert.equal(edits.length, 1);
  f.apply(edits);
  f.assistant("prior", summary("a"));
  f.round("eligible");
  f.user("after");
  f.ctx.getContextUsage = () => ({ tokens: 198000, contextWindow: 200000 });
  const original = structuredClone(f.entries);
  assert.ok(f.notice());
  await f.command("preset paper-v1");
  await f.command("freeze");
  f.hooks.session_shutdown({}, f.ctx);
  f.hooks.session_start({ reason: "resume" }, f.ctx);
  assert.match(await f.command("status"), /paper-v1\] frozen/);
  assert.equal(f.notice(), undefined);
  assert.equal(f.hooks.tool_result(event("skip"), f.ctx), undefined);
  assert.ok((await f.execute({ action: "read", target: "ingress:earlier" })).details.bytes);
  await assert.rejects(f.execute(fold()), /frozen/);
  assert.deepEqual(f.entries, original);
  f.ctx.getContextUsage = () => ({ tokens: 75000, contextWindow: 200000 });
  f.round("current1");
  assert.equal(f.boundary("current1"), undefined);
  assert.equal([...shadowRecords("test", f.shadow)].length, 2);
  await f.command("unfreeze");
  assert.ok(f.hooks.tool_result(event("next"), f.ctx));
  assert.ok(f.boundary("current1").entries.length);
});

test("private flags and reads stay scoped to the child even with a parent file", async t => {
  const f = setup(t);
  f.hooks.session_start({}, f.ctx);
  assert.ok(f.hooks.tool_result(event("parent"), f.ctx));
  await f.command("preset experimental");
  await f.command("freeze");
  const file = join(f.root, "prior.jsonl");
  writeFileSync(file, JSON.stringify({ type: "session", id: "test" }) + "\ninvalid");
  const manager = f.ctx.sessionManager;
  delete manager.getSessionId;
  manager.getHeader = () => ({ type: "session", id: "child", parentSession: file });
  f.hooks.session_start({ reason: "fork", previousSessionFile: file }, f.ctx);
  assert.match(await f.command("status"), /hybrid\/latest\] · active/);
  assert.ok((await f.execute({ action: "read", target: "ingress:parent" })).details.error);
  assert.ok(f.hooks.tool_result(event("child"), f.ctx));
  await f.command("preset paper-v1");
  const folder = join(f.shadow, ".settings");
  assert.equal(readdirSync(folder).length, 2);
  for (const name of readdirSync(folder)) {
    const path = join(folder, name);
    if (process.platform !== "win32") assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(path))), ["preset", "frozen"]);
  }
  assert.equal([...shadowRecords("test", f.shadow)].length, 1);
  assert.equal([...shadowRecords("child", f.shadow)].length, 1);
  manager.getHeader = () => ({ id: "test" });
  f.hooks.session_start({ reason: "resume", previousSessionFile: file }, f.ctx);
  assert.match(await f.command("status"), /experimental\] frozen/);
  assert.ok((await f.execute({ action: "read", target: "ingress:child" })).details.error);
});

test("standalone Penro wins through either tool or command, including late registration", async t => {
  const f = setup(t);
  history(f);
  assert.ok(f.notice());
  f.peers.tools.push({ name: "penro_context" });
  for (let n = 0; n < 2; n++) {
    assert.equal(f.notice(), undefined);
    assert.equal(f.hooks.tool_result(event("skip"), f.ctx), undefined);
    assert.equal(f.boundary("item0"), undefined);
    await assert.rejects(f.execute(fold()), /Penro Loop/);
    assert.match(await f.command("freeze"), /standby/);
    f.peers.tools.length = 0;
    f.peers.commands.push({ name: "penro", source: "extension" });
  }
  assert.equal([...shadowRecords("test", f.shadow)].length, 0);
});

test("group and archive find return a narrowing hint at twenty and paper-v1 errors above twenty", async t => {
  const f = setup(t);
  history(f, 21);
  const found = await f.execute({ action: "find", queries: ["numbered"] });
  assert.equal(found.details.matches.length, 20);
  f.hooks.tool_result(event("forfind"), f.ctx);
  const result = await f.execute({ action: "find", target: "ingress:forfind", query: "numbered" });
  for (const { details } of [found, result]) {
    assert.equal(details.truncated, true);
    assert.match(details.hint, /Narrow/);
  }
  const explicit = await f.execute({ action: "find", target: "ingress:forfind", query: "numbered", limit: 25 });
  assert.equal(explicit.details.hits.length, 25);
  assert.equal(explicit.details.hint, undefined);
  await f.command("preset paper-v1");
  await assert.rejects(f.execute({ action: "find", queries: ["numbered"] }), /More than 20 matches/);
});

test("ordinary rewrites cannot skip over another authorized work group", async t => {
  const f = setup(t);
  history(f, 3);
  assert.match(f.notice(), /ritem2/);
  await assert.rejects(submit(f, [
    { start_id: "ritem0", text: "first" }, { start_id: "ritem2", text: "work" },
  ]), /work skips/);
});

test("threshold cancellation ignores an unprojected deletion and near-full length stops", async t => {
  const f = setup(t);
  history(f);
  f.notice();
  const { assistant } = await submit(f, [{ start_id: "ritem0", text: null }]);
  f.ctx.model.contextWindow = 200000;
  const threshold = () => f.hooks.session_before_compact({ reason: "threshold", branchEntries: [{ id: "tool", message: assistant }] }, f.ctx);
  assert.equal(threshold(), undefined);
  f.assistant("empty", []);
  f.entries.at(-1).messages[0].stopReason = "length";
  assert.deepEqual(threshold(), { cancel: true });
  f.ctx.getContextUsage = () => ({ tokens: 9900, contextWindow: 10000 });
  assert.equal(threshold(), undefined);
});

test("fork fallback checks previousSessionFile and refuses an ambiguous reused ID", async t => {
  const f = setup(t, { RECALL: "1" });
  assert.ok(f.hooks.tool_result(event("parent"), f.ctx));
  const file = join(f.root, "parent.jsonl");
  writeFileSync(file, JSON.stringify({ type: "session", id: "test" }) + "\n");
  f.hooks.session_start({ reason: "fork", previousSessionFile: file }, f.ctx);
  assert.match(await f.command("status"), /ambiguous_fork/);
  assert.equal(f.hooks.tool_result(event("blocked"), f.ctx), undefined);
  assert.ok((await f.execute({ action: "read", target: "ingress:parent" })).details.error);
  assert.ok((await f.execute({ toolCallId: "ingress:parent" }, "legacy", "live_compact_recall")).details.error);
  assert.equal([...shadowRecords("test", f.shadow)].length, 1);
});

test("#168 recognizes Pi signatures and correctly bound replay without scanning arbitrary text or data", () => {
  const check = (block, other = {}) => appendOnlyReason("auto", {}, [{ role: "assistant", content: [block], ...other }]);
  const signed = { ...call("a"), thoughtSignature: "opaque" };
  for (const block of [signed, { type: "thinking", redacted: true }, { type: "thinking", data: "opaque" },
    { type: "reasoning", thoughtSignature: "opaque" }, { type: "reasoning", encryptedContent: "opaque" }]) {
    assert.equal(check(block), "protected-replay");
    assert.equal(check(block, { role: "toolResult" }), undefined);
    assert.equal(check(block, { role: "user" }), undefined);
  }
  assert.equal(check(call("a"), { reasoning_details: [{ type: "reasoning.encrypted", data: "fixture" }] }), "protected-replay");
  assert.equal(check(call("a"), { reasoning_opaque: "opaque" }), "protected-replay");
  assert.equal(check({ type: "text", textSignature: "opaque" }, { api: "google-vertex" }), "protected-replay");
  assert.equal(check({ type: "reasoning", reasoning_details: [{ signature: "fixture" }] }), "protected-replay");
  assert.equal(check(call("a"), { reasoning_details: [{ type: "reasoning.text", text: "plain" }] }), undefined);
  for (const block of [{ type: "text", text: JSON.stringify(signed), textSignature: "id" },
    { type: "image", data: "ignored" }, { type: "thinking", thinking: "plain", thinkingSignature: " " },
    { ...call("a"), arguments: signed }]) assert.equal(check(block), undefined);
  const source = { kind: "model", provider: "fixture", model: "test", replayState: {
    response: { kind: "pi-ai", version: 2, api: "openai-responses", provider: "fixture", model: "test" },
    blocks: [{ type: "reasoning", thinkingSignature: "opaque" }],
  } };
  const block = { type: "reasoning", text: "ordinary" };
  assert.equal(check(block, { source }), "protected-replay");
  assert.equal(check({ type: "text" }, { source }), undefined);
  assert.equal(check(block, { source: { ...source, provider: "other" } }), undefined);
  source.replayState.response.api = "openai-completions";
  assert.equal(check(block, { source }), undefined);
});

test("v0.3.2 ignores plain openai-completions reasoning field names in thinkingSignature while keeping encrypted/opaque signatures guarded", async t => {
  const check = (block, other = {}) => appendOnlyReason("auto", {}, [{ role: "assistant", content: [block], ...other }]);
  // Plain reasoning field markers stored by @earendil-works/pi-ai openai-completions are not cryptographic signatures.
  for (const field of ["reasoning_content", "reasoning", "reasoning_text", " reasoning_content "]) {
    const block = { type: "thinking", thinking: "plain chain of thought", thinkingSignature: field };
    assert.equal(check(block, { api: "openai-completions" }), undefined);
    // On Anthropic / unknown APIs the same string remains fail-closed protected.
    assert.equal(check(block, { api: "anthropic-messages" }), "protected-replay");
    assert.equal(check(block), "protected-replay");
  }
  // OpenAI-completions JSON-encoded reasoning_details: plain text/summary allowed, encrypted/signed guarded.
  const plainDetails = JSON.stringify([{ type: "reasoning.text", text: "plain" }, { type: "reasoning.summary", summary: "ok" }]);
  assert.equal(check({ type: "thinking", thinking: "x", thinkingSignature: plainDetails }, { api: "openai-completions" }), undefined);
  const encDetails = JSON.stringify([{ type: "reasoning.encrypted", data: "ciphertext" }]);
  assert.equal(check({ type: "thinking", thinking: "x", thinkingSignature: encDetails }, { api: "openai-completions" }), "protected-replay");
  const signedDetails = JSON.stringify([{ type: "reasoning.text", text: "x", signature: "sig-1" }]);
  assert.equal(check({ type: "thinking", thinking: "x", thinkingSignature: signedDetails }, { api: "openai-completions" }), "protected-replay");
  // Copilot reasoning_opaque JSON object, malformed JSON, empty array, and opaque strings stay fail-closed guarded.
  const opaqueObj = JSON.stringify({ field: "reasoning_content", reasoning_opaque: "opaque-token" });
  for (const sig of [opaqueObj, "[broken", "[]", "opaque-blob"]) {
    assert.equal(check({ type: "thinking", thinking: "x", thinkingSignature: sig }, { api: "openai-completions" }), "protected-replay");
  }
  // End-to-end: openai-completions model with reasoning_content runs L2 cuts + L3 fold normally, while guarded route surfaces append-only badge.
  const f = setup(t, { GUARD_USER_SPANS: "1", KEEP_ROUNDS: "0" });
  const { status } = observeUi(f);
  f.ctx.model = { id: "hy4-flash", provider: "openai", api: "openai-completions", contextWindow: 200000 };
  f.ctx.getContextUsage = () => ({ tokens: 75000, contextWindow: 200000 });
  history(f, 2);
  f.assistant("rplain", [{ type: "thinking", thinking: "plan", thinkingSignature: "reasoning_content" }, call("rplain")], { api: "openai-completions" });
  f.result("rplain", text("x".repeat(8000)));
  f.round("tail");
  assert.ok(f.boundary("tail")?.entries.length > 0);
  f.ctx.getContextUsage = () => ({ tokens: 198000, contextWindow: 200000 });
  assert.ok(f.notice());
  assert.doesNotMatch(await f.command("status"), /append-only/);
  f.assistant("rsigned", [{ type: "thinking", thinking: "secret", thinkingSignature: "anthropic-sig" }, call("rsigned")], { api: "anthropic-messages" });
  f.result("rsigned", text("ok"));
  assert.equal(f.boundary("rsigned"), undefined);
  assert.match(await f.command("status"), /append-only/);
  assert.match(status.at(-1), /append-only/);
});

test("#168 a late guard or stop retains only the cut that Pi actually committed", async t => {
  const f = setup(t, { GUARD_USER_SPANS: "1", KEEP_ROUNDS: "0" });
  f.ctx.getContextUsage = () => ({ tokens: 75000, contextWindow: 200000 });
  history(f, 2);
  f.round("tail");
  const { entries } = f.boundary("tail");
  assert.equal(entries.length, 2);
  f.apply(entries.slice(0, 1));
  f.entries.find(e => e.sourceEntry.id === entries[0].targetId).messages.push({
    role: "assistant", content: text("Trailing projection note"),
  });
  const signed = { ...call("late"), thoughtSignature: "private-fixture" };
  f.assistant("late", [signed]);
  f.result("late", text("ok"));
  assert.equal(f.boundary("late", { outcome: "aborted" }), undefined);
  assert.match(await f.command("status"), /L2 cuts 1/);
  assert.equal(f.boundary("late"), undefined);
  assert.equal(f.notice(), undefined);
  await assert.rejects(f.execute(fold()), /Append-only/);
  assert.match(await f.command("status"), /L2 cuts 1/);
  const log = readFileSync(f.log, "utf8");
  assert.equal(log.match(/"event":"local_prune"/g).length, 1);
  assert.match(log, /"event":"edit_not_applied"/);
  assert.doesNotMatch(log, /private-fixture/);
});

test("#155 latest counts archive bodies once across aliases, pages, find and both recall tools", async t => {
  const f = setup(t, { RECALL: "1", GUARD_USER_SPANS: "1", KEEP_ROUNDS: "0" });
  history(f, 2);
  assert.ok(f.notice());
  const { queued: [target] } = await submit(f, fold().changes);
  const read = (target, extra = {}) => f.execute({ action: "read", target, ...extra });
  const legacy = toolCallId => f.execute({ toolCallId }, "old", "live_compact_recall");
  await read("fold:index");
  await read(target + ":catalog#L1");
  await legacy(target + ":catalog");
  await read(target, { offset: 999999 });
  assert.deepEqual((await f.execute({ action: "find", target, query: "absent" })).details.hits, []);
  assert.match(await f.command("status"), /τ=10\.0 .*miss=0/);
  const page = await read(target + "#L1-L4");
  assert.ok(!("source" in page.details));
  const once = await f.command("status");
  assert.match(once, /miss=1/);
  await read(target, { offset: 4, limit: 1 });
  await legacy(target + "#L2");
  assert.ok((await f.execute({ action: "find", target, query: "numbered" })).details.hits.length);
  assert.equal(await f.command("status"), once);
  f.hooks.before_agent_start({}, f.ctx);
  await read(target);
  assert.match(await f.command("status"), /miss=2/);

  f.ctx.getContextUsage = () => ({ tokens: 48000, contextWindow: 200000 });
  for (let i = 0; i < 4; i++) f.boundary("idle", { toolResultEntryIds: [], message: {} });
  f.ctx.getContextUsage = () => ({ tokens: 75000, contextWindow: 200000 });
  f.round("tail");
  assert.ok(f.boundary("tail").entries.length);
  await read("cut:resitem1");
  await legacy("item1#L2");
  await read("cut:item1#L3");
  assert.match(await f.command("status"), /miss=3/);
});

test("#155 an empty search or page leaves the ingress trial open and aliases settle it just once", async t => {
  const f = setup(t, { RECALL: "1" });
  const id = "item|pair";
  assert.ok(f.hooks.tool_result(event(id), f.ctx));
  await f.execute({ action: "find", target: id, query: "missing" });
  await f.execute({ toolCallId: id + "#L99999" }, "old", "live_compact_recall");
  assert.match(await f.command("status"), /offload_q=0\.1000 .*miss=0 .*reread=0/);
  await f.execute({ action: "find", target: id, query: "numbered" });
  await f.execute({ toolCallId: id + "#L1" }, "old", "live_compact_recall");
  await f.execute({ action: "read", target: "ingress:" + id + "#L2" });
  assert.match(await f.command("status"), /offload_q=0\.1818 .*miss=0 .*reread=1/);
});

test("#155 the latest source set saturates, while paper and experimental retain their baselines", () => {
  const c = new PenroSessionController(settings({}), () => {}).configure({});
  for (let i = 0; i <= 256; i++) c.recordRecall("fold:" + i, "source-" + i);
  c.recordRecall("fold:0", "source-0");
  assert.equal(c.stats.miss, 256);
  for (const [preset, count] of [["paper-v1", 2], ["experimental", 1], ["latest", 1]]) {
    c.setPreset(preset);
    c.configure({});
    c.recordRecall("fold:0", "source-0");
    c.recordRecall("fold:0", "source-0");
    assert.equal(c.policy.est.archiveMisses, count);
  }
});

const buildOutput = "build ready ok\n".repeat(1200);
function nearPressure(t, env) {
  const f = setup(t, env);
  f.ctx.model = { id: "o3", provider: "fixture", api: "openai-responses", contextWindow: 1000000,
    cost: { input: 1, cacheRead: 1, output: 1 } };
  f.ctx.settings = { compaction: { reserveTokens: 10000, modelOverrides: { "fixture/o3": { reserveTokens: 20000 } } } };
  f.usage = { tokens: 977000, contextWindow: 1000000 };
  f.ctx.getContextUsage = () => f.usage;
  f.send = (extra = {}, id = "build") => f.hooks.tool_result(event(id, buildOutput, extra), f.ctx);
  return f;
}

test("#164 guarded pressure offloads only new output and leaves the signed prefix intact", async t => {
  const f = nearPressure(t);
  history(f, 5);
  f.round("tail");
  const before = structuredClone(f.entries);
  assert.equal(f.notice(), undefined);
  const result = f.send();
  assert.match(textOf(result.content), /shadow:ingress:build/);
  assert.ok(f.usage.tokens + estimateTokens(buildOutput) > 980000);
  assert.ok(f.usage.tokens + estimateTokens(textOf(result.content)) < 980000);
  assert.match(readFileSync(f.log, "utf8"), /append-only-pressure/);
  const page = await f.execute({ action: "read", target: "ingress:build" });
  assert.ok(textOf(page.content).endsWith(buildOutput));
  assert.match(await f.command("status"), /offload_q=0\.1818 .*miss=0 .*reread=1/);
  assert.equal(f.boundary("tail"), undefined);
  assert.deepEqual(f.entries, before);
  assert.equal(f.send(), undefined);
  assert.match(await f.command("status"), /L1 offload 1/);
});

test("#164 the full preview must fit on the same auto-compacting route with fresh usage", t => {
  const f = nearPressure(t);
  f.notice();
  for (const tokens of [955000, 979900, 985000, null, -1]) {
    f.usage.tokens = tokens;
    assert.equal(f.send(), undefined, "usage=" + tokens);
  }
  f.usage.tokens = 977000;
  const config = f.ctx.settings.compaction;
  config.enabled = false;
  assert.equal(f.send(), undefined);
  config.enabled = true;
  f.ctx.model.contextWindow = 2000000;
  assert.equal(f.send(), undefined);
  f.ctx.model.contextWindow = 1000000;
  f.ctx.model.api = "azure-openai-responses";
  assert.equal(f.send(), undefined, "stale request on a different guarded route");
  f.ctx.model.api = "openai-completions";
  assert.equal(f.send(), undefined);
  f.notice();
  assert.equal(f.send(), undefined);
  // Prepared replay can be present only in the request.
  const signed = { role: "assistant", content: [{ type: "thinking", thinkingSignature: "opaque" }] };
  assert.equal(f.hooks.context({ messages: [signed] }, f.ctx), undefined);
  assert.ok(f.send({ toolName: "grep" }));
});

test("#164 guarded ingress respects presets, limits and successful top-level text requirements", async t => {
  const f = nearPressure(t);
  f.notice();
  for (const extra of [{ isError: true }, { details: { timedOut: true } }, { details: { exitCode: 1 } },
    { toolName: "read" }, { toolName: "write" }, { toolName: "custom" }, { parentToolCallId: "outer" },
    { structuredContent: {} }, { content: [...text(buildOutput), ...text("second")] },
    { content: [...text(buildOutput), { type: "image" }] }]) assert.equal(f.send(extra), undefined);
  for (const preset of ["experimental", "paper-v1"]) {
    await f.command("preset " + preset);
    assert.equal(f.send(), undefined);
  }
  await f.command("preset latest");
  assert.ok(f.send({ toolName: "find" }));
});

for (const env of [{ INGRESS_MIN_TOKENS: "4500" }, { APPEND_ONLY_GUARD: "off" }]) {
  test("#164 honors " + Object.keys(env)[0], t => {
    const f = nearPressure(t, env);
    f.notice();
    assert.equal(f.send(), undefined);
    assert.deepEqual([...shadowRecords("test", f.shadow)], []);
  });
}

test("#161 disable survives reload, preserves archives and independently gates all three layers", async t => {
  const f = setup(t, { STATUS: "0", SETTLE_SWEEP: "1" });
  const { status, widgets } = observeUi(f);
  assert.ok(f.hooks.tool_result(event("keep"), f.ctx));
  history(f, 4);
  f.round("tail");
  assert.match(f.notice(), /live_compact_notice/);
  await f.command("panel on");
  await f.command("disable");
  await f.command("freeze");
  await f.command("unfreeze");
  assert.match(await f.command("help"), /disable \| enable[\s\S]*session disabled .*freeze off[\s\S]*statusbar off$/);
  const reload = () => {
    f.hooks.session_shutdown({}, f.ctx);
    f.hooks.session_start({ reason: "resume" }, f.ctx);
  };
  reload();
  assert.match(widgets.at(-1)[0], /disabled/);
  assert.equal(loadPreferences("test", f.shadow).enabled, false);
  assert.equal(f.notice(), undefined);
  assert.equal(f.hooks.tool_result(event("skip"), f.ctx), undefined);
  assert.equal(f.boundary("tail"), undefined);
  assert.equal(f.hooks.agent_before_settle({ context: { contextEntries: f.entries }, entries: [] }, f.ctx), undefined);
  assert.ok((await f.execute({ action: "read", target: "ingress:keep" })).details.bytes);
  await assert.rejects(f.execute(fold()), /disabled/);
  assert.equal([...shadowRecords("test", f.shadow)].length, 1);
  f.ctx.sessionManager.getSessionId = () => "independent";
  assert.match(await f.command("status"), /session enabled/);
  assert.ok(f.hooks.tool_result(event("other"), f.ctx));
  f.ctx.sessionManager.getSessionId = () => "test";
  assert.match(await f.command("status"), /session disabled/);
  await f.command("freeze");
  await f.command("enable");
  reload();
  assert.match(await f.command("status"), /session enabled .*freeze on/);
  assert.equal(f.notice(), undefined);
  await f.command("unfreeze");
  assert.ok(f.hooks.tool_result(event("again"), f.ctx));
  assert.match(f.notice(), /live_compact_notice/);
  assert.ok(f.boundary("tail").entries.length);
  assert.deepEqual(status, []);
});

test("#161 disable cancels a queued fold without changing its archive or resurrecting its grant", async t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  history(f);
  assert.ok(f.notice());
  f.assistant("tool", [call("tool", toolName)]);
  const response = await f.execute(fold(), "tool");
  f.result("tool", response.content, toolName);
  await f.command("disable");
  await f.command("enable");
  assert.equal(f.boundary("tool"), undefined);
  assert.ok((await f.execute({ action: "read", target: response.details.queued[0] })).details.bytes);
  // The canceled exchange was step one. Re-enabling cannot bypass the
  // remaining backoff, and a new grant is available once it expires.
  for (let step = 1; step < 32; step++) {
    assert.equal(f.notice(), undefined);
    f.assistant("step" + step, text("ok"));
    f.boundary("step" + step, { toolResultEntryIds: [] });
  }
  assert.equal([...shadowRecords("test", f.shadow)].length, 1);
  assert.match(f.notice(), /ritem0/);
  assert.ok((await submit(f, fold().changes, "fresh")).drafts.length);
});

test("#168 a request-only signature revokes a grant, blocks L2 and clears on a fresh request", async t => {
  const f = setup(t);
  history(f, 5);
  f.round("tail");
  assert.ok(f.notice());
  const signed = { role: "assistant", content: [{ ...call("tool"), thoughtSignature: "request-only" }] };
  assert.equal(f.hooks.context({ messages: [signed] }, f.ctx), undefined);
  assert.equal(f.boundary("tail"), undefined);
  await assert.rejects(f.execute(fold()), /Append-only/);
  assert.deepEqual([...shadowRecords("test", f.shadow)], []);
  assert.ok(f.notice());
  assert.ok(f.boundary("tail").entries.length);
});

test("#161 disabled classic sessions skip L2 and memory-only controls end with the session", async t => {
  const f = setup(t, { INGRESS_OFFLOAD: "0", STAGE_FOLD: "0" });
  f.ctx.sessionManager.isPersisted = () => false;
  history(f, 4);
  f.round("tail");
  assert.match(await f.command("disable"), /disabled .*memory only/);
  assert.equal(f.boundary("tail"), undefined);
  assert.equal(loadPreferences("test", f.shadow), undefined);
  f.hooks.session_start({}, f.ctx);
  assert.match(await f.command("status"), /session enabled/);
  assert.ok(f.boundary("tail").entries.length);
});

// v0.3.4 Stage 2 regressions
const contextCall = (id, args) => ({ ...call(id, toolName), arguments: args });

function pressureSession(tokens, preset = "latest") {
  const usage = { tokens, contextWindow: 200000 };
  // The 800-token notice fixtures use the standard contract of a listed model.
  const ctx = { model: { id: "gpt-5.4" }, getContextUsage: () => usage };
  const c = new PenroSessionController({ ...settings(), preset }, () => {}).configure(ctx);
  const items = [
    { sourceId: "old", message: { role: "assistant", content: text("old work".repeat(500)) } },
    { sourceId: "user", message: { role: "user", content: "Continue" } },
  ];
  return { c, items, usage, ctx };
}

function failedFold(c, items, action, execute = false) {
  const id = "invalid" + c.steps;
  const args = { action, changes: [{ start_id: "rold" }] };
  const message = { role: "assistant", content: [contextCall(id, args)] };
  const result = { role: "toolResult", toolCallId: id, toolName, content: text("missing text"), isError: true };
  items.push({ sourceId: id, message });
  if (execute) assert.throws(() => c.queue(id, args.changes, items, {}), /Invalid fold summary/);
  items.push({ sourceId: "res" + id, message: result });
  c.observe(message, [result], undefined, id);
}

function rangeFixture(messages, options = {}, log) {
  const groups = groupsOf([
    ...messages.map((message, i) => ({ sourceId: String(i + 1).padStart(6, "0"), message })),
    { sourceId: "current", message: { role: "user", content: "Next" } },
    { sourceId: "tool", message: { role: "assistant", content: [call("tool", toolName)] } },
  ]);
  const eligible = groups.filter(g => g.complete);
  const grant = makeGrant(groups, {
    authorizedIds: eligible.map(g => g.id),
    authorizedWorkIds: eligible.filter(g => g.kind === "work").map(g => g.id),
    authorizedSummaryIds: eligible.filter(g => g.kind === "summary").map(g => g.id),
    ...options,
  }, { preset: "experimental", fidelityContract: true }, undefined, log);
  return { groups, grant };
}

test("P0-1 a short length stop cannot cancel threshold compaction over system sections or tools", t => {
  const f = setup(t);
  const system = { role: "system", content: "base" };
  f.entries.push({ sourceEntry: { id: "system" }, messages: [system] });
  f.assistant("empty", [], { stopReason: "length" });
  f.ctx.model.contextWindow = 200000;
  const check = () => f.hooks.session_before_compact({ reason: "threshold", branchEntries: [] }, f.ctx);
  assert.deepEqual(check(), { cancel: true });
  system.sections = { first: "s".repeat(4 * 100000), removed: null, second: "s".repeat(4 * 86147) };
  assert.equal(check(), undefined, "186148 tokens with nonempty content and sections");
  delete system.sections;
  system.content = text("base");
  const tool = { name: "lookup", description: "", parameters: { type: "object" } };
  system.toolsAdded = [tool];
  tool.description = "t".repeat(4 * 186168 - JSON.stringify(system.toolsAdded).length);
  assert.equal(check(), undefined, "186169 tokens with nonempty content and tools");
  system.content = text("c".repeat(4 * 62000));
  system.sections = { instructions: "s".repeat(4 * 62000) };
  tool.description = "t".repeat(4 * 62000);
  assert.equal(check(), undefined, "all three contributions are required");
});

test("P0-C retained user, custom and toolResult images prevent phantom length cancellation", t => {
  const f = setup(t);
  const system = { role: "system", content: "s".repeat(160000 * 4) };
  const message = { role: "user", content: [] };
  f.entries.push({ sourceEntry: { id: "system" }, messages: [system] },
    { sourceEntry: { id: "images" }, messages: [message] });
  f.assistant("empty", [], { stopReason: "length" });
  f.ctx.model.contextWindow = 200000;
  const check = () => f.hooks.session_before_compact({ reason: "threshold", branchEntries: [] }, f.ctx);
  const png = { type: "image", mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };
  for (const role of ["user", "custom", "toolResult"]) {
    message.role = role;
    message.content = [];
    assert.deepEqual(check(), { cancel: true }, role);
    message.content = Array(20).fill(png);
    assert.equal(check(), undefined, role);
    // The room cutoff is 162000. One image plus four text chars costs exactly 1201.
    const mixed = { role, content: [...text("abc"), { ...png, data: png.data.repeat(100) }, ...text("d")] };
    const room = n => hasRoom([{ role: "system", content: "s".repeat(n * 4) }, mixed], 200000);
    assert.equal(room(160798), true, role);
    assert.equal(room(160799), false, role);
  }
});

test("P0-C never cancels at either exact room limit, including the rounded 85% cutoff", () => {
  const room = (tokens, reserve) => hasRoom([{ role: "system", content: "s".repeat((tokens - 2621) * 4) }], 32768, reserve);
  assert.equal(room(16383), true);
  assert.equal(room(16384), false);
  assert.equal(room(27851, 0), true);
  assert.equal(room(27852, 0), false);
});

test("P0-C small-window length stop respects Pi reserve after a model switch", t => {
  const f = setup(t);
  f.user("old");
  f.entries[0].messages[0].content = "u".repeat(1500 * 4);
  f.assistant("answer", text("a".repeat(1500 * 4)));
  f.user("current");
  f.entries[2].messages[0].content = [...text("q".repeat(19000 * 4)), { type: "image", mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" }];
  f.assistant("short", [], { stopReason: "length" });
  f.ctx.model.contextWindow = 200000;
  const check = preparation => f.hooks.session_before_compact({ reason: "threshold", branchEntries: [], preparation }, f.ctx);
  assert.deepEqual(check(), { cancel: true });
  f.ctx.model = { provider: "test", id: "small", contextWindow: 32768 };
  f.ctx.getContextUsage = () => ({ tokens: 23200, contextWindow: 32768 });
  f.hooks.model_select({ model: f.ctx.model }, f.ctx);
  assert.equal(check(), undefined);
  f.ctx.settings = { compaction: { reserveTokens: 4096 } };
  assert.deepEqual(check(), { cancel: true });
  assert.equal(check({ settings: { reserveTokens: 16384 } }), undefined);
  f.ctx.settings.compaction.modelOverrides = { "test/small": { reserveTokens: 16384 } };
  assert.equal(check(), undefined);
  assert.deepEqual(check({ settings: { reserveTokens: 4096 } }), { cancel: true });
});

const MiB = 1024 * 1024;
function sizedWork(mib, tokens, prefix = "") {
  const message = { role: "assistant", content: text(prefix + "w".repeat((tokens - estimateTokens(prefix)) * 4)), metadata: "" };
  message.metadata = "m".repeat(mib * MiB - Buffer.byteLength(JSON.stringify([message])));
  return message;
}

test("P0-A a 9 MiB newest active group still protects the tail at 175949", () => {
  const { c, items } = pressureSession(175949);
  items.shift();
  items.push({ sourceId: "older", message: sizedWork(1, 104000) },
    { sourceId: "huge", message: sizedWork(9, 71947) });
  const groups = groupsOf(items);
  assert.equal(groups.reduce((sum, g) => sum + g.tokens, 0), 175949);
  assert.equal(groups.at(-1).archiveBytes, 9 * MiB);
  const d = new PolicyController(c.policy.cfg).decide(groups, c.latest);
  assert.equal(d.protectedTailStartId, "rhuge");
  assert.equal(d.protectedTokens, 71947);
  assert.equal(d.activeOlderTokens, 104000);
  assert.equal(d.removableTokens, 104000);
  assert.deepEqual(d.candidateIds, ["rolder"]);
  assert.deepEqual(d.authorizedWorkIds, ["rolder"]);
  assert.equal(d.mode, "urgent");
  const notice = c.notice(items);
  assert.match(notice, /Completed ranges: rolder \(104000 tokens, work/);
  assert.match(notice, /Protected tail: rhuge/);
  assert.deepEqual(c.grant.decision.authorizedWorkIds, ["rolder"]);
  assert.deepEqual(planFold(groups, c.grant, [{ start_id: "rolder", text: "Done" }])[0].ids, ["older"]);
});

function separatedWork(bTokens) {
  const { c, items } = pressureSession(198000);
  items.shift();
  items.unshift({ sourceId: "a", message: { role: "assistant", content: text("a".repeat(320 * 4)) } },
    { sourceId: "huge", message: sizedWork(9, 1000) },
    { sourceId: "b", message: { role: "assistant", content: text("b".repeat(bTokens * 4)) } });
  c.lastL3Step = 0;
  c.exchangeTokens = 150;
  return { c, items, groups: groupsOf(items) };
}

test("P0-B emergency relief cannot add 320-token blocks across an unarchivable gap", () => {
  const { c, items, groups } = separatedWork(320);
  assert.deepEqual(groups.slice(0, 3).map(g => g.archivable), [true, false, true]);
  assert.equal(groups[1].archiveBytes, 9 * MiB);
  const urgent = new PolicyController(c.policy.cfg).decide(groups, c.latest);
  assert.equal(urgent.removableTokens, 320);
  assert.deepEqual(urgent.authorizedWorkIds, ["ra"]);
  const ids = ["ra", "rb"];
  const decision = { authorizedIds: ids, authorizedWorkIds: ids, authorizedSummaryIds: [] };
  const grant = makeGrant(groups, decision, c.tier);
  assert.deepEqual(grant.decision.order.work, ["ra", "rhuge", "rb"]);
  assert.match(deletionBoundaryError({ ...decision, order: grant.decision.order }, ids), /work skips rhuge after ra/);
  const one = grant.ranges[0];
  const saving = one.tokens - Math.max(one.minimum, c.policy.est.expectedSummaryOut(one.tokens));
  assert.equal(2 * saving - c.exchangeTokens, 382);
  assert.ok(saving - c.exchangeTokens < 256);
  assert.equal(c.notice(items), undefined);
  assert.equal(c.grant, undefined);
  assert.equal(grant.decision.authorizedWorkIds.length, 1);
  assert.throws(() => planFold(groups, grant, ids.map(start_id => ({ start_id, text: "a" }))), /unauthorized/);
});

test("P0-B emergency relief selects the profitable side after an oversized barrier", () => {
  const { c, items, groups } = separatedWork(1000);
  const notice = c.notice(items);
  assert.match(notice, /Completed ranges: rb \(1000 tokens, work/);
  assert.doesNotMatch(notice, /ra \(|rhuge/);
  assert.equal(c.grant.bypass, true);
  assert.deepEqual(c.grant.decision.authorizedWorkIds, ["rb"]);
  assert.deepEqual(planFold(groups, c.grant, [{ start_id: "rb", text: "Done" }])[0].ids, ["b"]);
});

test("P0-A / P0-B emergency relaxation keeps active recency across an interior barrier", () => {
  const { c, items } = separatedWork(1000);
  items.unshift(items.pop());
  items.push({ sourceId: "tail", message: { role: "assistant", content: text("latest") } });
  const groups = groupsOf(items);
  const d = new PolicyController(c.policy.cfg).decide(groups, c.latest);
  assert.ok(d.urgent && d.emergencyTailRelaxed);
  assert.deepEqual(d.inventory.activeWorkNodes.map(g => g.id), ["ra", "rhuge", "rb", "rtail"]);
  assert.equal(d.protectedTailStartId, "rtail");
  assert.equal(d.removableTokens, 1000);
  assert.deepEqual(d.authorizedWorkIds, ["rb"]);
  assert.match(c.notice(items), /Protected tail: rtail/);
  assert.deepEqual(c.grant.decision.authorizedWorkIds, ["rb"]);
  assert.deepEqual(planFold(groups, c.grant, [{ start_id: "rb", text: "Done" }])[0].ids, ["b"]);
});

const workItem = (sourceId, tokens) => ({
  sourceId, message: { role: "assistant", content: text("w".repeat(tokens * 4)) },
});

test("empty changes explain the count and a missing grant offers no retry", () => {
  const { c, items } = pressureSession(120000);
  for (const changes of [[], undefined]) {
    assert.throws(() => planFold([], undefined, changes), {
      message: "Expected 1–4 changes (got 0; pass 1–4 non-overlapping listed entries).",
    });
  }
  items.push({ sourceId: "call", message: { role: "assistant", content: [contextCall("call", fold("rold"))] } });
  assert.throws(() => c.queue("call", fold("rold").changes, items, {}), {
    message: "No current fold notice (grant expired, already used, or paused for this turn; wait for a new <live_compact_notice> and continue the task normally).",
  });
});

test("routine notice states its limit and a second oversized batch pauses the turn", () => {
  const { c, items } = pressureSession(120000);
  items[0] = workItem("old", 16000);
  c.policy.updateConfig({ ...c.policy.cfg, rentCost: () => 1e9 });
  const changes = Array(5).fill({ start_id: "rold", text: null });
  const count = "Expected 1–4 changes (got 5; submit at most 4 listed entries in this call and leave remaining entries for a later notice).";
  for (const [id, status] of [
    ["first", " (1 retry left on next step; a second rejection pauses stage fold for this turn.)"],
    ["second", " (0 retries left; stage fold is now paused for this turn—continue the task normally.)"],
  ]) {
    assert.match(c.notice(items), /Submit 1–4 changes in one call\./);
    const message = { role: "assistant", content: [contextCall(id, { action: "fold", changes })] };
    items.push({ sourceId: id, message });
    assert.throws(() => c.queue(id, changes, items, {}), { message: count + status });
    const result = { role: "toolResult", toolCallId: id, toolName, content: text(count + status), isError: true };
    items.push({ sourceId: "res" + id, message: result });
    c.observe(message, [result], undefined, id);
  }
  assert.equal(c.strikes, 2);
  assert.throws(() => c.queue("third", changes, items, {}), { message: PAUSED });
});

test("urgent notice states its limit and rejected savings show exact costs and backoff", () => {
  const backoff = " (1 retry left on other listed entries; this range is backed off for 32 steps.)";
  for (const [length, reason] of [
    [4200, "Insufficient net saving for rold: removed 1000 tok - summary 1104 tok (overhead 54 tok) = -104 tok < required 256 tok; keep summary text <= 690 tok or pass text:null to delete."],
    [2400, "Insufficient net saving after maintenance exchange: gross saving 346 tok - call+receipt 654 tok = -308 tok < required 1 tok; shorten summary text by >= 309 tok (or fold a larger listed entry)."],
  ]) {
    const { c, items } = pressureSession(198000);
    items[0] = workItem("old", 1000);
    assert.match(c.notice(items), /Submit 1–8 changes in one call\./);
    const changes = [{ start_id: "rold", text: "y".repeat(length) }];
    items.push({ sourceId: "call", message: { role: "assistant", content: [contextCall("call", { action: "fold", changes })] } });
    assert.throws(() => c.queue("call", changes, items, {}), { message: reason + backoff });
    assert.equal(c.failedRanges.size, 1);
  }
});

test("P0-B at 172800 the 1840-token offer before a barrier cannot stop relaxation at B", () => {
  const { c, items } = pressureSession(172800);
  c.lastL3Step = 0;
  c.exchangeTokens = 1700;
  items.splice(0, 1, workItem("A", 2000), { sourceId: "huge", message: sizedWork(9, 1000) });
  items.push(workItem("B", 1000), workItem("C", 5000), workItem("tail", 100));
  const groups = groupsOf(items);
  assert.equal(planUrgentWork(groups, [groups[0], groups[3]], c.policy.est).relief, 1840);
  assert.match(c.notice(items), /Completed ranges: rB\.\.rC \(6000 tokens, work/);
  assert.equal(c.grant.bypass, true);
  assert.equal(c.grant.relief, 5520);
  assert.equal(c.grant.decision.protectedTailStartId, "rtail");
  assert.deepEqual(c.grant.decision.authorizedWorkIds, ["rB", "rC"]);
  assert.deepEqual(planFold(groups, c.grant, [{ start_id: "rB", end_id: "rC", text: "Done" }])[0].ids, ["B", "C"]);
});

test("P1 at 172800 eight 300-token bash pairs split by successful finds cannot stop active relaxation", () => {
  const { c, items } = pressureSession(172800);
  items.shift();
  for (let i = 0; i < 8; i++) {
    const id = "bash" + i, find = "find" + i;
    const command = call(id);
    const remaining = 300 - estimateTokens(JSON.stringify(command));
    items.push({ sourceId: id, message: { role: "assistant", content: [command] } },
      { sourceId: "res" + id, message: { role: "toolResult", toolName: "bash", toolCallId: id,
        content: text("w".repeat(remaining * 4)), isError: false } },
      { sourceId: find, message: { role: "assistant", content: [contextCall(find, { action: "find", queries: ["old"] })] } },
      { sourceId: "res" + find, message: { role: "toolResult", toolName, toolCallId: find, content: text("matches"), isError: false } });
  }
  items.push(workItem("eligible", 5000), workItem("tail", 100));
  const groups = groupsOf(items);
  const fragments = groups.filter(g => g.id.startsWith("rbash"));
  assert.deepEqual(fragments.map(g => g.tokens), Array(8).fill(300));
  assert.equal(groups.filter(g => g.complete && g.maintenance).length, 8);
  assert.equal(planUrgentWork(groups, fragments, c.policy.est).relief, 0);
  assert.match(c.notice(items), /Completed ranges: religible \(5000 tokens, work/);
  assert.equal(c.grant.relief, 4600);
  assert.deepEqual(c.grant.decision.authorizedWorkIds, ["religible"]);
  assert.equal(c.grant.decision.protectedTailStartId, "rtail");
  assert.deepEqual(planFold(groups, c.grant, [{ start_id: "religible", text: "Done" }])[0].ids, ["eligible"]);
});

function summaryItem(sourceId, tokens) {
  const marker = summary(sourceId, 0)[0].text;
  return { sourceId, message: { role: "assistant", content: text(marker.padStart(tokens * 4, "s")) } };
}

function summaryPair(barrier) {
  if (!barrier) return [summaryItem("aaa", 1100), summaryItem("bbb", 1100)];
  const huge = summaryItem("bad", 2200);
  huge.message.metadata = "";
  huge.message.metadata = "m".repeat(9 * MiB - Buffer.byteLength(JSON.stringify([huge.message])));
  return [summaryItem("aaa", 2200), huge, summaryItem("bbb", 2200)];
}

function postFoldSession(exchangeTokens = 1700) {
  const session = pressureSession(172800);
  session.items.shift();
  session.c.lastL3Step = 0;
  session.c.exchangeTokens = exchangeTokens;
  return session;
}

function assertGrantBlocks(groups, grant, blocks) {
  const ids = blocks.flat();
  assert.deepEqual([...grant.spans.keys()], ids);
  assert.deepEqual(grant.decision.authorizedWorkIds, ids.filter(id => id.startsWith("r")));
  assert.deepEqual(grant.decision.authorizedSummaryIds, ids.filter(id => id.startsWith("x")));
  assert.deepEqual([...grant.blocks.values()], blocks.flatMap((ids, i) => ids.map(() => i)));
  const plans = planFold(groups, grant, blocks.map(ids => ({ start_id: ids[0], end_id: ids.at(-1), text: "a" })));
  assert.deepEqual(plans.map(plan => plan.groupIds), blocks);
  assert.deepEqual(plans.map(plan => plan.observation.summaryTokens), grant.ranges.map(r => r.minimum));
  assert.deepEqual(foldDrafts(plans, groups).map(draft => draft.targetId), ids.map(id => id.slice(1)));
}

test("P0-B equal two-archive covers choose 1960 relief over 1931 at a 1956 minimum", () => {
  const { c, items } = postFoldSession(1700);
  items.push(...[1000, 810, 320].map((tokens, i) => ({ sourceId: "ABC"[i], message: sizedWork(3, tokens) })),
    workItem("tail", 100));
  const groups = groupsOf(items);
  assert.equal(planUrgentWork(groups, groups.slice(1, 4), c.policy.est).relief, 1960);
  assert.ok(c.notice(items));
  assert.equal(c.grant.relief, 1960);
  assertGrantBlocks(groups, c.grant, [["rA"], ["rB", "rC"]]);
});

function cjkWork(sourceId, tokens, k) {
  const prefix = "汉".repeat(k);
  return { sourceId, message: { role: "assistant", content: text(prefix + "w".repeat((tokens - estimateTokens(prefix)) * 4)) } };
}

// Six independent turns leave a tight budget for the first run. Verify both
// the urgent offer and the executable grant before any active work is taken.
function assertTightNotice(t, run, runBlocks, { active, cueLength, relief, noticeTokens }) {
  const completed = [...run], blocks = [...runBlocks];
  for (let i = 0; i < 6; i++) {
    completed.push({ sourceId: "bbbb000" + i, message: { role: "user", content: "Next" } },
      cjkWork("cccc000" + i, 320, cueLength));
    blocks.push(["rcccc000" + i]);
  }
  return assertCompletedNotice(t, completed, blocks, { active, relief, noticeTokens });
}

function assertCompletedNotice(t, completed, blocks, { active, relief, noticeTokens }) {
  const { c, items } = postFoldSession(3200);
  items[0].sourceId = "dddd0000";
  items.unshift(...completed);
  if (active) items.push(workItem("ffff0000", 5000));
  items.push(workItem("eeee0000", 100));
  const groups = groupsOf(items);
  const work = groups.slice(0, completed.length).filter(g => g.kind === "work");
  const decide = t.mock.method(c.policy, "decide");
  const notice = c.notice(items);
  const { arguments: args, result } = decide.mock.calls[0];
  assert.equal(args[1], 172800);
  assert.equal(args[2].minimumRelief, 3456);
  assert.equal(result.emergencyTailRelaxed, false);
  assert.equal(result.protectedTailStartId, active ? "rffff0000" : "reeee0000");
  assert.ok(!result.authorizedIds.includes("rffff0000"));
  assert.equal(planUrgentWork(groups, work, c.policy.est).relief, relief);
  assert.equal(estimateTokens(notice), noticeTokens);
  assert.equal(c.grant.relief, relief);
  assertGrantBlocks(groups, c.grant, typeof blocks === "function" ? blocks(c.grant) : blocks);
  if (active) assert.throws(() => planFold(groups, c.grant, [{ start_id: "rffff0000", text: "a" }]), /unauthorized/);
  return { work, notice, grant: c.grant, groups, est: c.policy.est };
}

for (const active of [false, true]) {
  test("P0-B1 equal entry costs retain the suffix with a smaller directory, active=" + active, t => {
    const completed = ["w", "w", "w\n".repeat(993)].map((body, i) => ({
      sourceId: "aaaa000" + (i + 1), message: { role: "assistant", content: text(body) },
    }));
    completed.push({ sourceId: "bbbb0000", message: { role: "user", content: "Next" } }, workItem("cccc0000", 3280));
    const { grant, notice, work } = assertCompletedNotice(t, completed, [["raaaa0002", "raaaa0003"], ["rcccc0000"]],
      { active, relief: 3461, noticeTokens: 168 });
    assert.deepEqual(work.map(g => g.tokens), [1, 1, 497, 3280]);
    assert.match(notice, /raaaa0002\.\.raaaa0003 \(498 tokens, work: w\)/);
    assert.equal(grant.ranges[0].minimum, 55);
    const target = "fold:00000000-0000-0000-0000-000000000000";
    const index = directory(work.slice(0, 3).flatMap(g => g.messages), target).text;
    assert.equal(estimateTokens("a\n[shadow:" + target + "]\n" + index), 73);
    for (const entry of ["raaaa0001..raaaa0003 (499 tokens, work: w)", "raaaa0002..raaaa0003 (498 tokens, work: w)"]) {
      assert.equal(tokenQuarters(entry), 42);
    }
  });

  for (const [k, noticeTokens] of [[14, 799], [15, 800]]) {
    test("P0-B2 trailing prefix fits " + noticeTokens + " tokens, active=" + active, t => {
      const completed = [], blocks = [];
      for (let i = 0; i < 6; i++) {
        completed.push(cjkWork("cccc000" + i, 320, 64), { sourceId: "bbbb000" + i, message: { role: "user", content: "Next" } });
        blocks.push(["rcccc000" + i]);
      }
      completed.push(cjkWork("aaaa0001", 2099, k), cjkWork("aaaa0002", 100, k));
      blocks.push(["raaaa0001"]);
      const { notice } = assertCompletedNotice(t, completed, blocks, { active, relief: 3527, noticeTokens });
      assert.match(notice, /raaaa0001 \(2099 tokens/);
      assert.doesNotMatch(notice, /raaaa0002/);
    });
  }

  test("P0-B retain the 778-token A..B / C partition " + (active ? "before relaxing the active tail" : "at 3456 required relief"), t => {
    const completed = [
      { sourceId: "aaaa0001", message: sizedWork(3, 1000) },
      { sourceId: "aaaa0002", message: sizedWork(3, 810, "汉".repeat(64)) },
      { sourceId: "aaaa0003", message: sizedWork(3, 320) },
    ];
    const blocks = [["raaaa0001", "raaaa0002"], ["raaaa0003"]];
    const { work } = assertTightNotice(t, completed, blocks, { active, cueLength: 60, relief: 3527, noticeTokens: 778 });
    assert.deepEqual(work.slice(0, 3).map(g => g.archiveBytes), Array(3).fill(3 * MiB));
    assert.deepEqual(work.map(g => g.tokens), [1000, 810, 320, ...Array(6).fill(320)]);
  });

  for (const [k, noticeTokens, fullTokens] of [[14, 799, 801], [15, 800, 803]]) {
    test("P0-B equal-title singleton fits " + noticeTokens + " tokens, active=" + active, t => {
      const completed = [cjkWork("aaaa0001", 100, k), cjkWork("aaaa0002", 2099, k)];
      const { work, notice } = assertTightNotice(t, completed, [["raaaa0002"]],
        { active, cueLength: 64, relief: 3527, noticeTokens });
      assert.deepEqual(work.map(g => g.tokens), [100, 2099, ...Array(6).fill(320)]);
      assert.match(notice, /Completed ranges: raaaa0002 \(2099 tokens/);
      const untrimmed = notice.replace("raaaa0002 (2099", "raaaa0001..raaaa0002 (2199");
      assert.equal(estimateTokens(untrimmed), fullTokens);
    });
  }
}

test("P0-B 97 groups retain A / B..C with 94 tiny groups before the costly C cue", t => {
  const tiny = Array.from({ length: 94 }, (_, i) => ({
    sourceId: i.toString(16).padStart(8, "0"), message: { role: "assistant", content: text("ok") },
  }));
  const completed = [
    { sourceId: "aaaa0001", message: sizedWork(3, 1000) },
    { sourceId: "aaaa0002", message: sizedWork(3, 810) },
    ...tiny,
    { sourceId: "aaaa0003", message: sizedWork(3, 320, "汉".repeat(64)) },
  ];
  const blocks = [["raaaa0001"], ["raaaa0002", ...tiny.map(item => "r" + item.sourceId), "raaaa0003"]];
  const { work } = assertTightNotice(t, completed, blocks, { active: true, cueLength: 60, relief: 3642, noticeTokens: 778 });
  assert.deepEqual([work[0], work[1], work[96]].map(g => g.archiveBytes), Array(3).fill(3 * MiB));
});

test("P0-B2 a standalone interior can win but cannot skip either neighbor when joining turns", () => {
  // Only the middle pair fits a single directory span with 498 tokens.
  const run = ["w", "w", "w\n".repeat(993), "w\n".repeat(4)].map((body, i) => ({
    sourceId: "aaaa000" + i, message: { role: "assistant", content: text(body) },
  }));
  const ids = run.map(item => "r" + item.sourceId);
  for (const around of [false, true]) {
    const { c, items } = postFoldSession(150);
    const user = sourceId => ({ sourceId, message: { role: "user", content: "Next" } });
    items.unshift(...(around ? [workItem("left", 1000), user("first"), ...run, user("last"), workItem("right", 1000)] : run));
    items.push(workItem("tail", 100));
    assert.ok(c.notice(items));
    assert.equal(c.grant.relief, around ? 2267 : 443);
    assertGrantBlocks(groupsOf(items), c.grant, around ? [["rleft"], ids, ["rright"]] : [ids.slice(1, 3)]);
  }
});

function interiorLogs(lengths = [1, 1, 27, ...Array(20).fill(46), 1, 1]) {
  return lengths.map((n, i) => ({
    sourceId: i.toString(16).padStart(8, "0"), message: { role: "assistant", content: text("w\n".repeat(n)) },
  }));
}

for (const cached of [true, false]) {
  test("P0-B 25-group interior plus summaries preserves the active tail, cached=" + cached, t => {
    const { c, items } = postFoldSession(3200);
    if (!cached) c.policy.cfg.planUrgentWork = (groups, work, est, summaries, tier) =>
      planUrgentWork(groups, work, est, summaries, tier);
    const logs = interiorLogs();
    items[0].sourceId = "dddd0000";
    items.unshift(summaryItem("aaaa0001", 2534), summaryItem("aaaa0002", 2534), ...logs);
    items.push(workItem("ffff0000", 5000), workItem("eeee0000", 100));
    const decide = t.mock.method(c.policy, "decide");
    const notice = c.notice(items);
    const { arguments: args, result } = decide.mock.calls[0];
    assert.equal(args[2].minimumRelief, 3456);
    assert.equal(result.emergencyTailRelaxed, false);
    assert.equal(result.protectedTailStartId, "rffff0000");
    assert.equal(c.grant.decision.protectedTailStartId, "rffff0000");
    assert.equal(c.grant.relief, 3460);
    assert.equal(estimateTokens(notice), 237);
    assert.match(notice, /r00000002\.\.r00000016 /);
    assert.equal(c.grant.spans.size, 23);
    assertGrantBlocks(groupsOf(items), c.grant, [["xaaaa0001", "xaaaa0002"], logs.slice(2, -2).map(x => "r" + x.sourceId)]);
  });

  test("P0-B 25-group standalone interior clears a 410-token minimum, cached=" + cached, t => {
    const { c, items } = postFoldSession(154);
    if (!cached) c.policy.cfg.planUrgentWork = (groups, work, est, summaries, tier) =>
      planUrgentWork(groups, work, est, summaries, tier);
    const logs = interiorLogs();
    items[0].sourceId = "dddd0000";
    items.unshift(...logs);
    items.push(workItem("eeee0000", 100));
    const decide = t.mock.method(c.policy, "decide");
    const notice = c.notice(items);
    assert.equal(decide.mock.calls[0].arguments[2].minimumRelief, 410);
    assert.match(notice, /r00000002\.\.r00000016 /);
    assert.equal(c.grant.relief, 419);
    assertGrantBlocks(groupsOf(items), c.grant, [logs.slice(2, -2).map(x => "r" + x.sourceId)]);
  });
}

test("single archive trims both tiny edges at 96 groups and just beyond the exact bound", () => {
  for (const n of [96, 97]) {
    const { c, items } = postFoldSession(50);
    // The middle n-4 groups occupy 2000 or 1999 span tokens. Even one
    // extra seven-token group costs another directory entry.
    const middle = n - 4;
    const lengths = [1, 1, Math.floor((2000 - 5 * middle) / 2) - 8 * (middle - 1),
      ...Array(middle - 1).fill(8), 1, 1];
    const logs = interiorLogs(lengths);
    items.unshift(...logs);
    items.push(workItem("eeee0000", 100));
    assert.ok(c.notice(items));
    assertGrantBlocks(groupsOf(items), c.grant, [logs.slice(2, -2).map(x => "r" + x.sourceId)]);
  }
});

function splitFixture(n) {
  const tiny = n - 6;
  const weights = [100, 100, 1700 - Math.floor(tiny / 2), ...Array(tiny).fill(1),
    1700 - Math.ceil(tiny / 2), 100, 100];
  return weights.map((tokens, i) => {
    // Whitespace keeps every cue identical, even for one-token groups.
    const body = n === 6 ? "w".repeat(tokens * 4) : "w" + " ".repeat(tokens * 4 - 1);
    const message = i === 0 || i === n - 1 ? sizedWork(4, tokens, body) : { role: "assistant", content: text(body) };
    return { sourceId: i.toString(16).padStart(8, "0"), message };
  });
}

for (const n of [6, 96, 97, 200, 500]) {
  for (const active of [false, true]) {
    test(`P0-B3 profitable interior split across ${n} groups, active=${active}`, t => {
      const completed = splitFixture(n);
      const ids = completed.map(item => "r" + item.sourceId);
      const { groups, work, est } = assertCompletedNotice(t, completed, grant => {
        assert.equal(grant.ranges.length, 2);
        const cut = [...grant.blocks.values()].indexOf(1);
        if (n === 6) assert.equal(cut, 3);
        for (const part of [completed.slice(0, cut), completed.slice(cut)]) {
          const bytes = Buffer.byteLength(JSON.stringify(part.map(item => item.message)));
          if (n === 6) assert.equal(bytes, 4201622);
          assert.ok(bytes <= 8 * MiB);
        }
        return [ids.slice(0, cut), ids.slice(cut)];
      }, { active, relief: 3496, noticeTokens: n === 6 ? 187 : 156 });
      assert.deepEqual([work[0].archiveBytes, work.at(-1).archiveBytes], [4 * MiB, 4 * MiB]);
      if (active) {
        const samples = [];
        for (let i = 0; i < 5; i++) {
          const start = performance.now();
          const offer = planUrgentWork(groups, work, est);
          samples.push(performance.now() - start);
          assert.equal(offer.relief, 3496);
        }
        const median = samples.sort((a, b) => a - b)[2];
        t.diagnostic(`${n} groups planned in ${median.toFixed(2)} ms median`);
        assert.ok(median < 25, "expected <25 ms, got " + median);
      }
    });
  }
}

test("P1 emergency expansion prices an unchanged completed run once across 101 offers", t => {
  const samples = [];
  for (let i = 0; i < 3; i++) {
    const { c, items } = postFoldSession(30000);
    items.unshift({ sourceId: "done", message: { role: "assistant", content: text("w\n".repeat(60000)) } });
    items.push(...Array.from({ length: 100 }, (_, j) => workItem("active" + j, 1)), workItem("tail", 100));
    const offer = t.mock.method(c.policy.cfg, "planUrgentWork");
    const price = t.mock.method(c.policy.est, "expectedSummaryOut");
    const start = performance.now();
    assert.equal(c.notice(items), undefined);
    samples.push(performance.now() - start);
    assert.equal(offer.mock.callCount(), 101);
    assert.ok(offer.mock.calls.every(call => call.result.relief === 27600));
    // Once for policy rent and once for the actual full-range checkpoint.
    assert.equal(price.mock.calls.filter(call => call.arguments[0] === 30000).length, 2);
  }
  const median = samples.sort((a, b) => a - b)[1];
  t.diagnostic(`101 offers in ${median.toFixed(2)} ms median per notice`);
  assert.ok(median < 100, "expected <100 ms, got " + median);
});

test("P1 growing work and mixed summary offers match fresh planning at every protected boundary", () => {
  const { c, items } = postFoldSession(3200);
  items.unshift(...summaryPair(false), workItem("done", 600));
  items.push(...Array.from({ length: 28 }, (_, j) => workItem("active" + j, 24)),
    workItem("profitable", 5000), workItem("tail", 100));
  let mixed = 0;
  c.policy.cfg.planUrgentWork = (groups, work, est, summaries, tier, memo) => {
    const cached = planUrgentWork(groups, work, est, summaries, tier, memo);
    assert.deepEqual(cached, planUrgentWork(groups, work, est, summaries, tier));
    if (work.length && summaries.length) mixed++;
    return cached;
  };
  assert.ok(c.notice(items));
  assert.ok(mixed > 1);
  assert.equal(c.grant.decision.protectedTailStartId, "rtail");
});

test("cached interior windows respect a shorter offer and subsequent expansion", () => {
  const { c, items } = postFoldSession();
  items.push(...Array.from({ length: 98 }, (_, i) => workItem("active" + i, 500)));
  const groups = groupsOf(items), memo = { runs: new Map(), views: new Map() };
  for (const end of [2, 48, 96, 25, 3, 70, 96, 97, 70]) {
    const work = groups.slice(1, end + 1);
    const cached = planUrgentWork(groups, work, c.policy.est, [], c.tier, memo);
    assert.deepEqual(cached, planUrgentWork(groups, work, c.policy.est, [], c.tier));
    assert.deepEqual(cached.work, work);
  }
});

test("single archive prices all 4656 distinct intervals through 96 groups", () => {
  // Every group is profitable alone. Prefix sums have unique differences:
  // length fixes the 10000s component and the remainder identifies start.
  const logs = Array.from({ length: 96 }, (_, i) => workItem(i.toString(16).padStart(8, "0"), 10000 + i));
  const groups = groupsOf(logs);
  const expected = new Set();
  for (let start = 0; start < groups.length; start++) {
    let tokens = 0;
    for (let end = start; end < groups.length; end++) expected.add(tokens += groups[end].tokens);
  }
  assert.equal(expected.size, 4656);
  const est = { expectedSummaryOut(tokens) {
    assert.ok(expected.delete(tokens), "unexpected or repeated interval with " + tokens + " tokens");
    return 0;
  } };
  planUrgentWork(groups, groups, est);
  assert.equal(expected.size, 0);
});

test("P1 plan 96 adjacent log groups in one archive", t => {
  const { c, items } = postFoldSession();
  items.unshift(...Array.from({ length: 96 }, (_, i) => ({
    sourceId: i.toString(16).padStart(8, "0"), message: { role: "assistant", content: text("logdata\n".repeat(750)) },
  })));
  items.push(workItem("eeee0000", 100));
  const start = performance.now();
  const notice = c.notice(items);
  const elapsed = performance.now() - start;
  const groups = groupsOf(items), work = groups.slice(0, 96);
  const samples = [];
  for (let i = 0; i < 7; i++) {
    const start = performance.now();
    const offer = planUrgentWork(groups, work, c.policy.est);
    samples.push(performance.now() - start);
    assert.equal(offer.relief, 139500);
  }
  const median = samples.sort((a, b) => a - b)[3];
  t.diagnostic(`96 groups: single-archive plan ${median.toFixed(2)} ms median, notice ${elapsed.toFixed(2)} ms`);
  assert.ok(median < 25, "expected <25 ms, got " + median);
  assert.ok(notice);
  assert.equal(c.grant.ranges.length, 1);
  assert.equal(c.grant.spans.size, 96);
  assert.equal(c.grant.relief, 139500);
  assert.ok(elapsed < 150, `expected <150 ms, got ${elapsed.toFixed(2)} ms`);
});

test("P1 two-archive log planning has no cliff between 96 and 97 groups", t => {
  const log = "logdata\n".repeat(750);
  const times = [];
  for (const n of [96, 97]) {
    const { c, items } = postFoldSession();
    items.unshift(...Array.from({ length: n }, (_, i) => ({
      sourceId: i.toString(16).padStart(8, "0"),
      message: i === 0 || i === n - 1 ? sizedWork(4, 1500, log) : { role: "assistant", content: text(log) },
    })));
    items.push(workItem("eeee0000", 100));
    const groups = groupsOf(items);
    const work = groups.slice(0, n);
    assert.equal(work[0].archiveBytes, 4 * MiB);
    assert.equal(work.at(-1).archiveBytes, 4 * MiB);
    const samples = [];
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      const offer = planUrgentWork(groups, work, c.policy.est);
      samples.push(performance.now() - start);
      assert.equal(offer.work.length, n);
    }
    const median = samples.sort((a, b) => a - b)[1];
    times.push(median);
    const start = performance.now();
    const notice = c.notice(items);
    const elapsed = performance.now() - start;
    t.diagnostic(`${n} groups: plan ${median.toFixed(2)} ms median, notice ${elapsed.toFixed(2)} ms`);
    assert.ok(notice);
    assert.equal(c.grant.ranges.length, 2);
    assert.equal(c.grant.spans.size, n);
  }
  assert.ok(Math.max(...times) < 25, "expected both plans under 25 ms: " + times);
  // Allow a small absolute margin for timer noise on sub-millisecond plans.
  assert.ok(Math.max(...times) < 3 * Math.min(...times) + 2, "planning cliff: " + times);
});

test("P0-B trim a leading CJK cue to fit 2516 relief in the notice at a 2456 minimum", () => {
  const { c, items } = postFoldSession(2200);
  const cjk = (sourceId, tokens) => ({ sourceId, message: { role: "assistant",
    content: text("汉".repeat(64) + "w".repeat((tokens - 96) * 4)) } });
  const turns = [cjk("A", 100), workItem("B", 1000)];
  const blocks = [["rB"]];
  for (let i = 0; i < 6; i++) {
    turns.push({ sourceId: "u" + i, message: { role: "user", content: "Next" } }, cjk("w" + i, 320));
    blocks.push(["rw" + i]);
  }
  items.unshift(...turns);
  items.push(workItem("tail", 100));
  const groups = groupsOf(items);
  const work = groups.filter(g => g.kind === "work").slice(0, -1);
  assert.deepEqual(work.map(g => g.tokens), [100, 1000, ...Array(6).fill(320)]);
  assert.equal(planUrgentWork(groups, work, c.policy.est).relief, 2516);
  const notice = c.notice(items);
  assert.match(notice, /Completed ranges: rB /);
  assert.equal(estimateTokens(notice), 769);
  assert.equal(c.grant.relief, 2516);
  assertGrantBlocks(groups, c.grant, blocks);

  // Keeping an earlier turn makes A an interior group. Skipping it would
  // falsely offer 2782 relief by combining rprev with the trimmed suffix.
  const { c: earlier } = postFoldSession(2200);
  items.unshift(workItem("prev", 320), { sourceId: "before", message: { role: "user", content: "Next" } });
  assert.ok(earlier.notice(items));
  assert.equal(earlier.grant.relief, 2608);
  assertGrantBlocks(groupsOf(items), earlier.grant, [["rprev"], ["rA", "rB"], ...blocks.slice(1, -1)]);
});

for (const barrier of [false, true]) {
  test("P0-B trim a leading archive group to fit 5516 relief in eight blocks at a 5356 minimum" +
      (barrier ? " beside a 9 MiB summary barrier" : ""), () => {
    const { c, items } = postFoldSession(5100);
    const turns = [320, 500, 500].map((tokens, i) => ({ sourceId: "ABC"[i], message: sizedWork(3, tokens) }));
    const blocks = [["rB", "rC"]];
    for (let i = 0; i < 6; i++) {
      turns.push({ sourceId: "u" + i, message: { role: "user", content: "Next" } }, workItem("w" + i, 600));
      blocks.push(["rw" + i]);
    }
    turns.push(...summaryPair(barrier));
    blocks.push(barrier ? ["xaaa"] : ["xaaa", "xbbb"]);
    items.unshift(...turns);
    items.push(workItem("tail", 100));
    const groups = groupsOf(items);
    if (barrier) assert.equal(groups.find(g => g.id === "xbad").archiveBytes, 9 * MiB);
    const notice = c.notice(items);
    assert.match(notice, /Completed ranges: rB\.\.rC /);
    assert.ok(estimateTokens(notice) <= 800);
    assert.equal(c.grant.relief, 5516);
    assertGrantBlocks(groups, c.grant, blocks);
  });
}

test("P0-B an exact 8 MiB singleton splits equal-length partitions by executable relief", () => {
  const { c, items } = postFoldSession();
  items.push(workItem("A", 2000), { sourceId: "B", message: sizedWork(8, 50) },
    workItem("C", 5000), workItem("tail", 100));
  const groups = groupsOf(items);
  assert.equal(groups[2].archiveBytes, 8 * MiB);
  assert.equal(groups[2].archivable, true);
  assert.equal(planUrgentWork(groups, groups.slice(1, 3), c.policy.est).relief, 1840);
  assert.match(c.notice(items), /Completed ranges: rC \(5000 tokens, work/);
  assert.equal(c.grant.relief, 4600);
  assert.deepEqual(c.grant.decision.authorizedWorkIds, ["rC"]);
  assert.deepEqual(planFold(groups, c.grant, [{ start_id: "rC", text: "Done" }])[0].ids, ["C"]);
});

test("P0-B partition scoring cannot add savings across a skipped group", () => {
  const { c, items } = postFoldSession();
  const spec = [[5, 1000], [2, 320], [2, 1], [5, 1], [2, 1000]];
  items.push(...spec.map(([mib, tokens], i) => ({ sourceId: String(i), message: sizedWork(mib, tokens) })),
    workItem("tail", 100));
  const groups = groupsOf(items);
  const offer = planUrgentWork(groups, groups.slice(1, -1), c.policy.est);
  // The locally cheaper 0..1 and 3..4 cannot execute together across 2.
  assert.equal(offer.relief, 2108);
  assert.ok(c.notice(items));
  assert.equal(c.grant.relief, 2108);
  assert.deepEqual([...c.grant.blocks.values()], [0, 1, 1, 2, 2]);
  assert.equal(planFold(groups, c.grant, [
    { start_id: "r0", text: "a" }, { start_id: "r1", end_id: "r2", text: "a" },
    { start_id: "r3", end_id: "r4", text: "a" },
  ]).length, 3);
});

test("P0-B the 800-token notice keeps six consecutive CJK blocks and the profitable last block", () => {
  const { c, items } = postFoldSession();
  for (let i = 0; i < 7; i++) {
    const id = "find" + i;
    items.push({ sourceId: "w" + i, message: { role: "assistant", content: text("汉".repeat(64) + "w".repeat(896)) } },
      { sourceId: id, message: { role: "assistant", content: [contextCall(id, { action: "find", queries: ["old"] })] } },
      { sourceId: "res" + id, message: { role: "toolResult", toolName, toolCallId: id, content: text("matches"), isError: false } });
  }
  items.push(workItem("eligible", 5000), workItem("tail", 100));
  const groups = groupsOf(items);
  const work = groups.filter(g => g.kind === "work" && !g.maintenance);
  assert.deepEqual(work.map(g => g.tokens), [...Array(7).fill(320), 5000, 100]);
  assert.equal(planUrgentWork(groups, work.slice(0, 7), c.policy.est).relief, 1596);
  const notice = c.notice(items);
  assert.match(notice, /religible \(5000 tokens, work/);
  assert.ok(estimateTokens(notice) <= 800);
  assert.doesNotMatch(notice, /rw0 \(/);
  const ids = ["rw1", "rw2", "rw3", "rw4", "rw5", "rw6", "religible"];
  assert.equal(c.grant.relief, 6196);
  assert.deepEqual(c.grant.decision.authorizedWorkIds, ids);
  assert.deepEqual([...c.grant.spans.keys()], ids);
  assert.equal(planFold(groups, c.grant, ids.map(start_id => ({ start_id, text: "a" }))).length, 7);
});

for (const barrier of [false, true]) {
  test("P0-B the eight-block grant trades one work block for " +
      (barrier ? "one summary beside a 9 MiB barrier" : "an adjacent summary pair"), () => {
    const { c, items } = postFoldSession(2300);
    const turns = [];
    for (let i = 0; i < 8; i++) {
      turns.push({ sourceId: "u" + i, message: { role: "user", content: "Next" } }, workItem("w" + i, 320));
    }
    turns.push(...summaryPair(barrier));
    items.unshift(...turns);
    items.push(workItem("tail", 100));
    const groups = groupsOf(items);
    const work = groups.filter(g => g.kind === "work").slice(0, 8);
    if (barrier) assert.equal(groups.find(g => g.id === "xbad").archiveBytes, 9 * MiB);
    assert.equal(planUrgentWork(groups, work, c.policy.est).relief, 2128);
    const notice = c.notice(items);
    assert.match(notice, barrier ? /xaaa \(2200 tokens, summary/ : /xaaa\.\.xbbb \(2200 tokens, summary/);
    assert.ok(estimateTokens(notice) <= 800);
    const ids = work.slice(0, 7).map(g => g.id);
    assert.equal(c.grant.relief, 3182);
    assert.equal(c.grant.ranges.length, 8);
    assert.deepEqual(c.grant.decision.authorizedWorkIds, ids);
    assert.deepEqual(c.grant.decision.authorizedSummaryIds, barrier ? ["xaaa"] : ["xaaa", "xbbb"]);
    if (barrier) {
      assert.deepEqual(c.grant.decision.order.summary, ["xaaa", "xbad", "xbbb"]);
      assert.doesNotMatch(notice, /xbad|xbbb/);
    }
    const changes = ids.map(start_id => ({ start_id, text: "a" }));
    changes.push({ start_id: "xaaa", end_id: barrier ? "xaaa" : "xbbb", text: "Merged" });
    assert.equal(planFold(groups, c.grant, changes).length, 8);
  });
}

test("P0-B the best seven work blocks for a mixed notice can lie outside the best eight", () => {
  const { c, items } = postFoldSession(3000);
  const completed = [];
  for (let i = 0; i < 16; i++) {
    const tokens = i < 8 ? 320 : i === 8 ? 20 : 350;
    completed.push({ sourceId: "u" + i, message: { role: "user", content: "Next" } }, workItem("w" + i, tokens));
  }
  items.unshift(...completed, summaryItem("aaa", 1100), summaryItem("bbb", 1100));
  items.push(workItem("tail", 100));
  const groups = groupsOf(items);
  const work = groups.filter(g => g.kind === "work").slice(0, -1);
  const solo = planUrgentWork(groups, work, c.policy.est);
  assert.deepEqual(solo.work, work.slice(0, 8));
  assert.equal(solo.relief, 2128);
  assert.ok(c.notice(items));
  assert.equal(c.grant.relief, 3392);
  assert.deepEqual(c.grant.decision.authorizedWorkIds, work.slice(9).map(g => g.id));
  assert.deepEqual(c.grant.decision.authorizedSummaryIds, ["xaaa", "xbbb"]);
});

test("P1 a suppressed 920-token emergency leaves the next step free to offer 5520 tokens", () => {
  const { c, items, usage, ctx } = postFoldSession();
  items.push(workItem("A", 1000), workItem("big", 5000));
  const groups = groupsOf(items);
  assert.equal(planUrgentWork(groups, [groups[1]], c.policy.est).relief, 920);
  assert.equal(c.notice(items), undefined);
  assert.equal(c.grant, undefined);
  assert.equal(c.policy.lastUrgentHeadroom, undefined);
  items.push(workItem("tail", 100));
  c.observe(items.at(-1).message);
  usage.tokens = 172900;
  assert.match(c.configure(ctx).notice(items), /Completed ranges: rA\.\.rbig \(6000 tokens, work/);
  assert.equal(c.steps, 1);
  assert.equal(c.grant.relief, 5520);
  assert.equal(c.policy.lastUrgentHeadroom, 10716);
  assert.deepEqual(c.grant.decision.authorizedWorkIds, ["rA", "rbig"]);
});

test("P1 a duplicate protected ID leaves unrelated completed work executable", () => {
  const { c, items } = pressureSession(172800);
  items.splice(0, 1, workItem("dup", 100), workItem("safe", 5000));
  items.push(workItem("dup", 100));
  const groups = groupsOf(items);
  assert.match(c.notice(items), /Protected tail: rdup/);
  assert.deepEqual(c.grant.decision.authorizedWorkIds, ["rsafe"]);
  assert.equal(c.grant.relief, 4600);
  assert.deepEqual(planFold(groups, c.grant, [{ start_id: "rsafe", text: "Done" }])[0].ids, ["safe"]);
  assert.throws(() => planFold(groups, c.grant, [{ start_id: "rdup", text: null }]), /Protected/);
});

test("P0-B stop relaxing when one more work group and grantable summaries suffice together", () => {
  const { c, items } = pressureSession(172800);
  items.splice(0, 1, summaryItem("aaa", 1100), summaryItem("bbb", 1100), workItem("done", 600));
  items.push(workItem("active", 600), workItem("next", 5000), workItem("tail", 100));
  assert.match(c.notice(items), /Protected tail: rnext/);
  assert.deepEqual(c.grant.decision.authorizedSummaryIds, ["xaaa", "xbbb"]);
  assert.deepEqual(c.grant.decision.authorizedWorkIds, ["rdone", "ractive"]);
  assert.ok(c.grant.relief >= 2024);
  assert.equal(planFold(groupsOf(items), c.grant, [
    { start_id: "xaaa", end_id: "xbbb", text: "Merged" },
    { start_id: "rdone", text: "Done" }, { start_id: "ractive", text: "Active" },
  ]).length, 3);
});

test("P0-B summaries smaller than their minimum checkpoint grant no urgent relief", () => {
  const { c, items } = pressureSession(172800);
  items.splice(0, 1, summaryItem("aaa", 20), summaryItem("bbb", 20));
  const groups = groupsOf(items);
  const offer = planUrgentWork(groups, [], c.policy.est, groups.slice(0, 2));
  assert.equal(offer.relief, 0);
  assert.deepEqual(offer.summaries, []);
  assert.equal(c.notice(items), undefined);
});

test("P0-B at 172800 separated summaries offer only 1320 and cannot displace 2208 active tokens", () => {
  const { c, items } = pressureSession(172800);
  const huge = summaryItem("bad", 2200);
  huge.message.metadata = "m".repeat(9 * MiB);
  items.splice(0, 1, summaryItem("aaa", 2200), huge, summaryItem("bbb", 2200));
  items.push(workItem("active", 2400), workItem("tail", 100));
  const groups = groupsOf(items);
  assert.deepEqual(groups.slice(0, 3).map(g => [g.kind, g.tokens, g.archivable]),
    [["summary", 2200, true], ["summary", 2200, false], ["summary", 2200, true]]);
  const ids = ["xaaa", "xbbb"];
  const grant = makeGrant(groups, { authorizedIds: ids, authorizedSummaryIds: ids, authorizedWorkIds: [] },
    c.tier, undefined, undefined, c.policy.est);
  assert.equal(grant.relief, 1320);
  assert.deepEqual(grant.decision.authorizedSummaryIds, ["xaaa"]);
  assert.match(c.notice(items), /Completed ranges: ractive \(2400 tokens, work/);
  assert.equal(c.grant.relief, 2208);
  assert.deepEqual(c.grant.decision.authorizedSummaryIds, []);
  assert.deepEqual(planFold(groups, c.grant, [{ start_id: "ractive", text: "Done" }])[0].ids, ["active"]);
});

test("P1-D 24 unprofitable 300-token turns cannot suppress urgent active relief at 175949", () => {
  const { c, items } = pressureSession(175949);
  items.shift();
  const completed = [];
  for (let i = 0; i < 24; i++) {
    completed.push({ sourceId: "u" + i, message: { role: "user", content: "u" } },
      { sourceId: "done" + i, message: { role: "assistant", content: text("w".repeat(1200)) } });
  }
  items.unshift(...completed);
  items.push({ sourceId: "older", message: sizedWork(1, 104000) },
    { sourceId: "tail", message: { role: "assistant", content: text("t".repeat(11947 * 4)) } });
  const groups = groupsOf(items);
  const ids = groups.slice(0, 48).filter(g => g.kind === "work").map(g => g.id);
  assert.equal(ids.length, 24);
  assert.equal(groups.slice(0, 48).filter(g => g.kind === "work").reduce((sum, g) => sum + g.tokens, 0), 7200);
  assert.equal(makeGrant(groups, { authorizedIds: ids, authorizedWorkIds: ids, authorizedSummaryIds: [] }, c.tier), undefined);
  const d = new PolicyController(c.policy.cfg).decide(groups, c.latest);
  assert.equal(d.removableTokens, 104000);
  assert.deepEqual(d.candidateIds, ["rolder"]);
  const notice = c.notice(items);
  assert.match(notice, /Completed ranges: rolder \(104000 tokens, work/);
  assert.match(notice, /Protected tail: rtail/);
  assert.equal(c.grant.decision.mode, "urgent");
  assert.deepEqual(c.grant.decision.authorizedWorkIds, ["rolder"]);
  assert.deepEqual(planFold(groups, c.grant, [{ start_id: "rolder", text: "Done" }])[0].ids, ["older"]);
});

test("P1-D 24 adjacent 300-token groups still pay for one completed checkpoint", () => {
  const { c, items } = pressureSession(175949);
  items.shift();
  items.unshift(...Array.from({ length: 24 }, (_, i) => ({
    sourceId: "done" + i, message: { role: "assistant", content: text("w".repeat(1200)) },
  })));
  items.push({ sourceId: "older", message: sizedWork(1, 104000) },
    { sourceId: "tail", message: { role: "assistant", content: text("t".repeat(11947 * 4)) } });
  const notice = c.notice(items);
  assert.match(notice, /rdone0\.\.rdone23 \(7200 tokens, work/);
  assert.match(notice, /Protected tail: rolder/);
  const plans = planFold(groupsOf(items), c.grant, [{ start_id: "rdone0", end_id: "rdone23", text: "Done" }]);
  assert.equal(plans.length, 1);
  assert.equal(plans[0].ids.length, 24);
});

test("P0-1 / P1-6 a 9 MiB completed group cannot crowd out 104000 active tokens at 175949", () => {
  const { c, items } = pressureSession(175949);
  const logs = [];
  c.log = event => logs.push(event);
  items[0].message = sizedWork(9, 60000);
  items.push({ sourceId: "older", message: sizedWork(1, 104000) },
    { sourceId: "latest", message: { role: "assistant", content: text("w".repeat(11947 * 4)) } });
  const groups = groupsOf(items);
  assert.equal(groups.reduce((n, g) => n + g.tokens, 0), 175949);
  assert.equal(Buffer.byteLength(JSON.stringify(groups[0].messages)), 9 * MiB);
  const notice = c.notice(items);
  assert.match(notice, /rolder \(104000 tokens, work/);
  assert.match(notice, /Protected tail: rlatest/);
  assert.deepEqual(c.grant.decision.authorizedWorkIds, ["rolder"]);
  assert.deepEqual(logs, [{ event: "fold_excluded", reason: "archive_limit", id: "rold",
    bytes: 9 * MiB, limit: 8 * MiB }]);
  const decision = new PolicyController(c.policy.cfg).decide(groups, c.latest);
  assert.ok(decision.urgent);
  assert.equal(decision.inventory.completedTokens, 0);
  assert.equal(decision.removableTokens, 104000);
  assert.deepEqual(decision.candidateIds, ["rolder"]);
});

test("P0-1 urgent folds cannot recycle their own exchanges or promote the last real work", async t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  f.ctx.getContextUsage = () => ({ tokens: 198000, contextWindow: 200000 });
  history(f, 2);
  f.round("protected", text("last work".repeat(2000)));
  const targets = [];
  for (let step = 0; step < 25; step++) {
    const notice = f.notice();
    if (!notice) break;
    const start_id = /Completed ranges: (\w+)/.exec(notice)[1];
    targets.push(start_id);
    assert.ok(["ritem0", "ritem1"].includes(start_id));
    const id = "maintenance" + step;
    const args = { action: "fold", changes: [{ start_id, text: null }] };
    f.assistant(id, [{ type: "thinking", thinking: "plan ".repeat(360) }, contextCall(id, args)]);
    const response = await f.execute(args, id);
    f.result(id, response.content, toolName);
    f.apply(f.boundary(id).entries);
  }
  assert.deepEqual(targets, ["ritem0", "ritem1"]);
  assert.equal(f.notice(), undefined);
  assert.equal(f.hooks.session_before_compact({ reason: "overflow" }, f.ctx), undefined);
  assert.match(await f.command("status"), /L3 folds 2/);
});

test("P0-1 post-fold relief includes the prior maintenance exchange and actual new call", async t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  f.ctx.getContextUsage = () => ({ tokens: 198000, contextWindow: 200000 });
  f.user("old");
  f.round("big");
  f.assistant("small", text("a".repeat(1600)));
  f.user("now");
  assert.ok(f.notice());
  const args = fold("rbig");
  f.assistant("first", [contextCall("first", args), { type: "thinking", thinking: "x".repeat(1800) }]);
  const response = await f.execute(args, "first");
  f.result("first", response.content, toolName);
  f.apply(f.boundary("first").entries);
  assert.equal(f.notice(), undefined, "400 gross tokens cannot pay for a 450+ token exchange");
  f.round("large");
  f.boundary("large");
  f.round("tail", text("ok"));
  f.boundary("tail");
  assert.match(f.notice(), /rlarge/);
  const next = fold("rlarge");
  f.assistant("overhead", [contextCall("overhead", next), { type: "thinking", thinking: raw }]);
  await assert.rejects(f.execute(next, "overhead"), /maintenance exchange/);
  assert.equal([...shadowRecords("test", f.shadow)].length, 1);
});

test("P0-1 an expanded final maintenance receipt cannot turn an urgent bypass into a net loss", async t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  f.ctx.getContextUsage = () => ({ tokens: 198000, contextWindow: 200000 });
  history(f, 2);
  assert.ok(f.notice());
  f.apply((await submit(f, fold().changes)).drafts);
  assert.match(f.notice(), /ritem1/);
  const args = fold("ritem1");
  f.assistant("next", [contextCall("next", args)]);
  const receipt = await f.execute(args, "next");
  f.result("next", [...receipt.content, ...text(raw)], toolName);
  assert.equal(f.boundary("next"), undefined);
  assert.match(await f.command("status"), /L3 folds 1/);
});

test("P0-1 an experimental append cannot claim the retained summary as urgent relief", () => {
  const { c, items } = pressureSession(198000, "experimental");
  items[0].message.content = summary("abc", 3000);
  items.splice(1, 0, { sourceId: "second", message: { role: "assistant", content: summary("def", 3000) } });
  c.lastL3Step = 0;
  assert.match(c.notice(items), /xold\.\.xsecond/);
  const args = { action: "fold", changes: [{ start_id: "xold", text: "A correction", correction: true }] };
  items.push({ sourceId: "tool", message: { role: "assistant", content: [contextCall("call", args)] } });
  assert.throws(() => c.queue("call", args.changes, items, {}), /maintenance exchange/);
});

test("P0-2 repeated successful find calls respect urgent ignore pacing", async t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  history(f);
  const delivered = [];
  for (let step = 0; step < 16; step++) {
    if (f.notice()) delivered.push(step);
    const id = "find" + step;
    const args = { action: "find", queries: ["numbered"] };
    f.assistant(id, [contextCall(id, args)]);
    const response = await f.execute(args, id);
    f.result(id, response.content, toolName);
    f.boundary(id);
  }
  assert.deepEqual(delivered, [0, 5, 10, 15]);
});

test("P0-2 a search keeps one silent opportunity to fold the original work", async t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  history(f);
  assert.ok(f.notice());
  const args = { action: "find", queries: ["numbered"] };
  f.assistant("find", [contextCall("find", args)]);
  f.result("find", (await f.execute(args, "find")).content, toolName);
  f.boundary("find");
  assert.equal(f.notice(), undefined);
  assert.equal(f.notice(), undefined);
  assert.deepEqual((await submit(f, fold().changes)).drafts.map(e => e.targetId), ["item0", "resitem0"]);
});

test("P0-2 the silent search grant expires at turn_end without waiting for another context callback", () => {
  const { c, items } = pressureSession(198000);
  assert.ok(c.notice(items));
  for (const id of ["one", "two"]) {
    const message = { role: "assistant", content: [contextCall(id, { action: "find", queries: ["old"] })] };
    const result = { role: "toolResult", toolName, toolCallId: id, content: text("matches") };
    items.push({ sourceId: id, message }, { sourceId: "res" + id, message: result });
    c.observe(message, [result], undefined, id);
    assert.equal(c.grant, undefined);
    assert.equal(c.ignoreStreak, 1);
    assert.equal(c.notice(items), undefined);
    assert.equal(Boolean(c.grant), id === "one");
  }
});

test("P0-3 a later done decision protects the full active tail after emergency unlock", () => {
  const p = new PolicyController({ usableWindow: 183616, rates: [1, 1, 1], rentCost: () => 1e7 });
  const work = sourceId => ({ sourceId, message: { role: "assistant", content: text("a".repeat(4000)) } });
  const items = [work("old"), { sourceId: "current", message: { role: "user", content: "Next" } },
    work("a0"), work("a1"), work("a2")];
  const urgent = p.decide(groupsOf(items), 172800);
  assert.ok(urgent.urgent && urgent.emergencyTailRelaxed);
  assert.ok(urgent.authorizedWorkIds.includes("ra0"));
  for (let i = 0; i < 37; i++) items.push(work("b" + i));
  items[0] = workItem("old", 16000); // The new done pool clears the routine relief floor.
  const groups = groupsOf(items);
  const decision = p.decide(groups, 172801);
  assert.equal(decision.mode, "done");
  assert.equal(decision.protectedTailStartId, "ra0");
  assert.deepEqual(decision.authorizedWorkIds, ["rold"]);
  for (const d of [decision, { ...decision, authorizedIds: urgent.authorizedIds, authorizedWorkIds: urgent.authorizedWorkIds }]) {
    const grant = makeGrant(groups, d, { preset: "latest" });
    assert.match(grant.notice, /Protected tail: ra0/);
    assert.deepEqual([...grant.spans.keys()], ["rold"]);
    assert.deepEqual(grant.decision.authorizedWorkIds, ["rold"]);
    assert.throws(() => planFold(groups, grant, [{ start_id: "ra0", text: null }]), /Protected/);
  }
});

test("P0-3 a duplicate last ra0 cannot move the protected boundary past stale urgent ra1", () => {
  const p = new PolicyController({ usableWindow: 183616, rates: [1, 1, 1], rentCost: () => 1e7 });
  const items = [workItem("old", 1000), { sourceId: "current", message: { role: "user", content: "Next" } },
    workItem("a0", 1000), workItem("a1", 2000), workItem("a2", 1000)];
  const urgent = p.decide(groupsOf(items), 172800);
  assert.deepEqual(urgent.authorizedWorkIds, ["rold", "ra0", "ra1"]);
  for (let i = 0; i < 36; i++) items.push(workItem("b" + i, 1000));
  items.push(workItem("a0", 1000));
  items[0] = workItem("old", 16000); // The new done pool clears the routine relief floor.
  const groups = groupsOf(items);
  const decision = p.decide(groups, 172801);
  assert.equal(decision.mode, "done");
  assert.equal(decision.protectedCount, 40);
  assert.equal(decision.protectedTailStartId, "ra0");
  const grant = makeGrant(groups, { ...decision, authorizedIds: urgent.authorizedIds,
    authorizedWorkIds: urgent.authorizedWorkIds }, { preset: "latest" });
  assert.throws(() => planFold(groups, grant, [{ start_id: "ra1", text: null }]), /Protected/);
  assertGrantBlocks(groups, grant, [["rold"]]);
});

for (const action of ["fold", "find"]) {
  test("P1 duplicate active tail retains scoped work after " +
      (action === "fold" ? "a rejected solo fold" : "a successful solo find"), () => {
    const { c, items } = pressureSession(172800);
    items.shift();
    items.push(workItem("dup", 100), workItem("safe", 5000), workItem("dup", 100));
    assert.match(c.notice(items), /Protected tail: rdup/);
    assert.deepEqual(c.grant.decision.authorizedWorkIds, ["rsafe"]);
    const args = action === "fold" ? { action, changes: [{ start_id: "rsafe" }] } : { action, queries: ["safe"] };
    const message = { role: "assistant", content: [contextCall(action, args)] };
    const result = { role: "toolResult", toolName, toolCallId: action, isError: action === "fold",
      content: text(action === "fold" ? "missing text" : "matches") };
    items.push({ sourceId: action, message });
    if (action === "fold") assert.throws(() => c.queue(action, args.changes, items, {}), /Invalid fold summary/);
    items.push({ sourceId: "result", message: result });
    c.observe(message, [result], undefined, action);
    const notice = c.notice(items);
    if (action === "fold") assert.match(notice, /Completed ranges: rsafe /);
    else assert.equal(notice, undefined);
    assert.ok(c.grant);
    assert.equal(c.grant.retry, action === "fold");
    assert.equal(c.grant.decision.protectedCount, 1);
    assert.equal(c.grant.decision.protectedTailStartId, "rdup");
    const groups = groupsOf(items);
    assertGrantBlocks(groups, c.grant, [["rsafe"]]);
    assert.throws(() => planFold(groups, c.grant, [{ start_id: "rdup", text: null }]), /Protected/);
  });
}

test("P0-3 a duplicate source ID in the protected tail vetoes earlier work with the same ID", () => {
  const { c, items } = pressureSession(198000);
  items.push(structuredClone(items[0]));
  const groups = groupsOf(items);
  const d = c.policy.decide(groups, c.latest);
  assert.equal(d.protectedTailStartId, "rold");
  assert.deepEqual(d.authorizedWorkIds, []);
  assert.equal(makeGrant(groups, d, c.tier), undefined);
});

test("P1 rdone cannot delete a result whose source is also the protected rtail", () => {
  const { c, items } = pressureSession(198000);
  items.splice(0, 1, { sourceId: "done", message: { role: "assistant", content: [call("done")] } },
    { sourceId: "tail", message: { role: "toolResult", toolName: "bash", toolCallId: "done", content: text(raw) } });
  items.push(workItem("tail", 100));
  const groups = groupsOf(items);
  assert.deepEqual(groups.map(g => [g.id, g.ids]), [
    ["rdone", ["done", "tail"]], ["ruser", ["user"]], ["rtail", ["tail"]],
  ]);
  const decision = { authorizedIds: ["rdone"], authorizedWorkIds: ["rdone"], authorizedSummaryIds: [],
    protectedTailStartId: "rtail" };
  const changes = [{ start_id: "rdone", text: null }];
  // A valid prior grant still matches rdone's fingerprint when another occurrence appears.
  const prior = groupsOf([...items.slice(0, -1), workItem("previous", 100)]);
  const grant = makeGrant(prior, { ...decision, protectedTailStartId: "rprevious" }, c.tier);
  const plans = planFold(prior, grant, changes);
  assert.deepEqual(foldDrafts(plans, prior).map(d => d.targetId), ["done", "tail"]);
  assert.throws(() => planFold(groups, grant, changes), /Protected/);
  assert.throws(() => foldDrafts(plans, groups), /Protected/);
  assert.equal(makeGrant(groups, decision, c.tier), undefined);
  for (const policy of [c.policy, new PolicyController({ ...c.policy.cfg, planUrgentWork: undefined })]) {
    const d = policy.decide(groups, c.latest);
    assert.deepEqual(d.authorizedWorkIds, []);
    assert.deepEqual(d.candidateIds, []);
    assert.equal(d.removableTokens, 0);
  }
  assert.equal(planUrgentWork(groups, [groups[0]], c.policy.est).relief, 0);
});

test("P1 user, incomplete and unauthorized groups also protect shared result sources", () => {
  const { c } = pressureSession(198000);
  const allowed = ["rdone", "rsafe"];
  const decision = { authorizedIds: allowed, authorizedWorkIds: allowed, authorizedSummaryIds: [] };
  for (const other of [{ role: "user", content: "request" },
    { role: "assistant", content: [call("pending")] }, workItem("shared", 100).message]) {
    const groups = groupsOf([
      { sourceId: "done", message: { role: "assistant", content: [call("done")] } },
      { sourceId: "shared", message: { role: "toolResult", toolName: "bash", toolCallId: "done", content: text(raw) } },
      workItem("safe", 1500), { sourceId: "shared", message: other },
      { sourceId: "user", message: { role: "user", content: "Continue" } },
    ]);
    const grant = makeGrant(groups, decision, c.tier);
    assert.deepEqual(grant.decision.authorizedWorkIds, ["rsafe"]);
    assert.throws(() => planFold(groups, grant, [{ start_id: "rdone", text: null }]), /Protected/);
  }
});

test("P0-4 refreshed usage replays the same retry and never charges another step", () => {
  for (const pressure of [175000, 198000]) {
    const { c, items, usage, ctx } = pressureSession(pressure);
    assert.ok(c.notice(items));
    failedFold(c, items, "fold", true);
    assert.equal(c.strikes, 1, "execute error plus failed result count once");
    const retry = c.notice(items);
    assert.match(retry, /rold/);
    const grant = c.grant;
    assert.ok(grant.retry);
    const before = [c.policy.est.stageCalls, c.policy.est.intervalSteps, c.policy.rentDone];
    usage.tokens++;
    assert.equal(c.configure(ctx).notice(items), retry);
    assert.equal(c.latest, pressure + 1);
    assert.equal(c.grant, grant);
    assert.deepEqual([c.policy.est.stageCalls, c.policy.est.intervalSteps, c.policy.rentDone], before);
    items[0].message.content = text("different".repeat(1000));
    assert.equal(c.notice(items), undefined);
    assert.equal(c.notice(items), undefined);
    assert.equal(c.grant, undefined);
  }
  const { c, items, usage, ctx } = pressureSession(168000);
  assert.equal(c.notice(items), undefined);
  const rent = c.policy.rentDone;
  usage.tokens++;
  assert.equal(c.configure(ctx).notice(items), undefined);
  assert.equal(c.policy.est.stageCalls, 1);
  assert.equal(c.policy.est.intervalSteps, 1);
  assert.equal(c.policy.rentDone, rent);
});

test("P0-4 late L2 confirmation cannot reissue an already consumed retry in the same step", () => {
  const { c, items } = pressureSession(198000);
  assert.ok(c.notice(items));
  failedFold(c, items, "fold", true);
  assert.ok(c.notice(items));
  assert.ok(c.grant.retry);
  const steps = c.policy.est.stageCalls;
  items[0].message.content = text("edited".repeat(600));
  c.onLocalPrune([{ targetId: "old", tokens: 1000, cardTokens: 900 }], items);
  assert.equal(c.notice(items), undefined);
  assert.equal(c.grant, undefined);
  assert.equal(c.policy.est.stageCalls, steps);
});

test("P1-5 pre-execute schema errors count as rejections for fold and replace, once each", () => {
  const { c, items } = pressureSession(198000);
  assert.ok(c.notice(items));
  failedFold(c, items, "replace");
  assert.equal(c.strikes, 1);
  assert.equal(c.ignoreStreak, 0);
  assert.match(c.notice(items), /rold/);
  assert.ok(c.grant.retry);
  failedFold(c, items, "fold");
  assert.equal(c.strikes, 2);
  assert.equal(c.ignoreStreak, 0);
  assert.ok(c.paused);
  c.onUserTurn();
  for (let i = 0; i < 7; i++) {
    assert.equal(c.notice(items), undefined);
    c.observe({});
  }
  assert.ok(c.notice(items));
});

async function retryAfterConcurrentCut(t, urgent) {
  const f = setup(t, { GUARD_USER_SPANS: "1", KEEP_ROUNDS: "0" });
  f.user("old");
  f.assistant("unchanged", text("a".repeat(4000)));
  f.round("cut");
  f.user("current");
  assert.match(f.notice(), /runchanged\.\.rcut/);
  const args = fold("runknown");
  f.assistant("bad", [contextCall("bad", args)]);
  await assert.rejects(f.execute(args, "bad"), /Unknown start_id/);
  f.result("bad", text("rejected"), toolName);
  f.entries.at(-1).messages[0].isError = true;
  const edits = f.boundary("bad").entries;
  assert.deepEqual(edits.map(e => e.targetId), ["rescut"]);
  f.apply(edits);
  // Without a new host sample the 21K cut takes the projection out of the braking band.
  if (urgent) f.ctx.getContextUsage = () => ({ tokens: 183000, contextWindow: 200000 });
  const retry = f.notice();
  if (!urgent) {
    assert.equal(retry, undefined);
    assert.equal(f.notice(), undefined);
    return;
  }
  assert.match(retry, /runchanged/);
  assert.doesNotMatch(retry, /rcut/);
  assert.equal(f.notice(), retry);
  await assert.rejects(submit(f, fold("rcut").changes), /unauthorized/);
}

test("P1-5 a concurrent L2 cut narrows an urgent retry to unchanged work", t => retryAfterConcurrentCut(t, true));
test("a concurrent L2 cut suppresses a retry once the cut relieves physical pressure", t => retryAfterConcurrentCut(t, false));

test("P1-5 an empty fingerprint intersection suppresses a fresh urgent invitation", () => {
  const { c, items } = pressureSession(198000);
  assert.ok(c.notice(items));
  failedFold(c, items, "fold", true);
  items[0].message.content = text("edited".repeat(600));
  c.onLocalPrune([{ targetId: "old", tokens: 1000, cardTokens: 900 }], items);
  assert.equal(c.notice(items), undefined);
  assert.equal(c.notice(items), undefined);
  assert.equal(c.grant, undefined);
});

test("P1-5 revision-only restrictions survive a rejected offer and pressure refresh", async t => {
  const f = setup(t, { PRESET: "experimental", LOCAL_CUT: "0" });
  const usage = { tokens: 11000, contextWindow: 200000 };
  f.ctx.getContextUsage = () => usage;
  for (const id of ["a", "b", "c"]) f.assistant(id, summary(id, 1200));
  f.user("current");
  f.hooks.before_agent_start({}, f.ctx);
  assert.match(f.notice(), /Only revise a single summary/);
  const args = { action: "replace", changes: [{ start_id: "xb", text: null }] };
  f.assistant("bad", [contextCall("bad", args)]);
  await assert.rejects(f.execute(args, "bad"), /Revision only/);
  f.result("bad", text("rejected"), toolName);
  f.boundary("bad");
  const retry = f.notice();
  assert.match(retry, /Only revise a single summary/);
  assert.match(retry, /xb /);
  usage.tokens = 198000;
  assert.equal(f.notice(), retry);
  const { drafts } = await submit(f, [{ start_id: "xb", text: "Corrected.", override: true }]);
  assert.deepEqual(drafts.map(d => d.targetId), ["b"]);
});

test("P1-6 price the real minimum checkpoint, including directory and ingress links", () => {
  for (const ingress of [false, true]) {
    const id = "original";
    const tool = { role: "assistant", content: [call(id)] };
    const marker = ingress ? "[shadow:ingress:original]" : "";
    const overhead = groupsOf([{ sourceId: "tool", message: tool }])[0].tokens;
    for (let tokens = 309; tokens <= 345; tokens++) {
      const messages = [tool, { role: "toolResult", toolName: "bash", toolCallId: id,
        content: text(marker.padEnd((tokens - overhead) * 4, "a")) }];
      const { groups, grant } = rangeFixture(messages);
      const target = "fold:00000000-0000-0000-0000-000000000000";
      const minimum = estimateTokens("a\n[shadow:" + target + "]\n" + directory(messages, target).text);
      assert.equal(groups[0].tokens, tokens);
      assert.equal(Boolean(grant), tokens - minimum >= 256);
      if (tokens === 309 || (ingress && tokens <= 315)) assert.equal(grant, undefined);
      if (grant) {
        const [plan] = planFold(groups, grant, [{ start_id: "r000001", text: "a" }]);
        assert.equal(plan.observation.summaryTokens, minimum);
      }
    }
  }
});

test("P1-6 rebalance both archive boundaries to cover A, B..C, D..E", () => {
  const spec = [[5, 1000], [2, 1000], [2, 50], [5, 50], [2, 1000]];
  const { groups, grant } = rangeFixture(spec.map(([mib, tokens]) => sizedWork(mib, tokens)));
  const work = groups.slice(0, 5).map(g => g.id);
  assert.deepEqual(grant.decision.authorizedWorkIds, work);
  assert.deepEqual([...grant.blocks.values()], [0, 1, 1, 2, 2]);
  assert.equal(deletionBoundaryError(grant.decision, work), null);
  assert.match(deletionBoundaryError(grant.decision, [work[1], work[4]]), /work skips r000003/);
  const plans = planFold(groups, grant, [
    { start_id: work[0], text: "a" }, { start_id: work[1], end_id: work[2], text: "a" },
    { start_id: work[3], end_id: work[4], text: "a" },
  ]);
  assert.deepEqual(plans.flatMap(p => p.ids), work.map(id => id.slice(1)));
  for (const [i, plan] of plans.entries()) {
    assert.ok(Buffer.byteLength(JSON.stringify(plan.messages)) <= 8 * MiB);
    assert.equal(plan.observation.summaryTokens, grant.ranges[i].minimum);
    assert.ok(plan.observation.removedTokens - plan.observation.summaryTokens >= 256);
  }
});

test("P1-6 an unprofitable isolated middle chunk cannot leave two apparently adjacent grants", () => {
  const { groups, grant } = rangeFixture([sizedWork(5, 1000), sizedWork(5, 50), sizedWork(5, 1000)]);
  const [a, , c] = groups.map(g => g.id);
  assert.equal(grant.decision.authorizedWorkIds.length, 1);
  assert.deepEqual([...grant.spans.keys()], grant.decision.authorizedWorkIds);
  assert.ok(deletionBoundaryError(grant.decision, [a, c]));
  assert.throws(() => planFold(groups, grant, [{ start_id: a, text: null }, { start_id: c, text: null }]),
    /unauthorized/);
});

test("P1-6 separate runs cannot hide an unprofitable work group between authorized blocks", () => {
  const work = tokens => ({ role: "assistant", content: text("w".repeat(tokens * 4)) });
  const user = { role: "user", content: "Next" };
  const { grant } = rangeFixture([work(1000), user, work(50), user, work(1000)]);
  assert.deepEqual(grant.decision.authorizedWorkIds, ["r000001"]);
  assert.deepEqual([...grant.spans.keys()], ["r000001"]);
  assert.ok(deletionBoundaryError(grant.decision, ["r000001", "r000005"]));
});

test("P1-6 equal relief across 97 groups favors the cheaper two-archive notice", () => {
  const small = Array.from({ length: 95 }, () => ({ role: "assistant", content: text("ok") }));
  const { groups, grant } = rangeFixture([sizedWork(5, 1000), ...small, sizedWork(5, 1000)]);
  assert.equal(grant.ranges.length, 2);
  assert.deepEqual(grant.decision.authorizedWorkIds, groups.slice(0, 97).map(g => g.id));
  // Packing the tiny groups on the left gives the same relief but repeats
  // the 64-character cue, costing 232 tokens instead of 216.
  assert.equal(grant.relief, 1986);
  assert.equal(estimateTokens(grant.notice), 216);
  assert.deepEqual([...grant.blocks.values()], [0, ...Array(96).fill(1)]);
});

test("P1-6 a long run stops at an unprofitable archive and only offers a contiguous prefix", () => {
  const small = Array.from({ length: 96 }, () => ({ role: "assistant", content: text("ok") }));
  const { groups, grant } = rangeFixture([sizedWork(5, 1000), ...small, sizedWork(5, 50), sizedWork(5, 1000)]);
  const prefix = groups.slice(0, 97).map(g => g.id);
  assert.deepEqual(grant.decision.authorizedWorkIds, prefix);
  assert.deepEqual([...grant.spans.keys()], prefix);
  assert.equal(grant.ranges.length, 1);
  assert.equal(deletionBoundaryError(grant.decision, prefix), null);
  assert.ok(deletionBoundaryError(grant.decision, [prefix.at(-1), groups[98].id]));
});

test("P1-6 split UTF-8 archive payloads at group boundaries and store every authorized ID", async t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  f.user("old");
  for (const id of ["a", "b", "c"]) {
    f.round(id, text(id === "c" ? "tiny" : "data".repeat(3000)));
    f.entries.at(-1).messages[0].details = { metadata: "测".repeat(1000000) };
  }
  f.user("current");
  const notice = f.notice();
  assert.match(notice, /ra \(.*rb\.\.rc /, "the tiny last pair shares the second checkpoint");
  const { drafts, queued } = await submit(f, [
    { start_id: "ra", text: "First" }, { start_id: "rb", end_id: "rc", text: "Rest" },
  ]);
  assert.deepEqual(drafts.map(e => e.targetId), ["a", "resa", "b", "resb", "c", "resc"]);
  const records = [...shadowRecords("test", f.shadow)].map(ref => readShadowRecord(ref, "test"));
  assert.equal(records.length, 2);
  for (const [i, target] of queued.entries()) {
    const { text: body } = records.find(r => r.targetId === target);
    assert.ok(Buffer.byteLength(body) <= 8 * 1024 * 1024);
    assert.equal(JSON.parse(body).length, i ? 4 : 2);
  }
  f.apply(drafts);
  f.notice();
  assert.match(await f.command("status"), /L3 folds 2/);
});

test("P1-6 reject crossing adjacent archive blocks and diagnose an individually oversize group", () => {
  const limit = 8 * 1024 * 1024;
  const message = { role: "assistant", content: text("x".repeat(4000)), metadata: "" };
  const bytes = Buffer.byteLength(JSON.stringify([message]));
  const exact = { ...message, metadata: "x".repeat(limit - bytes) };
  const logs = [];
  const { groups, grant } = rangeFixture([message, exact, { ...exact, metadata: exact.metadata + "!" }, message],
    {}, e => logs.push(e));
  assert.deepEqual([...grant.spans.keys()], ["r000001", "r000002"]);
  assert.doesNotMatch(grant.notice, /r000003|r000004/);
  assert.deepEqual(logs, [{ event: "fold_excluded", reason: "archive_limit", id: "r000003", bytes: limit + 1, limit }]);
  // Even a stale grant containing both independently valid sides must fail at execution.
  const ids = ["r000004"];
  const right = makeGrant(groups, { authorizedIds: ids, authorizedWorkIds: ids, authorizedSummaryIds: [] },
    { preset: "latest" });
  const spans = new Map([...grant.spans, ...right.spans]);
  const combined = { ...grant, spans, blocks: new Map([...grant.blocks, ["r000004", 2]]),
    decision: { ...grant.decision, authorizedIds: [...spans.keys()], authorizedWorkIds: [...spans.keys()] } };
  assert.match(deletionBoundaryError(combined.decision, ["r000002", "r000004"]), /work skips r000003/);
  for (const text of [null, "Merged"]) {
    const changes = [{ start_id: "r000002", text: null }, { start_id: "r000004", text }];
    assert.throws(() => planFold(groups, grant, changes), /unauthorized/);
    assert.throws(() => planFold(groups, combined, changes), /work skips r000003/);
  }
  assert.throws(() => planFold(groups, grant, [{ start_id: "r000001..r000002", text: null }]),
    /Range r000001\.\.r000002 crosses listed blocks.*Split.*archive.*Largest legal block: r000001 \(~1000 tokens\)\./);
  assert.throws(() => planFold(groups, grant, [{ start_id: "r000001..r000002", text: null }]),
    /Use separate changes: r000001, r000002\./);
  assert.deepEqual(planFold(groups, grant, [{ start_id: "r000001", text: "Done." }])[0].ids, ["000001"]);
  assert.throws(() => planFold(groups, grant, [{ start_id: "r000002..r000004", text: null }]), /unauthorized/);
});

test("P1-7 revision IDs are singletons, within both budgets, while economic merges stay contiguous", () => {
  const messages = Array.from({ length: 12 }, (_, i) => ({
    role: "assistant", content: summary(String(i).padStart(6, "0"), 1000),
  }));
  const { groups, grant } = rangeFixture(messages, { revisionOnly: true });
  assert.doesNotMatch(grant.notice, /x\d+\.\.x\d+/);
  assert.ok(estimateTokens(grant.notice) <= 800);
  const shown = [...grant.notice.matchAll(/x\d{6}(?= \()/g)].map(m => m[0]);
  assert.ok(shown.length >= 3 && shown.length <= 8);
  assert.deepEqual([...grant.spans.keys()], shown);
  assert.deepEqual(grant.decision.authorizedSummaryIds, shown);
  const revise = start_id => ({ start_id, text: "New fact", override: true });
  for (const id of shown) assert.equal(planFold(groups, grant, [revise(id)])[0].ids[0], id.slice(1));
  assert.throws(() => planFold(groups, grant, [revise("x000012")]), /unauthorized/);
  assert.throws(() => planFold(groups, grant, shown.slice(0, 2).map(revise)), /single summary/);
  const normal = rangeFixture(messages.slice(0, 3));
  assert.match(normal.grant.notice, /x000001\.\.x000003/);
  const [merged] = planFold(normal.groups, normal.grant, [{ start_id: "x000001..x000003", text: "Merged" }]);
  assert.deepEqual(merged.ids, ["000001", "000002", "000003"]);
});

test("P1-8 transfer savings and archive links only to the same pool's retained checkpoint", () => {
  const { groups, grant } = rangeFixture([
    { role: "assistant", content: text("w".repeat(4000)) },
    { role: "assistant", content: summary("abc", 2000) },
    { role: "assistant", content: summary("def", 100) },
  ]);
  const changes = [
    { start_id: "r000001", text: "Work" }, { start_id: "x000002", text: null },
    { start_id: "x000003", text: "Merged ".repeat(500) },
  ];
  const [work, deleted, retained] = planFold(groups, grant, changes);
  assert.ok(!work.summary.includes(deleted.target));
  assert.ok(retained.summary.includes(deleted.target + ":catalog"));
  assert.ok(retained.observation.summaryTokens > retained.observation.removedTokens);
  assert.throws(() => planFold(groups, grant, [{ ...changes[0], text: "w".repeat(5000) }, changes[1]]),
    /Insufficient net saving/);
});

test("P1-8 two independent merges keep separate links, ambiguous recipients are rejected", () => {
  const { groups, grant } = rangeFixture([
    ...Array.from({ length: 2 }, () => ({ role: "assistant", content: text("w".repeat(4000)) })),
    ...["abc", "def", "aaa"].map(id => ({ role: "assistant", content: summary(id, 1000) })),
  ], { urgent: true });
  const changes = [
    { start_id: "r000001", text: null }, { start_id: "r000002", text: "w".repeat(5000) },
    { start_id: "x000003", text: null }, { start_id: "x000004", text: "State" },
  ];
  const [oldWork, work, oldSummary, retained] = planFold(groups, grant, changes);
  assert.ok(work.summary.includes(oldWork.target) && !work.summary.includes(oldSummary.target));
  assert.ok(retained.summary.includes(oldSummary.target) && !retained.summary.includes(oldWork.target));
  assert.throws(() => planFold(groups, grant, [...changes, { start_id: "x000005", text: "Other" }]),
    /Ambiguous merge/);
});

test("P1-9 L2 prices Pi shell, summary, custom, system and unknown suffixes", t => {
  const f = longRewrite(t, 1);
  const body = "x".repeat(138076 * 4);
  f.entries.splice(-2);
  const suffix = { sourceEntry: { id: "suffix" }, messages: [] };
  f.entries.push(suffix);
  const boundary = () => f.boundary("suffix", { toolResultEntryIds: [], message: {} });
  for (const message of [
    { role: "bashExecution", command: "cat file", output: body, truncated: true, fullOutputPath: "/tmp/log" },
    { role: "branchSummary", summary: body }, { role: "compactionSummary", summary: body },
    { role: "custom", content: text(body), display: false }, { role: "customMessage", content: body },
    { role: "system", content: "", sections: { tools: body } },
  ]) {
    suffix.messages[0] = message;
    assert.equal(boundary(), undefined, message.role);
    assert.equal(f.turn().reason, "cache_rewrite");
    assert.ok(f.turn().tailTokens >= 138077, message.role);
  }
  for (const message of [{ role: "future", output: body }, { role: "user", content: [{ type: "future" }] },
    { role: "assistant", content: [{ ...call("bad"), arguments: 42n }] }]) {
    suffix.messages[0] = message;
    assert.equal(boundary(), undefined);
    assert.equal(f.turn().reason, "cache_rewrite");
  }
  suffix.messages[0] = { role: "bashExecution", command: "cat file", output: body, excludeFromContext: true };
  assert.equal(boundary().entries.length, 1);
  assert.equal(f.turn().tailTokens, estimateTokens("current"));
});

test("P1-9 retained images count once in the rewrite, including images on the first card", t => {
  const f = longRewrite(t, 1);
  const images = Array.from({ length: 5 }, () => ({ type: "image", mimeType: "image/png", data: "YQ==" }));
  f.entries.at(-1).messages[0].content = images;
  assert.equal(f.boundary("tail"), undefined);
  const { rewriteTokens, netSaved, tailTokens } = f.turn();
  assert.ok(tailTokens >= 6000);
  f.entries.at(-1).messages[0].content = [];
  f.entries[2].messages[0].content.push(...images);
  assert.equal(f.boundary("tail"), undefined);
  assert.equal(f.turn().tailTokens, tailTokens - 6000);
  assert.equal(f.turn().netSaved, netSaved);
  assert.equal(f.turn().rewriteTokens, rewriteTokens);
});

test("L2 refuses 8 MiB + 1 UTF-8 byte even without required backup and both tools read through the limit", async t => {
  const f = setup(t, { RECALL: "1", REQUIRE_BACKUP: "0", KEEP_ROUNDS: "0" });
  const over = "€".repeat(2796203);
  assert.equal(Buffer.byteLength(over), 8388609);
  f.user("old");
  f.round("over", text(over));
  f.round("limit", text("x".repeat(8388608 - 5) + "\nlast"));
  f.round("normal", text("row\n".repeat(2200)));
  f.user("next");
  f.round("new", text("ok"));
  const { entries } = f.boundary("new");
  assert.deepEqual(entries.map(e => e.targetId), ["reslimit", "resnormal"]);
  f.apply(entries);
  assert.equal([...shadowRecords("test", f.shadow)].length, 2);
  assert.equal(textOf(f.entries[2].messages[0].content), over);
  for (const [id, offset, expected, bytes] of [["limit", 2, "last", 8388608], ["normal", 1, "row\n".repeat(2200), 8800]]) {
    for (const read of [await f.execute({ action: "read", target: id, offset }),
      await f.execute({ toolCallId: id, offset }, "legacy", "live_compact_recall")]) {
      assert.equal(read.details.bytes, bytes);
      assert.equal(textOf(read.content).split("\n\n").slice(1).join("\n\n"), expected);
    }
  }
  assert.equal((await f.execute({ action: "find", query: "last" })).details.skipped, 0);
});

test("JSON errors and array-shaped NDJSON never expose a clipped integer", t => {
  const f = setup(t);
  const number = "900719925474099312345";
  const pad = " ".repeat(90000);
  for (const [id, payload, isError] of [
    ["jsonerr", '{"value":' + " ".repeat(1483) + number + "}" + pad, true],
    ["records", "[" + " ".repeat(1491) + number + "]\n[0]" + pad, false],
    ["recorderr", "[" + number + "]\n[0]" + pad, true],
  ]) {
    const result = f.hooks.tool_result(event(id, payload, { isError }), f.ctx);
    const preview = textOf(result.content);
    assert.equal(result.isError, isError);
    assert.match(preview, id === "jsonerr" ? /JSON object/ : /NDJSON \(2 records\)/);
    assert.ok(preview.includes(id === "recorderr" ? number : "[partial]"));
    assert.doesNotMatch(preview.replaceAll(number, ""), /90071992/);
  }
});

test("fork with invalid parentSession still refuses a reused previousSessionFile ID", async t => {
  const f = setup(t, { RECALL: "1" });
  assert.ok(f.hooks.tool_result(event("historic"), f.ctx));
  const previousSessionFile = join(f.root, "source.jsonl");
  writeFileSync(previousSessionFile, JSON.stringify({ type: "session", id: "test" }));
  const parentSession = join(f.root, "invalid.jsonl");
  f.ctx.sessionManager.getHeader = () => ({ id: "test", parentSession });
  history(f, 5);
  for (const invalid of [undefined, "not JSON", '{"type":"session","id":""}']) {
    if (invalid) writeFileSync(parentSession, invalid);
    f.hooks.session_start({ reason: "fork", previousSessionFile }, f.ctx);
    assert.equal(f.hooks.tool_result(event("new"), f.ctx), undefined);
    assert.equal(f.boundary("item4"), undefined);
    assert.equal(f.notice(), undefined);
    assert.ok((await f.execute({ action: "read", target: "ingress:historic" })).details.error);
    assert.ok((await f.execute({ toolCallId: "historic" }, "read", "live_compact_recall")).details.error);
  }
  assert.equal([...shadowRecords("test", f.shadow)].length, 1);
});

const workingAnchor = () => ({
  role: "user", source: { kind: "plugin:windows-computer-use", form: "working-anchor" },
  content: text("[Working Anchor] current window"),
});

test("verified working anchors leave work active, preserve pairs and pass through an L3 range untouched", async t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  f.user("request");
  f.round("a");
  f.entries.push({ sourceEntry: { id: "anchor" }, messages: [workingAnchor()] });
  f.assistant("b", [call("b")]);
  f.entries.push({ sourceEntry: { id: "during" }, messages: [workingAnchor()] });
  f.result("b", text(raw));
  f.entries.push({ sourceEntry: { id: "after" }, messages: [workingAnchor()] });
  const groups = groupsOf(f.entries.map(e => ({ sourceId: e.sourceEntry.id, message: e.messages[0] })));
  const inventory = inventoryContext(groups);
  assert.deepEqual(inventory.completedNodes, []);
  assert.deepEqual(inventory.activeWorkNodes.map(g => g.id), ["ra", "rb"]);
  f.user("next");
  assert.match(f.notice(), /ra\.\.rb/);
  const { drafts } = await submit(f, [{ start_id: "ra", end_id: "rb", text: "done" }]);
  assert.deepEqual(drafts.map(e => e.targetId), ["a", "resa", "b", "resb"]);
});

test("L3 protects user lookalikes, unknown plugin sources and mixed anchors", () => {
  const work = { role: "assistant", content: text("x".repeat(5000)) };
  for (const message of [
    { role: "user", content: "[Working Anchor]" },
    { ...workingAnchor(), source: { kind: "plugin:other", form: "working-anchor" } },
    { ...workingAnchor(), source: { kind: "plugin:windows-computer-use", form: "other" } },
    { ...workingAnchor(), content: [...workingAnchor().content, ...text("real request")] },
    { ...workingAnchor(), content: [{ type: "image" }] },
  ]) {
    const { groups, grant } = rangeFixture([work, message, work]);
    assert.equal(groups[1].kind, "user");
    assert.throws(() => planFold(groups, grant, [{ start_id: "r000001", end_id: "r000003", text: null }]), /user turn/);
  }
});

for (const role of ["system", "custom"]) {
  test("a historical " + role + " between call and result isolates only that pair", async t => {
    const f = setup(t, { LOCAL_CUT: "0" });
    f.user("first");
    f.round("a");
    f.assistant("b", [call("b")]);
    f.entries.push({ sourceEntry: { id: "note" }, messages: [{ role, content: "note" }] });
    f.result("b", text(raw));
    f.round("c");
    f.user("next");
    const notice = f.notice();
    assert.match(notice, /ra \(/);
    assert.match(notice, /rc \(/);
    assert.doesNotMatch(notice, /rb \(/);
    const { drafts } = await submit(f, ["ra", "rc"].map(start_id => ({ start_id, text: null })));
    assert.deepEqual(drafts.map(d => d.targetId), ["a", "resa", "c", "resc"]);
  });
}

for (const stopReason of ["aborted", "error"]) {
  for (const name of ["bash", toolName]) {
    for (const turn of ["earlier", "same"]) {
      test(`L3 folds around a dropped ${stopReason} ${name} call in the ${turn} user turn`, async t => {
        const f = setup(t, { LOCAL_CUT: "0" });
        f.user("first");
        // The first block alone must not satisfy the urgent relief target.
        f.round("before", text("a".repeat(6000)));
        f.assistant("partial", [call("partial", name)], { stopReason });
        const [partial] = groupsOf([{ sourceId: "partial", message: f.entries.at(-1).messages[0] }]);
        assert.equal(partial.complete, false);
        f.round("after");
        if (turn === "earlier") f.user("next");
        else f.round("tail"); // Keep recent work protected in the active turn.

        const notice = f.notice();
        assert.match(notice, /rbefore \(/);
        assert.match(notice, /rafter \(/);
        assert.doesNotMatch(notice, /rpartial/);
        const { drafts } = await submit(f, [
          { start_id: "rbefore", text: "First step complete." },
          { start_id: "rafter", text: "Second step complete." },
        ]);
        assert.deepEqual(drafts.map(d => d.targetId), ["before", "resbefore", "after", "resafter"]);
        assert.match(textOf(drafts[0].replacement.content), /^First step complete\./);
        assert.match(textOf(drafts[2].replacement.content), /^Second step complete\./);
      });
    }
  }

  test(`a dropped ${stopReason} fold is incomplete and cannot run or consume a result`, () => {
    const partial = { sourceId: "partial", message: { role: "assistant", stopReason, content: [call("p", toolName)] } };
    const result = { sourceId: "result", message: { role: "toolResult", toolCallId: "p", toolName, content: text("ok") } };
    const groups = groupsOf([partial, result]);
    assert.deepEqual(groups.map(g => g.ids), [["partial"], ["result"]]);
    assert.equal(groups[0].complete, false);
    assert.equal(groups[0].maintenance, false);
    assert.throws(() => soloCall(groups.slice(0, 1), "p"), /Fold must be called alone/);
  });
}

test("a live sibling still pending at a dropped assistant blocks a solo fold even with a late result", () => {
  const groups = groupsOf([
    { sourceId: "live", message: { role: "assistant", content: [call("a"), call("b")] } },
    { sourceId: "resa", message: { role: "toolResult", toolCallId: "a", toolName: "bash", content: text("ok") } },
    { sourceId: "partial", message: { role: "assistant", stopReason: "aborted", content: [call("p")] } },
    { sourceId: "resb", message: { role: "toolResult", toolCallId: "b", toolName: "bash", content: text("late") } },
    { sourceId: "tool", message: { role: "assistant", content: [call("tool", toolName)] } },
  ]);
  assert.throws(() => soloCall(groups, "tool"), /Fold must be called alone/);
});

test("a result with the wrong tool name cannot release an interrupted call", async t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  f.user("first");
  f.assistant("b", [call("b")]);
  f.entries.push({ sourceEntry: { id: "note" }, messages: [{ role: "system", content: "note" }] });
  f.result("b", text(raw), "read");
  f.round("a");
  f.user("next");
  assert.match(f.notice(), /ra \(/);
  await assert.rejects(submit(f, [{ start_id: "ra", text: null }]), /alone/);
});

for (const failure of ["dropped edits", "custom_message", "expanded receipt",
  "missing projected result", "vetoed result", "aborted turn"]) {
  test("L3 backs off for 30 steps after " + failure + " while leaving new work eligible", async t => {
    const f = setup(t, { LOCAL_CUT: "0" });
    history(f);
    let invites = 0;
    for (let step = 0; step < 30; step++) {
      const id = "step" + step;
      f.ctx.getContextUsage = () => ({ tokens: 198000 + step, contextWindow: 200000 });
      const notice = f.notice();
      if (!notice) {
        f.assistant(id, text("ok"));
        f.boundary(id, { toolResultEntryIds: [] });
        continue;
      }
      assert.match(notice, /ritem0/);
      invites++;
      f.assistant(id, [contextCall(id, fold())]);
      const response = await f.execute(fold(), id);
      f.result(id, failure === "expanded receipt" ? text(raw + raw) : response.content, toolName);
      const entries = failure === "custom_message" ? [{ type: "custom_message", content: "status", display: true }] : [];
      // A later handler can omit the result at turn_end even though the
      // complete pair is in the next request's session projection.
      const contextEntries = f.entries.slice();
      if (failure === "missing projected result") contextEntries.pop();
      if (failure === "vetoed result") contextEntries.push({ ...contextEntries.pop(), messages: [] });
      const outcome = failure === "aborted turn" ? "aborted" : "completed";
      const drafts = f.boundary(id, { entries, context: { contextEntries }, outcome });
      if (failure === "dropped edits") assert.ok(drafts.entries.length);
      else assert.equal(drafts, undefined);
      // Pi's next projection deliberately contains none of the proposed edits.
    }
    assert.equal(invites, 1);
    assert.equal([...shadowRecords("test", f.shadow)].length, 1);
    const backoffs = readFileSync(f.log, "utf8").trim().split("\n").map(JSON.parse).filter(e => e.event === "fold_backoff");
    assert.deepEqual(backoffs.map(e => e.ranges), [1]);
    assert.match(await f.command("status"), /saved 0.*\nL2 cuts 0 · L3 folds 0/);
    f.entries[2].messages[0].content = text("changed " + raw);
    assert.match(f.notice(), /ritem0/);
  });
}

for (const stage of ["queued", "proposed"]) {
  test("L3 retains " + stage + " fold backoff only for the abandoned preset and budget", async t => {
    const f = setup(t, { LOCAL_CUT: "0" });
    history(f);
    assert.match(f.notice(), /ritem0/);
    f.assistant("tool", [contextCall("tool", fold())]);
    const response = await f.execute(fold(), "tool");
    f.result("tool", response.content, toolName);
    if (stage === "proposed") assert.ok(f.boundary("tool").entries.length);
    await f.command("preset experimental");
    assert.match(f.notice(), /ritem0/);
    await f.command("preset latest");
    assert.equal(f.notice(), undefined);
    assert.equal([...shadowRecords("test", f.shadow)].length, 1);
    f.ctx.getContextUsage = () => ({ tokens: 198000, contextWindow: 201000 });
    assert.match(f.notice(), /ritem0/);
  });
}

test("L3 rejects a net-negative first fold including thinking before writing an archive", async t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  f.user("old");
  f.assistant("work", text("a".repeat(4008)));
  f.user("now");
  assert.match(f.notice(), /rwork/);
  const args = fold("rwork");
  f.assistant("fold", [{ type: "thinking", thinking: "x".repeat(8000) }, contextCall("fold", args)]);
  await assert.rejects(f.execute(args, "fold"), /maintenance exchange/);
  f.result("fold", text("rejected"), toolName);
  assert.equal(f.boundary("fold"), undefined);
  assert.equal(f.notice(), undefined);
  assert.equal([...shadowRecords("test", f.shadow)].length, 0);
  assert.match(await f.command("status"), /saved 0.*\nL2 cuts 0 · L3 folds 0/);
});

test("L3 reports only net savings after a successful first exchange", async t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  f.user("old");
  f.assistant("work", text("a".repeat(4008)));
  f.user("now");
  assert.match(f.notice(), /rwork/);
  const { drafts } = await submit(f, fold("rwork").changes);
  const [exchange] = groupsOf(f.entries.slice(-2).map(e => ({ sourceId: e.sourceEntry.id, message: e.messages[0] })));
  const saved = 1002 - estimateTokens(textOf(drafts[0].replacement.content)) - exchange.tokens;
  f.apply(drafts);
  f.hooks.agent_settled({}, f.ctx);
  assert.ok((await f.command("status")).includes("saved " + saved + " ·"));
});

for (const [target, finalTokens] of [
  ["receipt", 2118], ["receipt", 1002], ["receipt", 318],
  ["checkpoint with thinking", 2118], ["checkpoint with thinking", 318],
]) {
  test("L3 remeasures a " + target + " expanded after turn_end to " + finalTokens + " total tokens", async t => {
    const f = setup(t, { LOCAL_CUT: "0" });
    f.user("old");
    f.assistant("work", text("a".repeat(4008)));
    f.user("now");
    assert.match(f.notice(), /rwork/);
    const args = fold("rwork");
    const id = "foldtool";
    f.assistant(id, [contextCall(id, args)], { usage: { input: 100, output: 125 } });
    const assistant = f.entries.at(-1).messages[0];
    const receipt = await f.execute(args, id);
    f.result(id, receipt.content, toolName);
    f.apply(f.boundary(id).entries);
    const measured = () => groupsOf(f.entries.map(e => ({ sourceId: e.sourceEntry.id, message: e.messages[0] })))
      .reduce((n, g) => g.kind === "user" ? n : n + g.tokens, 0);
    const initial = measured();
    assert.equal(1002 - initial, 883, "saving before the later handler expands the projection");
    const extra = (finalTokens - initial) * 4;
    if (target === "receipt") {
      f.entries.at(-1).messages[0].content[0].text += "x".repeat(extra);
    } else {
      const block = { type: "thinking", thinking: "" };
      block.thinking = "x".repeat(extra - JSON.stringify(block).length - 1);
      f.entries[1].messages[0].content.push(block);
    }
    assert.equal(measured(), finalTokens);
    // The exchange need not still be the last group when Pi confirms the edits.
    f.assistant("later", text("ok"));
    f.hooks.agent_settled({}, f.ctx);
    const net = 1002 - finalTokens;
    const status = await f.command("status");
    assert.ok(status.includes("saved " + Math.max(0, net) + " ·"), status);
    assert.ok(status.includes("L3 folds " + (net > 0 ? "1 (1 call)" : "0 (0 calls)")), status);
    f.ctx.model.contextWindow = 200000;
    assert.deepEqual(f.hooks.session_before_compact({
      reason: "threshold", branchEntries: [{ type: "message", id, message: assistant }],
    }, f.ctx), net > 0 ? { cancel: true } : undefined);
    const events = readFileSync(f.log, "utf8").trim().split("\n").map(JSON.parse);
    assert.deepEqual(events.filter(e => e.event === "fold_backoff").map(e => e.reason), net > 0 ? [] : ["exchange_cost"]);
    assert.equal(events.filter(e => e.event === "stage_fold").length, Number(net > 0));
  });
}

test("L3 does not defer native compaction when a loss-making fold reuses a successful call ID", async t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  f.ctx.getContextUsage = () => ({ tokens: 198000, contextWindow: 200000 });
  history(f, 2);
  const branchEntries = [];
  f.ctx.model.contextWindow = 200000;
  const threshold = () => f.hooks.session_before_compact({ reason: "threshold", branchEntries }, f.ctx);
  assert.match(f.notice(), /ritem0/);
  const first = await submit(f, fold("ritem0").changes, "first", "fold_1");
  f.apply(first.drafts);
  branchEntries.push({ type: "message", id: "first", message: first.assistant });
  assert.deepEqual(threshold(), { cancel: true });
  assert.match(f.notice(), /ritem1/);
  const second = await submit(f, fold("ritem1").changes, "second", "fold_1");
  f.apply(second.drafts);
  f.entries.at(-1).messages[0].content = text(raw + raw);
  branchEntries.push({ type: "message", id: "second", message: second.assistant });
  f.hooks.agent_settled({}, f.ctx);
  const events = readFileSync(f.log, "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(events.filter(e => e.event === "fold_backoff").map(e => e.reason), ["exchange_cost"]);
  assert.equal(events.filter(e => e.event === "stage_fold").length, 1);
  assert.equal(threshold(), undefined);
});

for (const failure of ["missing", "duplicated", "mismatched"]) {
  test("L3 cannot credit a " + failure + " projected maintenance receipt", async t => {
    const f = setup(t, { LOCAL_CUT: "0" });
    history(f);
    assert.ok(f.notice());
    const { drafts } = await submit(f, fold().changes);
    f.apply(drafts);
    const receipt = f.entries.at(-1).messages;
    if (failure === "missing") receipt.pop();
    else if (failure === "duplicated") receipt.push(receipt[0]);
    else receipt[0].toolCallId = "different";
    f.hooks.agent_settled({}, f.ctx);
    assert.match(await f.command("status"), /saved 0.*\nL2 cuts 0 · L3 folds 0/);
    assert.match(readFileSync(f.log, "utf8"), /"event":"fold_backoff","reason":"stale_boundary"/);
  });
}

test("253 high-pressure turns with unbackable L2 candidates warn once on turn 32", async t => {
  const f = setup(t, { KEEP_ROUNDS: "0", REQUIRE_BACKUP: "1", STAGE_FOLD: "0" });
  f.ctx.sessionManager.isPersisted = () => false;
  observeUi(f);
  const warnings = [];
  f.ctx.ui.notify = (message, level) => { if (level === "warning") warnings.push(message); };
  f.user("active");
  f.round("big");
  for (let i = 0; i < 253; i++) {
    const id = "step" + i;
    f.assistant(id, text("ok"));
    assert.equal(f.boundary(id, { toolResultEntryIds: [] }), undefined);
    assert.equal(warnings.length, i < 31 ? 0 : 1);
  }
  const events = readFileSync(f.log, "utf8").trim().split("\n").map(JSON.parse);
  const turns = events.filter(e => e.event === "turn");
  assert.equal(turns.length, 253);
  assert.ok(turns.every(e => e.candidates === 1 && e.accepted === 0));
  assert.equal(events.filter(e => e.event === "shadow" && e.result === "unavailable").length, 253);
  assert.match(warnings[0], /no progress for 32 turns.*high context pressure.*\/compact/);
  assert.match(await f.command("status"), /no-progress.*saved 0.*\nL2 cuts 0 · L3 folds 0/);
});

test("a vetoed L2 proposal cannot reset the warning streak", t => {
  const f = setup(t, { KEEP_ROUNDS: "0", STAGE_FOLD: "0" });
  observeUi(f);
  const warnings = [];
  f.ctx.ui.notify = message => warnings.push(message);
  f.user("active");
  for (let i = 0; i < 32; i++) {
    if (i === 31) f.round("big");
    f.assistant("step" + i, text("ok"));
    const proposed = f.boundary("step" + i, { toolResultEntryIds: [] });
    if (i === 31) assert.deepEqual(proposed.entries.map(e => e.targetId), ["resbig"]);
  }
  assert.deepEqual(warnings, [], "wait for the projected outcome");
  f.hooks.agent_settled({}, f.ctx);
  f.hooks.agent_settled({}, f.ctx);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /no progress for 32 turns/);
});

test("253 consecutive high-pressure turns without L2 candidates or L3 notices warn just once", async t => {
  const f = setup(t);
  const { status } = observeUi(f);
  const warnings = [];
  f.ctx.ui.notify = (message, level) => { if (level === "warning") warnings.push(message); };
  f.user("one");
  const step = i => {
    assert.equal(f.notice(), undefined);
    assert.equal(f.notice(), undefined);
    f.assistant("step" + i, text("ok"));
    assert.equal(f.boundary("step" + i, { toolResultEntryIds: [] }), undefined);
  };
  for (let i = 0; i < 253; i++) {
    step(i);
    assert.equal(warnings.length, i < 31 ? 0 : 1);
  }
  assert.match(warnings[0], /no progress.*high context pressure.*\/compact/);
  assert.doesNotMatch(status.at(-1), /L3-paused/);
  assert.match(await f.command("status"), /no-progress/);
  const turns = readFileSync(f.log, "utf8").trim().split("\n").map(JSON.parse).filter(e => e.event === "turn");
  assert.equal(turns.length, 253);
  assert.ok(turns.every(e => e.candidates === 0 && e.accepted === 0));
  f.ctx.getContextUsage = () => ({ tokens: 30000, contextWindow: 200000 });
  step("low");
  assert.doesNotMatch(status.at(-1), /no-progress/);
  f.ctx.getContextUsage = () => ({ tokens: 180000, contextWindow: 200000 });
  for (let i = 253; i < 285; i++) step(i);
  assert.equal(warnings.length, 2);
  f.hooks.session_compact({}, f.ctx);
  assert.doesNotMatch(status.at(-1), /no-progress/);
});

for (const delivery of ["message_start", "projection"]) {
  test("streaming user steer via " + delivery + " clears the turn pause but respects cooldown", async t => {
    const f = setup(t, { LOCAL_CUT: "0" });
    const { status } = observeUi(f);
    history(f);
    await rejectFold(f, "first");
    await rejectFold(f, "retry");
    assert.match(status.at(-1), /L3-paused/);
    const steer = message => {
      if (delivery === "message_start") f.hooks.message_start({ message }, f.ctx);
      f.entries.push({ sourceEntry: { id: "m" + f.entries.length }, messages: [message] });
    };
    steer(workingAnchor());
    for (let i = 0; i < 8; i++) {
      assert.equal(f.notice(), undefined);
      f.round("next" + i, text("ok"));
      f.boundary("next" + i);
    }
    assert.match(status.at(-1), /L3-paused/);
    steer({ role: "user", content: "please change direction" });
    assert.match(f.notice(), /ritem0/);
    assert.doesNotMatch(status.at(-1), /L3-paused/);
    await f.command("status");
    f.assistant("again", [call("again", toolName)]);
    await assert.rejects(f.execute(fold("runknown"), "again"), /Unknown start_id/);
    f.result("again", text("rejected"), toolName);
    f.boundary("again");
    steer({ role: "user", content: "one more request" });
    assert.equal(f.notice(), undefined);
    assert.match(status.at(-1), /L3-paused/);
  });
}

test("L3 search spans a synthetic wrap and maps the hit to both physical transcript lines", async t => {
  const f = setup(t, { LOCAL_CUT: "0", RECALL: "1" });
  f.user("old");
  f.assistant("work", text("a".repeat(998) + "NEEDLE" + "b".repeat(3400)));
  f.user("next");
  assert.match(f.notice(), /rwork/);
  const { drafts, queued: [target] } = await submit(f, fold("rwork").changes);
  f.apply(drafts);
  f.hooks.agent_settled({}, f.ctx);
  const query = "NEEDLE";
  const global = (await f.execute({ action: "find", query })).details.hits[0];
  assert.equal(global.toolCallId, target);
  const regex = (await f.execute({ pattern: "/needle/i" }, "legacy", "live_compact_recall")).details.hits[0];
  for (const hit of [global.matchLines[0], regex.matchLines[0],
    (await f.execute({ action: "find", target, query })).details.hits[0],
    (await f.execute({ action: "read", target: target + "#L3-L4", query })).details.hits[0]]) {
    assert.equal(hit.line, 3);
    assert.equal(hit.endLine, 4);
    assert.equal(hit.matchColumn, 998);
    assert.ok((hit.preview ?? hit.text).includes(query));
  }
  const lines = await f.execute({ action: "read", target: target + "#L3-L4" });
  assert.match(textOf(lines.content), /NE"\n"EDLE/);
  assert.deepEqual((await f.execute({ action: "find", target: target + "#L4", query })).details.hits, []);
});

test("global, targeted and group searches center long-line matches and report UTF-16 columns", async t => {
  const f = setup(t, { RECALL: "1" });
  const anchor = "BASE_ANCHOR_LOCAL";
  const prefix = "a".repeat(35999) + "😀" + "a".repeat(70);
  const suffix = "b".repeat(71) + "😀" + "c".repeat(390) + anchor;
  const line = (prefix + anchor + suffix).padEnd(72206, "z");
  assert.equal(line.length, 72206);
  for (const [id, body, query] of [["long", line, anchor], ["wide", "🔥".repeat(1000) + "q".repeat(513), "q".repeat(512)]]) {
    const index = body.indexOf(query);
    const target = "ingress:" + id;
    assert.equal(rememberOriginal({ targetId: target, toolCallId: target, archiveKind: "ingress", text: "head\n" + body },
      "test", f.shadow).status, "stored");
    f.assistant(id, text("head\n" + body));
    f.user("next-" + id);
    const found = await f.execute({ action: "find", query });
    const legacy = await f.execute({ pattern: query }, "legacy", "live_compact_recall");
    const grouped = await f.execute({ action: "find", queries: [query] });
    for (const hit of [found.details.hits[0].matchLines[0], legacy.details.hits[0].matchLines[0],
      grouped.details.matches[0], (await f.execute({ action: "find", target, query })).details.hits[0],
      (await f.execute({ action: "read", target, query })).details.hits[0]]) {
      const snippet = hit.preview ?? hit.text ?? hit.cue;
      assert.equal(hit.line, 2);
      assert.equal(hit.matchColumn, index);
      assert.equal(hit.more, true);
      assert.ok(snippet.isWellFormed());
      assert.ok(snippet.includes(query));
      if (id === "long") assert.equal(snippet.indexOf(query), 70);
    }
  }
});

test("an unprofitable summary backs off just its own range before creating a backup", async t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  f.user("old");
  f.assistant("small", text("x".repeat(4000)));
  f.round("other");
  f.user("current");
  assert.match(f.notice(), /rsmall\.\.rother/);
  const args = { action: "fold", changes: [{ start_id: "rsmall", text: "y".repeat(4200) }] };
  f.assistant("failed", [contextCall("failed", args)]);
  await assert.rejects(f.execute(args, "failed"), /Insufficient net saving/);
  f.result("failed", text("rejected"), toolName);
  f.boundary("failed");
  assert.equal([...shadowRecords("test", f.shadow)].length, 0);
  const retry = f.notice();
  assert.match(retry, /rother/);
  assert.doesNotMatch(retry, /rsmall/);
  f.apply((await submit(f, fold("rother").changes)).drafts);
  f.hooks.agent_settled({}, f.ctx);
  assert.match(await f.command("status"), /L3 folds 1/);
});

test("failed ranges have a bounded lifetime and a changed capacity can reopen an offer", async t => {
  const f = setup(t, { LOCAL_CUT: "0" });
  history(f);
  assert.match(f.notice(), /ritem0/);
  await submit(f, fold().changes);
  for (let step = 0; step < 32; step++) {
    assert.equal(f.notice(), undefined);
    f.assistant("step" + step, text("ok"));
    f.boundary("step" + step, { toolResultEntryIds: [] });
  }
  assert.match(f.notice(), /ritem0/);
  await submit(f, fold().changes, "second");
  assert.equal(f.notice(), undefined);
  f.ctx.getContextUsage = () => ({ tokens: 198000, contextWindow: 201000 });
  assert.match(f.notice(), /ritem0/);
});

test("unavailable usage, aborts, and L2 progress break the high-pressure warning streak", t => {
  const f = setup(t, { KEEP_ROUNDS: "0", STAGE_FOLD: "0" });
  observeUi(f);
  const warnings = [];
  f.ctx.ui.notify = message => warnings.push(message);
  const high = f.ctx.getContextUsage;
  f.user("active");
  let next = 0;
  const step = (outcome = "completed") => {
    const id = "step" + next++;
    f.assistant(id, text("ok"));
    return f.boundary(id, { outcome, toolResultEntryIds: [] });
  };
  const quiet = () => {
    for (let i = 0; i < 31; i++) step();
    assert.equal(warnings.length, 0);
  };
  quiet();
  f.ctx.getContextUsage = () => undefined;
  step();
  f.ctx.getContextUsage = high;
  quiet();
  step("aborted");
  quiet();
  // Save more than the gap between 182K and 85% of the 183,616 usable tokens.
  f.round("big", text(raw + raw));
  f.apply(step().entries);
  f.hooks.agent_settled({}, f.ctx);
  // Until Pi refreshes the snapshot, the confirmed cut puts usage below pressure.
  quiet();
  step();
  assert.equal(warnings.length, 0);
  f.ctx.getContextUsage = () => ({ ...high(), tokens: 182001 });
  quiet();
  step();
  assert.equal(warnings.length, 1);
});
