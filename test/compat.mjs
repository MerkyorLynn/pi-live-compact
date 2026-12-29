import { checkSession } from "./pi-session.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import piLiveCompact from "../src/extension.js";
import { isCard } from "../src/plan.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const cache = join(root, ".compat");
const packageName = "@earendil-works/pi-coding-agent";
mkdirSync(cache, { recursive: true });

function npm(args) {
  const npmArgs = [...args, "--registry", "https://registry.npmjs.org"];
  const opts = {
    cwd: cache, encoding: "utf8", timeout: 60000, maxBuffer: 4 * 1024 * 1024,
  };
  const result = process.env.npm_execpath && existsSync(process.env.npm_execpath)
    ? spawnSync(process.execPath, [process.env.npm_execpath, ...npmArgs], opts)
    : process.platform === "win32"
      ? spawnSync("npm.cmd", npmArgs, { ...opts, shell: true })
      : spawnSync("npm", npmArgs, opts);
  if (result.status === 0) return result.stdout;
  const stderr = result.stderr?.split("\n").find((line) => /error/i.test(line));
  throw new Error(result.error?.code || stderr || `npm exited with status ${result.status}`);
}

function hostModule(version) {
  const tarball = join(cache, `earendil-works-pi-coding-agent-${version}.tgz`);
  const install = join(cache, version);
  const module = join(install, "node_modules", packageName, "dist/core/session-manager.js");
  if (process.env.npm_config_offline === "true" && existsSync(module)) return module;
  const network = ["--fetch-retries=1", "--fetch-timeout=15000"];
  if (!existsSync(tarball)) npm(["pack", `${packageName}@${version}`, "--ignore-scripts", ...network]);
  if (!existsSync(module)) {
    mkdirSync(install, { recursive: true });
    npm(["install", "--prefix", install, "--ignore-scripts", "--no-save", "--no-package-lock", "--no-audit", "--no-fund", ...network, tarball]);
  }
  return module;
}

async function checkHost({ buildSessionProjection, projectContextEntry }, core) {
  const entries = [];
  function append(entry, id) {
    entries.push({ ...entry, id, parentId: entries.at(-1)?.id ?? null, timestamp: "2026-11-28T00:00:00.000Z" });
  }
  append({ type: "message", message: { role: "user", content: "Run six tool rounds." } }, "user");
  const raw = "result line\n".repeat(700);
  for (let round = 1; round <= 6; round++) {
    const call = `call-${round}`;
    append({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: call, name: "bash", arguments: {} }] } }, call);
    append({ type: "message", message: { role: "toolResult", toolCallId: call, toolName: "bash", content: [{ type: "text", text: raw }] } }, `result-${round}`);
  }

  const boundary = (turnIndex) => ({
    outcome: "completed", turnIndex, toolResultEntryIds: ["result-6"], entries: [],
    context: { contextEntries: buildSessionProjection(entries, entries.at(-1).id, new Map(entries.map((entry) => [entry.id, entry]))).entries },
  });
  const handlers = {};
  piLiveCompact({ on(name, handler) { handlers[name] = handler; }, registerTool() {} });
  const ctx = {
    getContextUsage: () => ({ tokens: 145000, contextWindow: 200000 }),
    sessionManager: { getSessionId: () => "compat", isPersisted: () => false },
  };
  // Between 75% and the braking band, only the active user span stays protected.
  assert.equal(await handlers.turn_end(boundary(1), ctx), undefined);
  append({ type: "message", message: { role: "user", content: "Start a follow-up task." } }, "user-2");
  append({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "call-7", name: "bash", arguments: {} }] } }, "call-7");
  append({ type: "message", message: { role: "toolResult", toolCallId: "call-7", toolName: "bash", content: [{ type: "text", text: raw }] } }, "result-7");
  const boundary2 = (turnIndex) => ({
    outcome: "completed", turnIndex, toolResultEntryIds: ["result-7"], entries: [],
    context: { contextEntries: buildSessionProjection(entries, entries.at(-1).id, new Map(entries.map((entry) => [entry.id, entry]))).entries },
  });
  const first = boundary2(2);
  // Compare the L2 decision with the installed host's actual model input.
  const { convertToLlm } = await load(join(core, "messages.js"));
  const { estimateTokens } = await load(join(core, "compaction/compaction.js"));
  const body = "x".repeat(138076 * 4);
  const shell = { role: "bashExecution", command: "cat file", output: body };
  for (const suffix of [shell, { role: "branchSummary", summary: body },
    { role: "compactionSummary", summary: body }, { role: "custom", content: body, display: false }]) {
    const [converted] = convertToLlm([suffix]);
    const visible = estimateTokens(converted);
    assert.ok(visible >= 138076);
    const event = boundary2(2);
    event.context.contextEntries.push({ sourceId: "suffix", messages: [suffix] });
    assert.equal(await handlers.turn_end(event, ctx), undefined, suffix.role);
    const rows = readFileSync(process.env.PI_LIVE_COMPACT_LOG, "utf8").trim().split("\n").map(JSON.parse);
    const turn = rows.findLast(e => e.event === "turn");
    assert.equal(turn.reason, "cache_rewrite");
    assert.ok(turn.tailTokens >= visible, suffix.role);
  }
  const excluded = { ...shell, excludeFromContext: true };
  assert.deepEqual(convertToLlm([excluded]), []);
  first.context.contextEntries.push({ sourceId: "excluded", messages: [excluded] });
  const { entries: edits } = await handlers.turn_end(first, ctx);
  assert.deepEqual(edits.map((edit) => edit.targetId), ["result-1", "result-2", "result-3", "result-4"]);
  for (const edit of edits) {
    const source = entries.find((entry) => entry.id === edit.targetId);
    assert.ok(isCard(projectContextEntry(source, edit)[0].content));
    append(edit, `edit-${edit.targetId}`);
  }
  const second = boundary2(3);
  const projected = new Map(second.context.contextEntries.map((entry) => [entry.sourceEntry.id, entry.messages[0]]));
  // The protected seventh round is part of the three retained rounds.
  for (let round = 1; round <= 7; round++) assert.equal(isCard(projected.get("result-" + round).content), round <= 4);
  assert.deepEqual(projected.get("result-7").content, [{ type: "text", text: raw }]);
  assert.equal(await handlers.turn_end(second, ctx), undefined);
}

const load = path => import(pathToFileURL(path).href);

async function checkWire(version, scope, messages, outgoing) {
  for (const api of ["anthropic-messages", "openai-completions", "openai-responses", "google-generative-ai"]) {
    const { stream } = await load(join(scope, "pi-ai/dist/api", api + ".js"));
    const google = api === "google-generative-ai";
    const model = { id: google ? "gemini-2.5-flash" : api.startsWith("anthropic") ? "claude-sonnet-4-5" : "gpt-4o",
      provider: api.split("-")[0], api, baseUrl: "http://example.invalid", reasoning: false,
      input: ["text"], maxTokens: 16384, contextWindow: 128000 };
    async function intercept(messages) {
      let payload;
      let sent = false;
      await stream(model, { messages }, {
        apiKey: "offline", maxRetries: 0,
        // Pi 1.5.2 Google rejects custom fetch before onPayload runs.
        fetch: google ? undefined : () => { sent = true; throw Error("Transport disabled"); },
        onPayload(body) { payload = body; throw Error("Intercepted offline"); },
      }).result();
      assert.ok(payload && !sent, api);
      return payload.messages ?? payload.input ?? payload.contents;
    }
    // Verify the actual context callback after a tool result. The carrier
    // must survive conversion exactly once, outside the tool's data.
    const offered = await intercept(outgoing);
    const notice = offered.at(-1);
    assert.equal(notice.role, "user", api);
    const content = notice.content ?? notice.parts;
    assert.equal(typeof content === "string" ? content : content.at(-1).text, outgoing.at(-1).content, api);
    assert.equal(JSON.stringify(offered).match(/<live_compact_notice>/g)?.length, 1, api);
    assert.match(JSON.stringify(offered.at(-2)), /shadow:ingress:current/, api);
    const wire = await intercept(messages);
    const calls = [], results = [];
    for (const m of wire) {
      if (m.type === "function_call") calls.push(m.call_id);
      if (m.type === "function_call_output") results.push(m.call_id);
      if (m.role === "tool") results.push(m.tool_call_id);
      for (const c of m.tool_calls ?? []) calls.push(c.id);
      for (const part of m.parts ?? []) {
        if (part.functionCall) calls.push(part.functionCall.name);
        if (part.functionResponse) results.push(part.functionResponse.name);
      }
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b.type === "tool_use") calls.push(b.id);
        if (b.type === "tool_result") results.push(b.tool_use_id);
      }
    }
    assert.deepEqual(calls, google ? ["bash", "bash", "live_compact_context"] : ["between", "current", "foldcall"], api);
    assert.deepEqual(calls, results);
    assert.match(JSON.stringify(wire), /penro_directory/);
    assert.match(JSON.stringify(wire), /retained evidence/);
    assert.doesNotMatch(JSON.stringify(wire), /old raw evidence|discarded transcript|obsoleteCall|live_compact_notice/);
    console.log("PASS wire", version, api, "calls", calls.length, "results", results.length, "ephemeral notice, null elided");
  }
}

async function checkFold(version, host, core, scope, folder) {
  const { ExtensionRunner } = await load(join(core, "extensions/runner.js"));
  const { validateToolArguments } = await load(join(scope, "pi-ai/dist/utils/validation.js"));
  const { convertToLlm } = await load(join(core, "messages.js"));
  const manager = host.SessionManager.create(folder, join(folder, version));
  const ctx = { sessionManager: manager, getContextUsage: () => ({ tokens: 198000, contextWindow: 200000 }),
    model: { id: "gpt-4o", api: "openai-completions", provider: "openai" } };
  const handlers = new Map(), tools = new Map();
  piLiveCompact({ on(name, fn) { handlers.set(name, [fn]); }, registerTool(t) { tools.set(t.name, t); } });
  const runner = new ExtensionRunner([{ path: "fixture", handlers }], {}, folder, manager, {});
  runner.createContext = () => ctx;
  const tool = tools.get("live_compact_context");
  const validate = args => validateToolArguments(tool, { arguments: args, name: tool.name });
  assert.throws(() => validate({ action: "destroy" }));
  for (const flag of ["correction", "override"]) {
    const change = { start_id: "x1", text: "Revised fact", [flag]: true };
    assert.deepEqual(validate({ action: "fold", changes: [change] }).changes, [change]);
  }
  assert.throws(() => validate({ action: "fold", changes: [{ start_id: "r1" }] }));
  const message = (role, content, rest) => ({ role, content, timestamp: Date.now(), ...rest });
  const text = value => [{ type: "text", text: value }];
  const call = (id, name = "bash", args = {}) => ({ type: "toolCall", id, name, arguments: args });
  const assistant = content => message("assistant", content, { ...ctx.model, model: ctx.model.id, stopReason: "toolUse" });
  const result = (id, content, toolName = "bash") => message("toolResult", content, { toolCallId: id, toolName, isError: false });
  manager.appendMessage(message("user", "Complete earlier task"));
  const deleted = manager.appendMessage(assistant([call("obsoleteCall")]));
  const deletedResult = manager.appendMessage(result("obsoleteCall", text("discarded transcript\n".repeat(2000))));
  manager.appendMessage(assistant([call("between")]));
  manager.appendMessage(result("between", text("retained evidence\n".repeat(500))));
  const first = manager.appendMessage(assistant([call("old1"), call("old2")]));
  manager.appendMessage(result("old1", text("old raw evidence\n".repeat(4000))));
  manager.appendMessage(result("old2", text("more evidence")));
  const last = manager.appendMessage({ ...assistant(text("old raw evidence\n".repeat(500))), stopReason: "stop" });
  manager.appendMessage(message("user", "Next task"));
  manager.appendMessage(assistant([call("current")]));
  const ingress = await runner.emitToolResult({ type: "tool_result", toolName: "bash", toolCallId: "current",
    input: {}, content: text("large output\n".repeat(20000)), isError: false, details: { ok: true } });
  assert.match(ingress.content[0].text, /shadow:ingress:current/);
  manager.appendMessage(result("current", ingress.content));
  const original = manager.buildSessionProjection().messages;
  const outgoing = await runner.emitContext(original);
  // 'first' is an interior member of the completed block and remains
  // individually addressable even though only the endpoints are rendered.
  assert.ok(outgoing.at(-1).content.includes("r" + deleted + "..r" + last));
  assert.deepEqual(outgoing.slice(0, -1), original);
  assert.deepEqual(manager.buildSessionProjection().messages, original);
  const args = validate({ action: "replace", changes: [
    { start_id: "r" + deleted, text: null }, { start_id: "r" + first + "..r" + last, text: "Completed prior task." },
  ] });
  assert.equal(args.changes[0].text, null);
  const active = assistant([call("foldcall", tool.name, args)]);
  active.usage = { input: 198000, output: 70, cacheRead: 0, cacheWrite: 0 };
  const messageEntryId = manager.appendMessage(active);
  const response = await tool.execute("foldcall", args, undefined, undefined, ctx);
  const receipt = result("foldcall", response.content, tool.name);
  const toolResultEntryIds = [manager.appendMessage(receipt)];
  const boundary = await runner.emitBoundary({ type: "turn_end", message: active, messageEntryId,
    outcome: "completed", toolResultEntryIds, toolResults: [receipt], turnIndex: 2 }, drafts => {
    const preview = host.SessionManager.inMemory(folder, undefined, [manager.getHeader(), ...manager.getBranch()]);
    for (const d of drafts) preview.appendContextEdit(d.targetId, d.replacement);
    return { contextEntries: preview.buildSessionProjection().entries };
  });
  assert.ok(boundary.valid);
  assert.equal(boundary.entries.length, 6);
  for (const id of [deleted, deletedResult, last]) assert.equal(boundary.entries.find(d => d.targetId === id)?.replacement, null);
  for (const d of boundary.entries) {
    const projected = host.projectContextEntry(manager.getEntry(d.targetId), d);
    assert.equal(projected.length, d.targetId === first ? 1 : 0);
    manager.appendContextEdit(d.targetId, d.replacement);
  }
  const reopened = host.SessionManager.open(manager.getSessionFile());
  const projected = reopened.buildSessionProjection();
  assert.deepEqual(projected.messages, manager.buildSessionProjection().messages);
  assert.deepEqual(projected.messages.filter(m => m.role === "assistant").flatMap(m =>
    m.content.filter(b => b.type === "toolCall").map(b => b.id)), ["between", "current", "foldcall"]);
  assert.deepEqual(projected.messages.filter(m => m.role === "toolResult").map(m => m.toolCallId), ["between", "current", "foldcall"]);
  const read = await tool.execute("check", validate({ action: "read", target: response.details.queued[1] + "#L1-L10" }),
    undefined, undefined, { ...ctx, sessionManager: reopened });
  assert.match(read.content[0].text, /old raw evidence/);
  const removed = await tool.execute("check-null", validate({ action: "read", target: response.details.queued[0] + "#L1-L7" }),
    undefined, undefined, { ...ctx, sessionManager: reopened });
  assert.match(removed.content[0].text, /discarded transcript/);
  await checkWire(version, scope, convertToLlm(projected.messages), convertToLlm(outgoing));
  const beforeCompact = handlers.get("session_before_compact")[0];
  const branchEntries = reopened.getBranch();
  const { estimateProjectedContextTokens, estimateTokens, prepareCompaction, shouldCompact } = await load(join(core, "compaction/compaction.js"));
  ctx.model.contextWindow = 200000;
  assert.equal(beforeCompact({ reason: "threshold", branchEntries }, ctx), undefined, "198K still exceeds the native budget");
  ctx.getContextUsage = () => ({ tokens: estimateProjectedContextTokens(projected, branchEntries).tokens, contextWindow: 200000 });
  assert.deepEqual(beforeCompact({ reason: "threshold", branchEntries }, ctx), { cancel: true });
  assert.equal(beforeCompact({ reason: "manual", branchEntries }, ctx), undefined);
  // Keep the confirmed fold receipt, but add a real system update to the
  // projection. Pi's own estimator must still trigger native compaction.
  const count = messages => messages.reduce((n, m) => n + estimateTokens(m), 0);
  // P0-C: a tiny PNG has the same fixed cost as any other retained image.
  const png = { type: "image", mimeType: "image/png",
    data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };
  for (const role of ["user", "custom", "toolResult"]) {
    const sessionManager = host.SessionManager.inMemory(folder, undefined, [manager.getHeader()]);
    sessionManager.appendMessage(message("system", "s".repeat(160000 * 4)));
    const images = Array.from({ length: 20 }, () => png);
    sessionManager.appendMessage(role === "toolResult" ? result("png", images) :
      message(role, images, role === "custom" ? { customType: "png", display: true } : {}));
    sessionManager.appendMessage({ ...assistant([]), stopReason: "length" });
    const messages = sessionManager.buildSessionProjection().messages;
    const tokens = count(messages);
    assert.equal(estimateTokens(messages[1]), 24000, role);
    assert.equal(tokens, 184000, role);
    assert.ok(shouldCompact(tokens, 200000, { enabled: true, reserveTokens: 16384 }), role);
    const event = { reason: "threshold", branchEntries: sessionManager.getBranch() };
    assert.equal(beforeCompact(event, { ...ctx, sessionManager }), undefined, role);
  }
  console.log("PASS retained images", version, "user, custom, toolResult at 184000/200000");
  {
    const { SettingsManager } = await load(join(core, "settings-manager.js"));
    const model = { ...ctx.model, id: "small", contextWindow: 32768 };
    const sessionManager = host.SessionManager.inMemory(folder, undefined, [manager.getHeader()]);
    sessionManager.appendMessage(message("user", "u".repeat(1500 * 4)));
    sessionManager.appendMessage({ ...assistant(text("a".repeat(1500 * 4))), stopReason: "stop" });
    sessionManager.appendMessage(message("user", [...text("q".repeat(19000 * 4)), png]));
    sessionManager.appendMessage({ ...assistant([]), stopReason: "length" });
    sessionManager.appendModelChange(model.provider, model.id);
    const branchEntries = sessionManager.getBranch();
    const smallCtx = { ...ctx, model, sessionManager, getContextUsage: () => ({ tokens: 23200, contextWindow: 32768 }) };
    handlers.get("model_select")[0]({ model, previousModel: ctx.model }, smallCtx);
    for (const compaction of [{}, { reserveTokens: 4096, modelOverrides: { "openai/small": { reserveTokens: 16384 } } }]) {
      const settings = SettingsManager.inMemory({ compaction }).getCompactionSettings(model);
      assert.equal(settings.reserveTokens, 16384);
      const preparation = prepareCompaction(branchEntries, settings);
      assert.equal(preparation.tokensBefore, 23200);
      assert.equal(shouldCompact(preparation.tokensBefore, model.contextWindow, preparation.settings), true);
      assert.equal(beforeCompact({ reason: "threshold", branchEntries, preparation }, smallCtx), undefined);
    }
    console.log("PASS small window", version, "23200/32768, reserve 16384, default and model override");
  }
  for (const total of [186148, 186169]) {
    const sessionManager = host.SessionManager.inMemory(folder, undefined, [manager.getHeader(), ...manager.getBranch()]);
    const threshold = () => beforeCompact({ reason: "threshold", branchEntries: sessionManager.getBranch() },
      { ...ctx, sessionManager });
    assert.deepEqual(threshold(), { cancel: true });
    const system = message("system", "base", { sections: { instructions: "" } });
    if (total === 186169) system.toolsAdded = [{ name: "read", description: "Read", parameters: { type: "object" } }];
    const padding = "s".repeat(4 * (total - count(projected.messages) - estimateTokens(system)));
    if (system.toolsAdded) system.toolsAdded[0].description += padding;
    else system.sections.instructions = padding;
    sessionManager.appendMessage(system);
    const tokens = count(sessionManager.buildSessionProjection().messages);
    assert.equal(tokens, total);
    assert.ok(shouldCompact(tokens, 200000, { enabled: true, reserveTokens: 16384 }));
    assert.equal(threshold(), undefined);
  }
  assert.deepEqual(beforeCompact({ reason: "threshold", branchEntries }, ctx), { cancel: true });
  const parent = reopened.getSessionFile();
  const child = host.SessionManager.forkFrom(parent, folder, join(folder, version + "-fork"));
  assert.equal(child.getHeader().parentSession, parent);
  assert.notEqual(child.getSessionId(), reopened.getSessionId());
  const childCtx = { ...ctx, sessionManager: child };
  handlers.get("session_start")[0]({ reason: "fork", previousSessionFile: parent }, childCtx);
  assert.match(JSON.stringify(child.buildSessionProjection().messages), /penro_directory/);
  assert.ok((await tool.execute("child", { action: "read", target: response.details.queued[0] }, undefined, undefined, childCtx)).details.error);
  const childOutput = handlers.get("tool_result")[0]({ type: "tool_result", toolName: "bash", toolCallId: "child-only",
    input: {}, content: text("child output\n".repeat(20000)), isError: false }, childCtx);
  assert.match(childOutput.content[0].text, /shadow:ingress:child-only/);
  const lookup = { action: "read", target: "ingress:child-only#L1" };
  assert.match((await tool.execute("read-child", lookup, undefined, undefined, childCtx)).content[0].text, /child output/);
  handlers.get("session_start")[0]({ reason: "resume" }, ctx);
  assert.ok((await tool.execute("parent", lookup, undefined, undefined, ctx)).details.error);
  // Exercise a pressure-only result through Pi's own extension runner.
  ctx.model = { provider: "fixture", id: "fixture", api: "openai-completions",
    contextWindow: 1000000, cost: { input: 1, cacheRead: 1, output: 1 } };
  ctx.getContextUsage = () => ({ tokens: 980616, contextWindow: 1000000 });
  const search = { type: "tool_result", toolName: "grep", toolCallId: "guarded",
    input: {}, content: text("matched output\n".repeat(1200)), isError: false };
  assert.equal(await runner.emitToolResult(search), undefined);
  const prefix = manager.buildSessionProjection().messages;
  const prepared = [...prefix, assistant([{ ...call("guarded", "grep"), thoughtSignature: "fixture" }])];
  assert.deepEqual(await runner.emitContext(prepared), prepared);
  const preview = await runner.emitToolResult(search);
  assert.match(preview.content[0].text, /shadow:ingress:guarded/);
  const recalled = await tool.execute("recover", { action: "read", target: "guarded" }, undefined, undefined, ctx);
  assert.ok(recalled.content[0].text.endsWith(search.content[0].text));
  assert.deepEqual(manager.buildSessionProjection().messages, prefix);
  handlers.get("session_shutdown")[0]();
}

const logs = mkdtempSync(join(tmpdir(), "pi-lc-compat-"));
for (const key of Object.keys(process.env)) if (key.startsWith("PI_LIVE_COMPACT_")) delete process.env[key];
process.env.PI_LIVE_COMPACT_LOG = join(logs, "events.jsonl");
process.env.PI_LIVE_COMPACT_SHADOW = join(logs, "shadow");
try {
  const matrix = new Set(["1.5.2", "1.7.0", "1.11.0"]);
  if (process.env.npm_config_offline === "true") {
    console.log("Offline mode, testing pinned and cached Pi hosts without a registry lookup");
    for (const v of readdirSync(cache)) if (/^1\.\d+\.\d+$/.test(v)) matrix.add(v);
  } else {
    console.log("Checking Pi registry versions");
    const { version: latest, versions } = JSON.parse(npm(["view", packageName, "version", "versions", "--json",
      "--fetch-retries=1", "--fetch-timeout=15000"]));
    const last1 = versions.filter(v => /^1\.\d+\.\d+$/.test(v)).at(-1);
    console.log("Registry latest", latest, "last 1.x", last1);
    matrix.add(last1).add(latest);
  }
  for (const version of matrix) {
    console.log("Testing Pi", version);
    const module = hostModule(version);
    const core = dirname(module);
    const scope = join(cache, version, "node_modules/@earendil-works");
    assert.equal(JSON.parse(readFileSync(join(core, "../../package.json"), "utf8")).version, version);
    const host = await load(module);
    await checkHost(host, core);
    await checkFold(version, host, core, scope, logs);
    await checkSession(core, join(logs, version + "-sdk"));
    console.log(`PASS Pi ${version} (L1, L2, L3, guarded pressure, range shorthand, null elision, /live-compact statusbar and disable/enable reload, fork isolation, threshold, validation, runner, AgentSession, disk reopen, Anthropic + OpenAI Completions + Responses + Google offline payloads)`);
  }
} finally {
  rmSync(logs, { recursive: true, force: true });
}
