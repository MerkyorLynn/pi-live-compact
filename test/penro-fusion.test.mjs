import assert from "node:assert/strict";
import { readdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import piLiveCompact from "../src/extension.js";
import { estimateTokens, textOf } from "../src/plan.mjs";
import { appendOnlyReason, settings } from "../src/penro-route.js";
import { directory } from "../src/penro-directory.js";
import { groupsOf, makeGrant, planFold } from "../src/penro-fold.js";
import { PAUSED, PenroSessionController } from "../src/penro-session.js";
import { loadPreferences, readShadowRecord, shadowRecords } from "../src/shadow.mjs";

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
    getContextUsage: () => ({ tokens: 198000, contextWindow: 200000 }),
    sessionManager: { getSessionId: () => "test", buildSessionProjection: () => ({ entries }) },
  };
  const add = (id, message) => entries.push({ sourceEntry: { id }, messages: [message] });
  const user = id => add(id, { role: "user", content: id });
  const assistant = (id, content, extra = {}) => add(id, { role: "assistant", content, ...extra });
  const result = (id, content, name = "bash") => add("res" + id, { role: "toolResult", toolCallId: id, toolName: name, content });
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
  const f = setup(t, { INGRESS_OFFLOAD: "0", STAGE_FOLD: "false" });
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
  const f = setup(t, { CHUNK_MIN: "200" });
  f.ctx.getContextUsage = () => ({ tokens: 75000, contextWindow: 200000 });
  f.user("old");
  const preview = f.hooks.tool_result(event("one", "x".repeat(100000)), f.ctx);
  f.round("one", preview.content);
  f.user("new");
  f.round("two");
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
  history(f, 10);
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
    if (!i) f.notice();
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
  assert.equal(c.latest, 30000);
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
async function submit(f, changes, id = "tool") {
  f.assistant(id, [call(id, toolName)]);
  const response = await f.execute({ action: "fold", changes }, id);
  f.result(id, response.content, toolName);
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
  assert.match(f.notice(), /x000001/);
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
  assert.throws(() => planFold(partial.groups, partial.grant, changes), /Protected/);
  const { groups, grant } = foldFixture();
  assert.throws(() => planFold(groups, undefined, changes), /No current fold notice/);
  assert.throws(() => planFold(groups, grant, [
    { start_id: "r000001..r000001", text: "One" }, { start_id: "r000003..r000003", text: "Three" },
  ]), /work skips/);
  groups[1].complete = false;
  assert.throws(() => planFold(groups, grant, changes), /Protected/);
  groups[1].complete = true;
  groups[1].messages[0].content = text("changed");
  assert.throws(() => planFold(groups, grant, changes), /stale/);
});

test("a shorthand spanning a user turn fails before any archive is written", async t => {
  const f = setup(t);
  f.user("old");
  f.round("000001");
  f.user("next");
  f.round("000002");
  f.user("current");
  assert.match(f.notice(), /r000001[\s\S]*r000002/);
  await assert.rejects(submit(f, [{ start_id: "r000001..r000002", text: null }]), /Protected/);
  assert.deepEqual([...shadowRecords("test", f.shadow)], []);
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
  assert.throws(() => planFold(groups, grant, [{ start_id: "r000001..x000002", text: null }]), /Protected/);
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
  const guard = (reason, ...entries) => f.hooks.session_before_compact({
    reason, branchEntries: [{ type: "message", message: assistant }, ...entries],
  }, f.ctx);
  assert.equal(guard("manual"), undefined);
  assert.equal(guard("overflow"), undefined);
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
  assert.match(f.notice(), /xa[\s\S]+xb[\s\S]+xc/);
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
  const f = setup(t);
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
  const threshold = () => f.hooks.session_before_compact({ reason: "threshold", branchEntries: [{ message: assistant }] }, f.ctx);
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
  const f = setup(t);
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
  const f = setup(t);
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
  const f = setup(t, { RECALL: "1" });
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
  assert.ok(f.notice());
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
