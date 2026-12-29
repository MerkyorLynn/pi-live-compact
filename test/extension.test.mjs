import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import piLiveCompact from "../src/extension.js";

const root = mkdtempSync(join(tmpdir(), "pi-lc-extension-"));
process.env.PI_LIVE_COMPACT_SHADOW = join(root, "shadow");
process.env.PI_LIVE_COMPACT_LOG = join(root, "events.jsonl");
process.env.PI_LIVE_COMPACT_START = "20000";
process.env.PI_LIVE_COMPACT_GUARD_USER_SPANS = "0";

function user(id) {
  return { sourceEntry: { id: `user-${id}` }, messages: [{ role: "user", content: id }] };
}

function round(id, text = "x".repeat(8000)) {
  return [
    {
      sourceEntry: { id: `${id}-assistant` },
      messages: [{ role: "assistant", content: [{ type: "toolCall", id, name: "bash", arguments: { command: id } }] }],
    },
    {
      sourceEntry: { id },
      messages: [{ role: "toolResult", toolCallId: id, toolName: "bash", content: [{ type: "text", text }], isError: false }],
    },
  ];
}

function contextEntries() {
  return [
    user("old"),
    ...round("old-1"),
    ...round("old-2"),
    ...round("old-3"),
    ...round("old-4"),
    user("current"),
    ...round("current-1", "short"),
  ];
}

function setup() {
  const handlers = {};
  piLiveCompact({ on(name, handler) { handlers[name] = handler; }, registerTool() {} });
  const ctx = {
    getContextUsage: () => ({ tokens: 20000, contextWindow: 200000 }),
    sessionManager: {
      getSessionId: () => "extension-test-session",
      buildSessionProjection: () => { throw new Error("event context should be used"); },
    },
  };
  return { handlers, ctx };
}

test("uses the boundary projection and returns a context edit", async () => {
  const { handlers, ctx } = setup();
  const result = await handlers.turn_end({
    outcome: "completed",
    message: { stopReason: "toolUse" },
    entries: [],
    toolResultEntryIds: ["current-1"],
    context: { contextEntries: contextEntries() },
  }, ctx);
  assert.equal(result.entries.length, 2);
  assert.deepEqual(result.entries.map((entry) => entry.type), ["context_edit", "context_edit"]);
  assert.deepEqual(result.entries.map((entry) => entry.targetId), ["old-1", "old-2"]);
});

test("fails closed when usage is unknown", async () => {
  const { handlers, ctx } = setup();
  const result = await handlers.turn_end({
    outcome: "completed",
    message: { stopReason: "toolUse" },
    entries: [],
    toolResultEntryIds: ["current-1"],
    context: { contextEntries: contextEntries() },
  }, { ...ctx, getContextUsage: () => ({ tokens: null, contextWindow: 200000 }) });
  assert.equal(result, undefined);
});

test("skips the turn after native compaction and length stops", async () => {
  const { handlers, ctx } = setup();
  await handlers.session_compact({ reason: "threshold", willRetry: false }, ctx);
  const afterCompact = await handlers.turn_end({ outcome: "completed", message: { stopReason: "toolUse" }, entries: [], toolResultEntryIds: ["current-1"], context: { contextEntries: contextEntries() } }, ctx);
  assert.equal(afterCompact, undefined);
  const length = await handlers.turn_end({ outcome: "completed", message: { stopReason: "length" }, entries: [], toolResultEntryIds: ["current-1"], context: { contextEntries: contextEntries() } }, ctx);
  assert.equal(length, undefined);
});

test("keeps skipping a split-turn projection until a new user message", async () => {
  const { handlers, ctx } = setup();
  const noUser = [
    { sourceEntry: { id: "compact", type: "compaction" }, messages: [{ role: "compactionSummary", content: "summary" }] },
    ...contextEntries().filter((entry) => entry.messages?.[0]?.role !== "user"),
  ];
  await handlers.session_compact({ reason: "threshold", willRetry: false }, ctx);
  assert.equal(await handlers.turn_end({ outcome: "completed", message: { stopReason: "toolUse" }, entries: [], toolResultEntryIds: ["current-1"], context: { contextEntries: noUser } }, ctx), undefined);
  assert.equal(await handlers.turn_end({ outcome: "completed", message: { stopReason: "toolUse" }, entries: [], toolResultEntryIds: ["current-1"], context: { contextEntries: noUser } }, ctx), undefined);
  const resumed = await handlers.turn_end({ outcome: "completed", message: { stopReason: "toolUse" }, entries: [], toolResultEntryIds: ["current-1"], context: { contextEntries: contextEntries() } }, ctx);
  assert.equal(resumed, undefined);
  assert.ok((await handlers.turn_end(boundary(), ctx))?.entries?.length);
});

test("does not leave compaction state stuck after an error turn", async () => {
  const { handlers, ctx } = setup();
  const noUser = [
    { sourceEntry: { id: "compact", type: "compaction" }, messages: [{ role: "compactionSummary", content: "summary" }] },
    ...contextEntries().filter((entry) => entry.messages?.[0]?.role !== "user"),
  ];
  await handlers.session_compact({ reason: "threshold", willRetry: false }, ctx);
  assert.equal(await handlers.turn_end({ outcome: "error", message: { stopReason: "error" }, entries: [], toolResultEntryIds: ["current-1"], context: { contextEntries: noUser } }, ctx), undefined);
  assert.equal(await handlers.turn_end({ outcome: "completed", message: { stopReason: "toolUse" }, entries: [], toolResultEntryIds: ["current-1"], context: { contextEntries: noUser } }, ctx), undefined);
});

test("writes bounded telemetry without affecting the handler", async () => {
  const events = readFileSync(process.env.PI_LIVE_COMPACT_LOG, "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(events.some((event) => event.event === "turn"));
  assert.ok(events.some((event) => event.reason === "usage_unknown"));
  assert.ok(events.some((event) => event.reason === "after_compact"));
  assert.ok(events.some((event) => event.reason === "compacted_no_user"));
  const { handlers, ctx } = setup();
  await handlers.turn_end({ outcome: "completed", message: { stopReason: "length" }, entries: [], toolResultEntryIds: ["current-1"], context: { contextEntries: contextEntries() } }, ctx);
  await handlers.session_compact_failed({ reason: "overflow", errorMessage: "test failure", aborted: false, willRetry: false }, ctx);
  const updated = readFileSync(process.env.PI_LIVE_COMPACT_LOG, "utf8").trim().split("\n").map(JSON.parse);
  assert.ok(updated.some((event) => event.reason === "stop_length"));
  assert.ok(updated.some((event) => event.event === "compact_failed" && event.error === "test failure"));
});

test("does not persist shadow plaintext for an in-memory session", async () => {
  const privacyRoot = mkdtempSync(join(tmpdir(), "pi-lc-extension-privacy-"));
  const previousShadow = process.env.PI_LIVE_COMPACT_SHADOW;
  process.env.PI_LIVE_COMPACT_SHADOW = privacyRoot;
  const { handlers, ctx } = setup();
  try {
    const result = await handlers.turn_end({
      outcome: "completed",
      message: { stopReason: "toolUse" },
      entries: [],
      toolResultEntryIds: ["current-1"],
      context: { contextEntries: contextEntries() },
    }, {
      ...ctx,
      sessionManager: {
        ...ctx.sessionManager,
        isPersisted: () => false,
      },
    });
    assert.ok(result?.entries?.length);
  } finally {
    if (previousShadow === undefined) delete process.env.PI_LIVE_COMPACT_SHADOW;
    else process.env.PI_LIVE_COMPACT_SHADOW = previousShadow;
  }
  assert.equal(existsSync(join(privacyRoot, "v2")), false);
  assert.equal(existsSync(join(privacyRoot, "v3")), false);
});

function boundary(overrides = {}) {
  return {
    outcome: "completed", turnIndex: 1, message: { stopReason: "toolUse" },
    entries: [], toolResultEntryIds: ["current-1"], context: { contextEntries: contextEntries() }, ...overrides,
  };
}

function loggedEvents() {
  return readFileSync(process.env.PI_LIVE_COMPACT_LOG, "utf8").trim().split("\n").map(JSON.parse);
}

test("logs unsupported_host once and disables the unsupported session", () => {
  const { handlers, ctx } = setup();
  const count = () => loggedEvents().filter((event) => event.event === "unsupported_host").length;
  const before = count();
  assert.equal(handlers.turn_end(boundary({ toolResultEntryIds: undefined }), ctx), undefined);
  assert.equal(handlers.turn_end(boundary(), ctx), undefined);
  assert.equal(count(), before + 1);
  handlers.session_start({}, ctx);
  assert.equal(handlers.turn_end(boundary(), ctx)?.entries.length, 2);
});

test("preserves earlier proposals and blacklists edits discarded at three consecutive boundaries", () => {
  const { handlers, ctx } = setup();
  const earlier = { type: "custom_message", customType: "fixture", content: "earlier proposal", display: false };
  for (let turnIndex = 1; turnIndex <= 3; turnIndex++) {
    const { entries } = handlers.turn_end(boundary({ turnIndex, entries: [earlier] }), ctx);
    assert.equal(entries[0], earlier);
    assert.deepEqual(entries.slice(1).map((edit) => edit.targetId), ["old-1", "old-2"]);
    assert.ok(entries.slice(1).every((edit) => Array.isArray(edit.replacement.content)));
  }
  assert.equal(handlers.turn_end(boundary({ turnIndex: 4 }), ctx), undefined);
  assert.deepEqual(loggedEvents().filter((event) => event.event === "edit_not_applied" && event.targetId === "old-1")
    .map(({ attempts, blacklisted }) => [attempts, blacklisted]), [[1, false], [2, false], [3, true]]);
});

test("does not skip a turn after failed compaction", () => {
  for (const aborted of [false, true]) {
    for (const willRetry of [false, true]) {
      const { handlers, ctx } = setup();
      handlers.session_compact_failed({ reason: "overflow", aborted, willRetry }, ctx);
      assert.equal(handlers.turn_end(boundary(), ctx)?.entries.length, 2);
    }
  }
});

test("strict backup mode stops unavailable cuts", () => {
  const { handlers, ctx } = setup();
  ctx.sessionManager.isPersisted = () => false;
  process.env.PI_LIVE_COMPACT_REQUIRE_BACKUP = "1";
  try {
    assert.equal(handlers.turn_end(boundary(), ctx), undefined);
  } finally {
    delete process.env.PI_LIVE_COMPACT_REQUIRE_BACKUP;
  }
});

test("settle sweep and recall are opt-in and settle returns only entries", () => {
  const tools = [];
  const handlers = {};
  const api = { on(name, handler) { handlers[name] = handler; }, registerTool(tool) { tools.push(tool); } };
  piLiveCompact(api);
  assert.equal(handlers.agent_before_settle, undefined);
  assert.deepEqual(tools.map(t => t.name), ["live_compact_context"]);
  process.env.PI_LIVE_COMPACT_SETTLE_SWEEP = "1";
  process.env.PI_LIVE_COMPACT_RECALL = "1";
  try {
    piLiveCompact(api);
    const { ctx } = setup();
    const missed = boundary({ message: { stopReason: "length" } });
    assert.equal(handlers.turn_end(missed, ctx), undefined);
    const { context, entries } = missed;
    const result = handlers.agent_before_settle({ context, entries, outcome: "completed" }, ctx);
    assert.deepEqual(Object.keys(result), ["entries"]);
    const replacements = new Map(result.entries.map((edit) => [edit.targetId, edit.replacement.content]));
    const applied = context.contextEntries.map((entry) => replacements.has(entry.sourceEntry.id)
      ? { ...entry, messages: [{ ...entry.messages[0], content: replacements.get(entry.sourceEntry.id) }] }
      : entry);
    assert.equal(handlers.agent_before_settle({ context: { contextEntries: applied }, entries, outcome: "completed" }, ctx), undefined);
    assert.equal(tools.at(-1).name, "live_compact_recall");
  } finally {
    delete process.env.PI_LIVE_COMPACT_SETTLE_SWEEP;
    delete process.env.PI_LIVE_COMPACT_RECALL;
  }
});

test("cut telemetry provides metadata and estimates for each proposed edit", () => {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const { handlers, ctx } = setup();
  const before = loggedEvents().length;
  handlers.turn_end(boundary({ turnIndex: 12 }), ctx);
  const cuts = loggedEvents().slice(before).filter((event) => event.event === "cut");
  assert.equal(cuts.length, 2);
  assert.ok(cuts.every((event) => event.originalTokens > event.cardTokens && event.tailTokens > 0
    && event.turnIndex === 12 && event.backup === "exists" && event.version === version));
  assert.ok(cuts[0].tailTokens > cuts[1].tailTokens);
});

test("retaining zero rounds still protects current unread tool results", () => {
  const { handlers, ctx } = setup();
  const projection = [user("read-next"), ...round("old-1"), ...round("unread")];
  const previous = process.env.PI_LIVE_COMPACT_KEEP_ROUNDS;
  process.env.PI_LIVE_COMPACT_KEEP_ROUNDS = "0";
  try {
    const result = handlers.turn_end(boundary({ toolResultEntryIds: ["unread"], context: { contextEntries: projection } }), ctx);
    assert.deepEqual(result.entries.map((entry) => entry.targetId), ["old-1"]);
  } finally {
    if (previous === undefined) delete process.env.PI_LIVE_COMPACT_KEEP_ROUNDS;
    else process.env.PI_LIVE_COMPACT_KEEP_ROUNDS = previous;
  }
});

test("yields to an earlier compaction draft and skips a previously edited target", () => {
  const { handlers, ctx } = setup();
  const compaction = { type: "compaction", summary: "earlier", firstKeptEntryId: "old-3", tokensBefore: 20000 };
  assert.equal(handlers.turn_end(boundary({ entries: [compaction] }), ctx), undefined);
  const earlier = { type: "context_edit", targetId: "old-1", replacement: { content: [{ type: "text", text: "earlier" }] } };
  const result = handlers.turn_end(boundary({ entries: [earlier] }), ctx);
  assert.equal(result.entries[0], earlier);
  assert.deepEqual(result.entries.slice(1).map((entry) => entry.targetId), ["old-2"]);
});

test("successful compaction skips the first eligible turn after abort and length stops", () => {
  const { handlers, ctx } = setup();
  handlers.session_compact({ reason: "threshold" }, ctx);
  assert.equal(handlers.turn_end(boundary({ outcome: "aborted" }), ctx), undefined);
  assert.equal(handlers.turn_end(boundary({ message: { stopReason: "length" } }), ctx), undefined);
  assert.equal(handlers.turn_end(boundary(), ctx), undefined);
  assert.equal(handlers.turn_end(boundary(), ctx)?.entries.length, 2);
});

test("preserves post-compaction skip until a completed eligible projection", () => {
  const { handlers, ctx } = setup();
  handlers.session_compact({ reason: "threshold" }, ctx);
  for (const usage of [null, { tokens: 10000, contextWindow: 200000 }]) {
    assert.equal(handlers.turn_end(boundary(), { ...ctx, getContextUsage: () => usage }), undefined);
  }
  assert.equal(handlers.turn_end(boundary({ entries: [{ type: "compaction" }] }), ctx), undefined);
  assert.equal(handlers.turn_end(boundary(), ctx), undefined);
  assert.ok(handlers.turn_end(boundary(), ctx)?.entries.length);
});

test("an external owner suppresses both boundaries, resumes only on a local turn", (t) => {
  const previous = process.env.PI_LIVE_COMPACT_SETTLE_SWEEP;
  process.env.PI_LIVE_COMPACT_SETTLE_SWEEP = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_LIVE_COMPACT_SETTLE_SWEEP;
    else process.env.PI_LIVE_COMPACT_SETTLE_SWEEP = previous;
  });
  const { handlers, ctx } = setup();
  const routed = { ...ctx, model: { baseUrl: "http://localhost:8787/bili/https://example.org/v1" } };
  const first = boundary();
  assert.equal(handlers.turn_end(first, routed), undefined);
  assert.equal(handlers.agent_before_settle(first, routed), undefined);
  assert.equal(handlers.agent_before_settle(first, ctx), undefined);
  assert.ok(handlers.turn_end(first, ctx)?.entries.length);
});

test("Billion keeps existing cards readable and pins their session without creating new backups", async (t) => {
  const { rememberOriginal } = await import("../src/shadow.mjs");
  const folder = mkdtempSync(join(tmpdir(), "pi-existing-cards-"));
  const previous = { ...process.env };
  t.after(() => {
    for (const name of ["PI_LIVE_COMPACT_OWNER", "PI_LIVE_COMPACT_RECALL", "PI_LIVE_COMPACT_SHADOW", "PI_LIVE_COMPACT_SHADOW_MAX_MB"]) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  });
  Object.assign(process.env, { PI_LIVE_COMPACT_OWNER: "billion", PI_LIVE_COMPACT_RECALL: "1",
    PI_LIVE_COMPACT_SHADOW: folder, PI_LIVE_COMPACT_SHADOW_MAX_MB: "0.001" });
  const text = "a historical tool result\n".repeat(100);
  const first = rememberOriginal({ targetId: "original", toolCallId: "old-call", text }, "returning", folder);
  assert.equal(first.status, "stored");
  const hooks = {};
  let tool;
  piLiveCompact({ on: (name, handler) => { hooks[name] = handler; }, registerTool: (value) => { tool = value; } });
  const ctx = { getContextUsage: () => ({ tokens: 50000, contextWindow: 200000 }), sessionManager: { getSessionId: () => "returning", isPersisted: () => true } };
  hooks.session_start({}, ctx);
  try {
    rememberOriginal({ targetId: "other", text }, "different", folder);
    assert.equal(hooks.turn_end(boundary(), ctx), undefined);
    const result = await tool.execute("read-back", { toolCallId: "old-call" }, undefined, undefined, ctx);
    assert.ok(result.content[0].text.endsWith(text));
    assert.ok(existsSync(first.path));
  } finally { hooks.session_shutdown({}, ctx); }
});

test("persisted session fails closed when shadow is unavailable unless explicitly opted out", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-lc-unwritable-"));
  const blocked = join(dir, "not-a-dir");
  const prevShadow = process.env.PI_LIVE_COMPACT_SHADOW;
  const prevReq = process.env.PI_LIVE_COMPACT_REQUIRE_BACKUP;
  t.after(() => {
    process.env.PI_LIVE_COMPACT_SHADOW = prevShadow;
    if (prevReq === undefined) delete process.env.PI_LIVE_COMPACT_REQUIRE_BACKUP;
    else process.env.PI_LIVE_COMPACT_REQUIRE_BACKUP = prevReq;
  });
  process.env.PI_LIVE_COMPACT_SHADOW = blocked;
  delete process.env.PI_LIVE_COMPACT_REQUIRE_BACKUP;
  return import("node:fs").then(({ writeFileSync }) => {
    writeFileSync(blocked, "blocker");
    const { handlers, ctx } = setup();
    assert.equal(handlers.turn_end(boundary(), ctx), undefined);
    process.env.PI_LIVE_COMPACT_REQUIRE_BACKUP = "0";
    assert.equal(handlers.turn_end(boundary(), ctx)?.entries.length, 2);
  });
});

test("cards omit absolute shadow path when live_compact_recall is registered", (t) => {
  const prev = process.env.PI_LIVE_COMPACT_RECALL;
  process.env.PI_LIVE_COMPACT_RECALL = "1";
  t.after(() => {
    if (prev === undefined) delete process.env.PI_LIVE_COMPACT_RECALL;
    else process.env.PI_LIVE_COMPACT_RECALL = prev;
  });
  const { handlers, ctx } = setup();
  const res = handlers.turn_end(boundary(), ctx);
  assert.equal(res.entries.length, 2);
  for (const edit of res.entries) {
    const text = edit.replacement.content.at(-1).text;
    assert.doesNotMatch(text, new RegExp(process.env.PI_LIVE_COMPACT_SHADOW.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(text, /live_compact_recall/);
  }
});

test("multi-message projection entry does not falsely blacklist an applied card", () => {
  const { handlers, ctx } = setup();
  const first = handlers.turn_end(boundary({ turnIndex: 1 }), ctx);
  assert.equal(first.entries.length, 2);
  const replacements = new Map(first.entries.map((e) => [e.targetId, e.replacement.content]));
  const expanded = contextEntries().map((entry) => replacements.has(entry.sourceEntry.id)
    ? {
      ...entry,
      messages: [
        { ...entry.messages[0], content: replacements.get(entry.sourceEntry.id) },
        { role: "custom", content: [{ type: "text", text: "trailing projection note" }] },
      ],
    }
    : entry);
  const before = loggedEvents().length;
  assert.equal(handlers.turn_end(boundary({ turnIndex: 2, context: { contextEntries: expanded } }), ctx), undefined);
  assert.equal(loggedEvents().slice(before).filter((e) => e.event === "edit_not_applied").length, 0);
});

test("aborted turn with empty toolResultEntryIds preserves prior unread tool result protection", (t) => {
  const prevKeep = process.env.PI_LIVE_COMPACT_KEEP_ROUNDS;
  const prevSettle = process.env.PI_LIVE_COMPACT_SETTLE_SWEEP;
  process.env.PI_LIVE_COMPACT_KEEP_ROUNDS = "0";
  process.env.PI_LIVE_COMPACT_SETTLE_SWEEP = "1";
  t.after(() => {
    if (prevKeep === undefined) delete process.env.PI_LIVE_COMPACT_KEEP_ROUNDS;
    else process.env.PI_LIVE_COMPACT_KEEP_ROUNDS = prevKeep;
    if (prevSettle === undefined) delete process.env.PI_LIVE_COMPACT_SETTLE_SWEEP;
    else process.env.PI_LIVE_COMPACT_SETTLE_SWEEP = prevSettle;
  });
  const { handlers, ctx } = setup();
  const projection = [user("task"), ...round("old-1"), ...round("unread-1")];
  const r1 = handlers.turn_end(boundary({ turnIndex: 1, toolResultEntryIds: ["unread-1"], context: { contextEntries: projection } }), ctx);
  assert.deepEqual(r1.entries.map((e) => e.targetId), ["old-1"]);
  const afterR1 = projection.map((entry) => entry.sourceEntry.id === "old-1"
    ? { ...entry, messages: [{ ...entry.messages[0], content: r1.entries[0].replacement.content }] }
    : entry);
  assert.equal(handlers.turn_end(boundary({ turnIndex: 2, outcome: "aborted", toolResultEntryIds: [], context: { contextEntries: afterR1 } }), ctx), undefined);
  assert.equal(handlers.agent_before_settle({ outcome: "completed", entries: [], context: { contextEntries: afterR1 } }, ctx), undefined);
});

test("default adaptive guard skips active single-user task below pressure, batches completed task on next user, and cuts inside active task at pressure", (t) => {
  const prevGuard = process.env.PI_LIVE_COMPACT_GUARD_USER_SPANS;
  const prevStart = process.env.PI_LIVE_COMPACT_START;
  delete process.env.PI_LIVE_COMPACT_GUARD_USER_SPANS;
  delete process.env.PI_LIVE_COMPACT_START;
  t.after(() => {
    if (prevGuard === undefined) delete process.env.PI_LIVE_COMPACT_GUARD_USER_SPANS;
    else process.env.PI_LIVE_COMPACT_GUARD_USER_SPANS = prevGuard;
    if (prevStart === undefined) delete process.env.PI_LIVE_COMPACT_START;
    else process.env.PI_LIVE_COMPACT_START = prevStart;
  });
  const { handlers, ctx } = setup();
  const oneTask = [user("t1"), ...round("a1"), ...round("a2"), ...round("a3"), ...round("a4"), ...round("a5")];
  const lowCtx = { ...ctx, getContextUsage: () => ({ tokens: 400_000, contextWindow: 1_000_000 }) };
  // Below 75% of the usable budget the two most recent user spans are protected.
  assert.equal(handlers.turn_end(boundary({ turnIndex: 1, toolResultEntryIds: ["a5"], context: { contextEntries: oneTask } }), lowCtx), undefined);
  // At medium pressure only the active user span remains guarded.
  const twoTasks = [...oneTask, user("t2"), ...round("b1"), ...round("b2"), ...round("b3"), ...round("b4")];
  const followUp = boundary({ turnIndex: 2, toolResultEntryIds: ["b4"], context: { contextEntries: twoTasks } });
  assert.equal(handlers.turn_end(followUp, lowCtx), undefined);
  const r2 = handlers.turn_end(followUp, { ...ctx, getContextUsage: () => ({ tokens: 800_000, contextWindow: 1_000_000 }) });
  assert.deepEqual(r2.entries.map((e) => e.targetId), ["a1", "a2", "a3", "a4", "a5"]);
  // Inside the braking band, retain the latest three rounds regardless of task.
  const highCtx = { ...ctx, getContextUsage: () => ({ tokens: 980_000, contextWindow: 1_000_000 }) };
  const r3 = handlers.turn_end(boundary({ turnIndex: 3, toolResultEntryIds: ["a5"], context: { contextEntries: oneTask } }), highCtx);
  assert.deepEqual(r3.entries.map((e) => e.targetId), ["a1", "a2"]);
  const lastTurn = loggedEvents().filter((e) => e.event === "turn").at(-1);
  assert.equal(lastTurn.guardUserSpans, 0);
  assert.equal(lastTurn.pressureTokens, Math.floor(0.85 * 983_616));
});

test("commandless Billion inline owns L1, L2 and L3 while both recall tools keep working", async t => {
  const { rememberOriginal, shadowRecords } = await import("../src/shadow.mjs");
  const changes = { BILLION_CONTEXT_NATIVE: "pi", PI_LIVE_COMPACT_RECALL: "1" };
  for (const [key, value] of Object.entries(changes)) {
    const before = process.env[key];
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
    process.env[key] = value;
  }
  const id = "inline";
  const shadow = process.env.PI_LIVE_COMPACT_SHADOW;
  const old = { targetId: "original", toolCallId: "historic", text: "preserved text" };
  assert.equal(rememberOriginal(old, id, shadow).status, "stored");
  const tools = {}, hooks = {};
  const registered = [{ name: "compress", sourceInfo: { path: "/node_modules/billion-context/dist/agent/pi-native.js" } }];
  piLiveCompact({
    getCommands: () => [], getAllTools: () => registered,
    on(name, handler) { hooks[name] = handler; },
    registerTool(tool) { tools[tool.name] = tool; },
  });
  const entries = contextEntries();
  const ctx = { getContextUsage: () => ({ tokens: 180000, contextWindow: 200000 }), sessionManager: {
    getSessionId: () => id, buildSessionProjection: () => ({ entries }),
  } };
  hooks.session_start({}, ctx);
  t.after(() => hooks.session_shutdown({}, ctx));
  const read = (name, args) => tools[name].execute("read", args, undefined, undefined, ctx);
  const ingress = { toolName: "read", toolCallId: "large", content: [{ type: "text", text: "x".repeat(250000) }] };
  assert.equal(hooks.tool_result(ingress, ctx), undefined);
  assert.equal(hooks.turn_end(boundary(), ctx), undefined);
  assert.equal(hooks.context({ messages: entries.flatMap(e => e.messages) }, ctx), undefined);
  await assert.rejects(read("live_compact_context", { action: "fold" }), /Billion Context/);
  for (const result of [await read("live_compact_recall", { toolCallId: "historic" }),
    await read("live_compact_context", { action: "read", target: "historic" })]) {
    assert.ok(result.content[0].text.endsWith(old.text));
  }
  assert.equal([...shadowRecords(id, shadow)].length, 1);
  registered.length = 0;
  assert.ok(hooks.tool_result(ingress, ctx));
  assert.ok(hooks.context({ messages: entries.flatMap(e => e.messages) }, ctx));
  assert.ok(hooks.turn_end(boundary(), ctx)?.entries.length);
});
