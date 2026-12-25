import { checkSession } from "./pi-session.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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
  const network = ["--fetch-retries=1", "--fetch-timeout=15000"];
  if (!existsSync(tarball)) npm(["pack", `${packageName}@${version}`, "--ignore-scripts", ...network]);
  if (!existsSync(module)) {
    mkdirSync(install, { recursive: true });
    npm(["install", "--prefix", install, "--ignore-scripts", "--no-save", "--no-package-lock", "--no-audit", "--no-fund", ...network, tarball]);
  }
  return module;
}

async function checkHost({ buildSessionProjection, projectContextEntry }) {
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
    getContextUsage: () => ({ tokens: 48000, contextWindow: 200000 }),
    sessionManager: { getSessionId: () => "compat", isPersisted: () => false },
  };
  // Active single-user task below pressure (85% = 170k) stays protected.
  assert.equal(await handlers.turn_end(boundary(1), ctx), undefined);
  append({ type: "message", message: { role: "user", content: "Start a follow-up task." } }, "user-2");
  append({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "call-7", name: "bash", arguments: {} }] } }, "call-7");
  append({ type: "message", message: { role: "toolResult", toolCallId: "call-7", toolName: "bash", content: [{ type: "text", text: raw }] } }, "result-7");
  const boundary2 = (turnIndex) => ({
    outcome: "completed", turnIndex, toolResultEntryIds: ["result-7"], entries: [],
    context: { contextEntries: buildSessionProjection(entries, entries.at(-1).id, new Map(entries.map((entry) => [entry.id, entry]))).entries },
  });
  const first = boundary2(2);
  const { entries: edits } = await handlers.turn_end(first, ctx);
  assert.deepEqual(edits.map((edit) => edit.targetId), ["result-1", "result-2", "result-3", "result-4", "result-5", "result-6"]);
  for (const edit of edits) {
    const source = entries.find((entry) => entry.id === edit.targetId);
    assert.ok(isCard(projectContextEntry(source, edit)[0].content));
    append(edit, `edit-${edit.targetId}`);
  }
  const second = boundary2(3);
  const projected = new Map(second.context.contextEntries.map((entry) => [entry.sourceEntry.id, entry.messages[0]]));
  for (let round = 1; round <= 6; round++) assert.ok(isCard(projected.get(`result-${round}`).content));
  assert.deepEqual(projected.get("result-7").content, [{ type: "text", text: raw }]);
  assert.equal(await handlers.turn_end(second, ctx), undefined);
}

const load = path => import(pathToFileURL(path).href);

async function checkWire(version, scope, messages) {
  for (const api of ["anthropic-messages", "openai-completions", "openai-responses"]) {
    const { stream } = await load(join(scope, "pi-ai/dist/api", api + ".js"));
    const model = { id: api.startsWith("anthropic") ? "claude-sonnet-4-5" : "gpt-4o",
      provider: api.split("-")[0], api, baseUrl: "http://example.invalid", reasoning: false,
      input: ["text"], maxTokens: 16384, contextWindow: 128000 };
    let payload;
    let sent = false;
    await stream(model, { messages }, {
      apiKey: "offline", maxRetries: 0,
      fetch() { sent = true; throw Error("Transport disabled"); },
      onPayload(body) { payload = body; throw Error("Intercepted offline"); },
    }).result();
    assert.ok(payload && !sent);
    const wire = payload.messages ?? payload.input;
    const calls = [], results = [];
    for (const m of wire) {
      if (m.type === "function_call") calls.push(m.call_id);
      if (m.type === "function_call_output") results.push(m.call_id);
      if (m.role === "tool") results.push(m.tool_call_id);
      for (const c of m.tool_calls ?? []) calls.push(c.id);
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b.type === "tool_use") calls.push(b.id);
        if (b.type === "tool_result") results.push(b.tool_use_id);
      }
    }
    assert.deepEqual(calls, ["between", "current", "foldcall"], api);
    assert.deepEqual(calls, results);
    assert.match(JSON.stringify(wire), /penro_directory/);
    assert.match(JSON.stringify(wire), /retained evidence/);
    assert.doesNotMatch(JSON.stringify(wire), /old raw evidence|discarded transcript|obsoleteCall|live_compact_notice/);
    console.log("PASS wire", version, api, "calls", calls.length, "results", results.length, "null elided");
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
  assert.match(outgoing.at(-1).content, new RegExp("r" + first));
  assert.match(outgoing.at(-1).content, new RegExp("r" + last));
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
  await checkWire(version, scope, convertToLlm(projected.messages));
  const beforeCompact = handlers.get("session_before_compact")[0];
  const branchEntries = reopened.getBranch();
  assert.deepEqual(beforeCompact({ reason: "threshold", branchEntries }, ctx), { cancel: true });
  assert.equal(beforeCompact({ reason: "manual", branchEntries }, ctx), undefined);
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
  console.log("Checking Pi registry versions");
  const { version: latest, versions } = JSON.parse(npm(["view", packageName, "version", "versions", "--json",
    "--fetch-retries=1", "--fetch-timeout=15000"]));
  const last1 = versions.filter(v => /^1\.\d+\.\d+$/.test(v)).at(-1);
  console.log("Registry latest", latest, "last 1.x", last1);
  for (const version of new Set(["1.5.2", "1.7.0", "1.11.0", last1, latest])) {
    console.log("Testing Pi", version);
    const module = hostModule(version);
    const core = dirname(module);
    const scope = join(cache, version, "node_modules/@earendil-works");
    assert.equal(JSON.parse(readFileSync(join(core, "../../package.json"), "utf8")).version, version);
    const host = await load(module);
    await checkHost(host);
    await checkFold(version, host, core, scope, logs);
    await checkSession(core, join(logs, version + "-sdk"));
    console.log(`PASS Pi ${version} (L1, L2, L3, guarded pressure, range shorthand, null elision, /live-compact statusbar and disable/enable reload, fork isolation, threshold, validation, runner, AgentSession, disk reopen, Anthropic + OpenAI Completions + Responses offline payloads)`);
  }
} finally {
  rmSync(logs, { recursive: true, force: true });
}
