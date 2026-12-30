import "./isolate-env.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { contextTool, snapshotChangeInputs } from "../src/context-tool.mjs";
import piLiveCompact from "../src/extension.js";
import { foldDrafts, foldMessageTokens, groupFingerprint, groupsOf, makeGrant, planFold } from "../src/penro-fold.js";
import {
  computeBashIngressThreshold, computeFixedCompactionCost, computeReworkCost,
  economicOccupancyFloor, minEconomicRelief, PolicyController, resolveModelConservatism,
} from "../src/penro-policy.js";
import {
  isLocalEndpointUrl, isLocalProviderId, isZeroCostCard, LOCAL_COMPUTE_RATES, resolveBillingRegime,
  resolvePriceRates, UNLISTED_CLOUD_RATES,
} from "../src/penro-rates.js";
import { resolveUsableWindow, settings } from "../src/penro-route.js";
import { PenroSessionController } from "../src/penro-session.js";
import { compactionRoom, resolvePiReserveTokens } from "../src/pi-compaction.js";
import { hybridL2Start, resolveGuardUserSpans, resolveStartTokens, selectCuts } from "../src/plan.mjs";
import { loadCounters, saveCounters, sha256, vaultDirectory } from "../src/shadow.mjs";

function temp(t) {
  const path = mkdtempSync(join(tmpdir(), "pi-economics-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

const user = id => ({ sourceId: "u" + id, message: { role: "user", content: "Task " + id } });
const text = value => [{ type: "text", text: value }];
const call = (id, name = "bash") => ({ type: "toolCall", id, name, arguments: {} });
const round = id => [
  { sourceId: "a" + id, message: { role: "assistant", content: [call(id)] } },
  { sourceId: "r" + id, message: { role: "toolResult", toolName: "bash", toolCallId: id, content: text("x".repeat(8000)) } },
];
const work = (id, tokens) => ({ id, tokens, kind: "work", complete: true });
const request = { id: "u", tokens: 25, kind: "user", complete: true };
const zero = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

test("22 rounds retain a monotone prefix from 48K through 980K, including both guard changes", () => {
  const rounds = Array.from({ length: 22 }, (_, i) => round(String(i)));
  const entries = [user("first"), ...rounds.slice(0, 18).flat(), user("middle"),
    ...rounds.slice(18, 21).flat(), user("next"), ...rounds[21]];
  const sizes = [48000, 150000, 300000, 650000, 749999, 750000, 850000, 891000, 975999, 976000, 980000];
  let previous = [];
  for (const totalTokens of sizes) {
    const ids = selectCuts(entries, { totalTokens, startTokens: 48000, usableWindow: 1e6, brakingMargin: 24000 })
      .map(cut => cut.targetId);
    assert.deepEqual(ids.slice(0, previous.length), previous);
    assert.equal(ids.length, totalTokens < 750000 ? 18 : 19);
    previous = ids;
  }
  // Two user-only spans guard no tool results. One short result leaves 21 eligible.
  const replay = [user("first"), ...rounds.flat(), user("follow"), user("next")];
  replay[2].message.content = text("ok");
  for (const totalTokens of [48000, 891000]) {
    const cuts = selectCuts(replay, { totalTokens, startTokens: 48000, usableWindow: 900000, brakingMargin: 12000 });
    assert.deepEqual(cuts.map(c => c.targetId), Array.from({ length: 18 }, (_, i) => "r" + (i + 1)));
  }
  assert.equal(selectCuts(entries, { totalTokens: 1e6, usableWindow: 1e6 }).length, 0);
  assert.equal(hybridL2Start(1e6, 24000), 300000);
  assert.equal(hybridL2Start(16000, 5600), 8800);
  assert.equal(resolveStartTokens(1e6, { PI_LIVE_COMPACT_STAGE_FOLD: "0" }), 150000);
  assert.equal(resolveStartTokens(16000, {}, { l3Active: false, brakingMargin: 5600 }), 10400);
});

test("rolling step history cannot re-protect an eligible L2 prefix as occupancy rises", () => {
  const rounds = Array.from({ length: 22 }, (_, i) => round(String(i)));
  const entries = [user("first"), ...rounds.slice(0, 16).flat(), user("middle"),
    ...rounds.slice(16, 18).flat(), user("active"), ...rounds.slice(18).flat()];
  const c = new PenroSessionController(settings({}), () => {})
    .configure({ model: { id: "cloud", contextWindow: 1e6 } }, { compaction: { reserveTokens: 0 } });
  const margins = [];
  let previous = [];
  // Sample L2 every 1K. The 934K -> 946K -> 958K policy steps age out at 977K and 978K.
  for (let totalTokens = 48000; totalTokens <= 990000; totalTokens += 1000) {
    if (totalTokens <= 934000 || totalTokens === 946000 || totalTokens >= 958000) c.policy.decide([], totalTokens);
    const options = { totalTokens, startTokens: 48000, usableWindow: c.usableWindow, brakingMargin: c.brakingMargin };
    if ([975000, 976000, 977000, 980000].includes(totalTokens)) margins.push(options.brakingMargin);
    const ids = selectCuts(entries, options).map(cut => cut.targetId);
    assert.deepEqual(ids.slice(0, previous.length), previous, "lost an eligible cut at " + totalTokens);
    previous = ids;
  }
  assert.deepEqual(margins, [24000, 24000, 12400, 12000]);
  assert.equal(previous.length, 19);
  for (const brakingMargin of [12000, 12400, 24000]) {
    for (const [totalTokens, expected] of [[749999, 2], [750000, 1], [987999, 1], [988000, 0]]) {
      assert.equal(resolveGuardUserSpans({}, { usableWindow: 1e6, totalTokens, brakingMargin }), expected);
    }
  }
});

test("public cards, zero tariffs, private addresses and explicit billing overrides", () => {
  for (const [id, rates] of [
    ["openai/gpt-6.3-astra[1m]", [8, 0.4, 40]], ["google/gemini-4-neon", [3, 0.15, 15]],
    ["gemini-helium", [1.5, 0.075, 7.5]], ["gemini-4-carbon", [4, 0.2, 20]],
    ["claude-opus-4.7", [5, 0.5, 25]], ["step-3.7-flash", [0.2, 0.04, 1.15]],
    ["deepseek-v4.1-flash-1017", [0.15, 0.003, 0.6]], ["hy4-preview", [0.834, 0.042, 2.501]],
  ]) {
    assert.deepEqual(resolvePriceRates(id), rates);
    assert.equal(resolveBillingRegime({ model: id }), "known_cloud");
  }
  assert.deepEqual(resolvePriceRates("gpt-5.4", undefined, { input: 2, cacheRead: 0, output: 0 }), [2, 0.2, 0]);
  assert.ok(Object.isFrozen(LOCAL_COMPUTE_RATES) && Object.isFrozen(UNLISTED_CLOUD_RATES));
  assert.equal(resolvePriceRates("other"), UNLISTED_CLOUD_RATES);
  assert.equal(resolvePriceRates("gpt-5.4", undefined, zero), LOCAL_COMPUTE_RATES);
  assert.ok(isZeroCostCard(zero));
  for (const cost of [undefined, {}, { input: 0 }, { ...zero, cacheWrite: 1 }]) assert.equal(isZeroCostCard(cost), false);
  for (const host of ["localhost", "127.1.2.3", "10.0.0.1", "172.31.255.255", "192.168.2.1", "100.64.0.1",
    "100.127.255.255", "169.254.10.5", "[::1]", "[fd17::2]", "[fe80::123]", "[::ffff:127.0.0.1]", "host.local"]) {
    assert.ok(isLocalEndpointUrl("http://" + host + ":8080/v1"), host);
  }
  for (const url of ["unix:/tmp/p", "socket://service"]) assert.ok(isLocalEndpointUrl(url));
  for (const host of ["172.32.0.1", "100.128.0.1", "127.0.0.1.example.org", "localhost@remote.example",
    "remote.example/localhost", "[2606::1]"]) assert.equal(isLocalEndpointUrl("https://" + host), false);
  for (const id of "ollama lmstudio lm-studio vllm llama.cpp llamacpp mlx sglang localai jan koboldcpp exo tabby strata local".split(" ")) {
    assert.ok(isLocalProviderId(id.toUpperCase()));
    assert.equal(resolveBillingRegime({ provider: id }), "local");
  }
  assert.equal(resolveBillingRegime({ provider: "ollama", billingMode: "metered", model: "gpt-5.4" }), "known_cloud");
  assert.equal(resolveBillingRegime({ cost: zero, billingMode: "metered" }), "unlisted_cloud");
  assert.equal(resolveBillingRegime({ billingMode: "flat", model: "gpt-5.4" }), "flat");
});

const screenshot = size => ({ type: "image", mimeType: "image/png", data: "A".repeat(size) });

test("#14 L3 charges 1200 tokens per image regardless of Base64 length", () => {
  for (const size of [8, 400000, 1200000]) assert.equal(foldMessageTokens({ content: [screenshot(size)] }), 1200);
  assert.equal(foldMessageTokens({ content: [...text("test"), screenshot(8)] }), 1201);
  assert.equal(foldMessageTokens({ content: [screenshot(8), screenshot(400000)] }), 2400);
});

test("#14 six screenshots at 130K of 272K do not trigger an urgent notice during cooldown", () => {
  const c = new PenroSessionController(settings({}), () => {}).configure({
    model: { id: "gateway", contextWindow: 272000 }, getContextUsage: () => ({ tokens: 130000 }),
  });
  c.noticeCooldown = c.steps + 1;
  const items = [...round("old"), user("now")];
  for (let i = 0; i < 6; i++) {
    const [request, result] = round("screen" + i);
    result.message.content = [screenshot(400000)];
    items.push(request, result);
  }
  assert.equal(c.notice(items), undefined);
});

test("#15 auto billing distinguishes models on the same loopback proxy", () => {
  const proxy = { provider: "gateway", baseUrl: "http://127.0.0.1:3425/v1", billingMode: "auto" };
  const cost = { input: 1, cacheRead: 0.1, output: 2 };
  assert.equal(resolveBillingRegime({ ...proxy, model: "deepseek-v4.1-flash", cost }), "known_cloud");
  assert.equal(resolveBillingRegime({ ...proxy, model: "Qwen4" }), "local");
  assert.equal(resolveBillingRegime({ ...proxy, model: "deepseek-v4.1-flash", cost: zero }), "local");
  for (const host of ["localhost", "192.168.2.1", "10.0.0.1"]) {
    const baseUrl = "http://" + host + "/v1";
    assert.equal(resolveBillingRegime({ baseUrl, cost }), "known_cloud");
    assert.equal(resolveBillingRegime({ baseUrl, explicitRates: [1, 0.5, 1] }), "known_cloud");
    assert.equal(resolveBillingRegime({ baseUrl, model: "gpt-5.4" }), "local");
  }
});

test("hard local signals override explicit tariffs independently, only metered restores the cliff", () => {
  const priceRates = [1, 0.5, 1];
  const items = [{ sourceId: "old", message: { role: "assistant", content: text("w".repeat(80000)) } }, user("next")];
  assert.equal(resolvePriceRates("gpt-5.4", priceRates, zero), LOCAL_COMPUTE_RATES);
  for (const signal of [
    { cost: { input: 0, cacheRead: 0, output: 0 } }, { provider: "ollama" },
    { baseUrl: "unix:/tmp/p" }, { baseURL: "socket://service" },
    { baseUrl: "http://ollama:11434/v1" }, { baseUrl: "http://vllm:8000" }, { baseUrl: "lmstudio:1234/v1" },
  ]) {
    const ctx = { model: { id: "gpt-5.4", contextWindow: 500000, ...signal }, getContextUsage: () => ({ tokens: 271000 }) };
    for (const billingMode of [undefined, "auto", "metered"]) {
      const c = new PenroSessionController({ ...settings({}), priceRates, billingMode }, () => {}).configure(ctx);
      if (billingMode === "metered") {
        assert.equal(c.regime, "known_cloud");
        assert.deepEqual(c.rates, priceRates);
        assert.equal(c.policy.cfg.cliff, 272000);
        assert.ok(c.notice(items));
        assert.equal(c.grant.decision.mode, "cliff");
      } else {
        assert.equal(c.regime, "local", JSON.stringify(signal));
        assert.equal(c.rates, LOCAL_COMPUTE_RATES);
        assert.equal(c.policy.cfg.rentCost(), 0);
        assert.equal(c.policy.cfg.cliff, undefined);
        assert.equal(c.notice(items), undefined);
        assert.equal(c.policy.rentDone, 0);
      }
    }
  }
  assert.equal(isLocalEndpointUrl("https://ollama.example.com/v1"), false);
});

function harness(t, model, env = {}) {
  const root = temp(t);
  const saved = Object.entries(process.env).filter(([key]) => key.startsWith("PI_LIVE_COMPACT_"));
  const reset = () => {
    for (const key of Object.keys(process.env)) if (key.startsWith("PI_LIVE_COMPACT_")) delete process.env[key];
  };
  reset();
  const shadow = join(root, "shadow");
  for (const [key, value] of Object.entries({ SHADOW: shadow, LOG: join(root, "events"), ...env })) {
    process.env["PI_LIVE_COMPACT_" + key] = value;
  }
  const hooks = {}, commands = {}, tools = {}, entries = [];
  const usage = { tokens: 0, contextWindow: 1e6 };
  const ctx = {
    model: { ...model, contextWindow: 1e6 }, getContextUsage: () => usage, cwd: root,
    sessionManager: { getSessionId: () => "demo", buildSessionProjection: () => ({ entries }) },
  };
  piLiveCompact({
    on: (key, hook) => hooks[key] = hook,
    registerCommand: (key, command) => commands[key] = command,
    registerTool: tool => tools[tool.name] = tool,
    getSettings: () => ({ compaction: { reserveTokens: 0 } }),
  });
  t.after(() => {
    hooks.session_shutdown({}, ctx);
    reset();
    for (const [key, value] of saved) process.env[key] = value;
  });
  hooks.session_start({}, ctx);
  return {
    entries, hooks, ctx, usage, shadow, tools,
    notice: () => hooks.context({ messages: entries.map(e => e.message) }, ctx)?.messages.at(-1).content,
    boundary: (message = {}, toolResultEntryIds = [], messageEntryId) => hooks.turn_end({
      entries: [], outcome: "completed", message, messageEntryId, toolResultEntryIds, context: { contextEntries: entries },
    }, ctx),
    offload: id => hooks.tool_result({ toolName: "bash", toolCallId: id, input: {}, content: text("line\n".repeat(15000)) }, ctx),
    status: () => commands["live-compact"].handler("status", ctx),
  };
}

test("40 local turns offload large tools, keep L2 and L3 quiet, then issue one urgent grant before L4", async t => {
  const f = harness(t, { provider: "ollama", id: "gpt-5.4", baseUrl: "http://127.0.0.1:11434/v1", cost: zero });
  let offloads = 0;
  for (let i = 1; i <= 40; i++) {
    f.usage.tokens = i * 20000;
    f.hooks.before_agent_start({}, f.ctx);
    f.entries.push(user(i));
    assert.equal(f.notice(), undefined);
    const [assistant, result] = round(String(i));
    if (i % 10 === 0) {
      const preview = f.offload(String(i));
      assert.match(preview.content[0].text, /shadow:ingress:/);
      result.message.content = preview.content;
      offloads++;
    }
    f.entries.push(assistant, result);
    assert.equal(f.boundary(assistant.message, [result.sourceId], assistant.sourceId), undefined);
  }
  assert.equal(offloads, 4);
  assert.match(await f.status(), /L2 cuts 0 .*L3 folds 0 .*native 0 .*offload 4/);
  f.usage.tokens = 993000;
  f.entries.push(user("urgent"));
  const urgent = f.notice();
  assert.equal(urgent.match(/Low headroom/g).length, 1);
  assert.equal(f.boundary(), undefined);
  assert.equal(f.hooks.session_before_compact({ reason: "overflow" }, f.ctx), undefined);
  assert.equal(loadCounters("demo", f.shadow).native, 0);
});

for (const mode of ["local", "flat"]) {
  test(mode + " uses L2 only as a braking-band fallback with L3 disabled", t => {
    const f = harness(t, { id: "gpt-5.4" }, { BILLING_MODE: mode, STAGE_FOLD: "0", START: "1000" });
    for (let i = 0; i < 8; i++) f.entries.push(user(i), ...round(String(i)));
    f.usage.tokens = 987999;
    assert.equal(f.boundary(), undefined);
    f.usage.tokens++;
    assert.equal(f.boundary().entries.length, 5);
    f.usage.tokens = 1e6;
    assert.equal(f.boundary(), undefined);
  });
}

test("local L2 can brake when the session cannot offer L3", t => {
  const f = harness(t, { provider: "ollama" });
  f.ctx.sessionManager.isPersisted = () => false;
  for (let i = 0; i < 8; i++) f.entries.push(user(i), ...round(String(i)));
  f.usage.tokens = 800000;
  assert.equal(f.boundary(), undefined);
  f.usage.tokens = 990000;
  assert.equal(f.notice(), undefined);
  assert.equal(f.boundary().entries.length, 5);
});

test("an active cliff grant defers an otherwise eligible non-urgent L2 batch", t => {
  const f = harness(t, { id: "gpt-5.4" }, { START: "1000" });
  for (let i = 0; i < 15; i++) f.entries.push(user(i), ...round(String(i)));
  f.entries.push(user("next"), user("current"));
  f.usage.tokens = 271000;
  assert.ok(f.notice());
  assert.equal(f.boundary(), undefined);
  assert.equal(f.boundary().entries.length, 12);
});

test("unmetered presets retain physical safety and zero all rent pools without a pricing cliff", () => {
  const nodes = [work("done", 50000), ...["a", "b"].map(id => ({ ...work(id, 30000), kind: "summary" })),
    request, ...Array.from({ length: 35 }, (_, i) => work("w" + i, 5000))];
  for (const preset of ["latest", "experimental", "paper-v1"]) {
    const c = new PenroSessionController(settings({ PI_LIVE_COMPACT_PRESET: preset }), () => {})
      .configure({ model: { provider: "gateway", baseURL: "http://192.168.0.5", id: "gpt-5.4", contextWindow: 1e6 } });
    assert.equal(c.regime, "local");
    assert.equal(c.policy.cfg.cliff, undefined);
    assert.equal(c.rates, LOCAL_COMPUTE_RATES);
    const p = new PolicyController({ ...c.policy.cfg, planUrgentWork: undefined });
    for (let i = 0; i < 40; i++) assert.equal(p.decide(nodes, 271000).shouldNotify, false);
    assert.deepEqual([p.rentDone, p.rentActive, p.rentMixed, p.rentSummary], [0, 0, 0, 0]);
    assert.equal(p.decide(nodes, c.usableWindow - 1, { postCompaction: true }).urgent, true);
  }
});

test("1M unlisted replay at turn three stays quiet on all cards, including a zero cache-read price", () => {
  const nodes = [work("done", 28000), request];
  for (const [input, cacheRead, output] of [[10, 1, 50], [0.2, 0.04, 1.15], [0.8, 0, 2.4]]) {
    const ctx = { model: { provider: "gateway", id: "unlisted", contextWindow: 1e6, cost: { input, cacheRead, output } } };
    const c = new PenroSessionController(settings({}), () => {}).configure(ctx, { compaction: { reserveTokens: 0 } });
    assert.equal(c.regime, "unlisted_cloud");
    assert.deepEqual(c.rates, [input, cacheRead || 0.05 * input, output]);
    assert.deepEqual(c.tier, { preset: "latest", lambda: 2, activeWorkHysteresis: 2, fidelityContract: true });
    const p = c.policy;
    c.recordUsage({ usage: { input: 4095 } });
    c.recordUsage({ usage: { input: 10000 }, stopReason: "error" });
    for (let i = 1; i <= 3; i++) {
      c.recordUsage({ usage: { input: 35651, cacheRead: 0 } });
      assert.equal(c.tier.lambda, i < 3 ? 2 : 3);
      assert.equal(p.decide(nodes, 35651).shouldNotify, false);
    }
    assert.equal(c.observedRequests, 3);
    assert.equal(c.stats.folds, 0);
    assert.ok(Number.isFinite(computeBashIngressThreshold(c.rates, 1, 35651, 10, 650)));
    assert.ok(Number.isFinite(computeFixedCompactionCost(c.rates, 1, 35651, 1000, 500)));
    assert.ok(Number.isFinite(computeReworkCost(c.rates, 1, 35651, 3000)));
    const before = p.rentDone;
    assert.ok(before > 0);
    for (let i = 0; i < 8; i++) assert.equal(p.decide(nodes, 35651, { postCompaction: true }).mode, "none");
    assert.equal(p.rentDone, before);
    p.decide(nodes, 35651, { quiet: true });
    assert.ok(p.rentDone > before);
    c.recordUsage({ usage: { input_tokens: 40000, input_tokens_details: { cached_tokens: 10000 } } });
    assert.equal(c.tier.lambda, 2);
    assert.equal(c.consecutiveUncachedRequests, 0);
    for (let i = 1; i <= 4; i++) {
      c.recordUsage({ usage: { input: 4096, cacheRead: 0 } });
      assert.equal(c.consecutiveUncachedRequests, i);
      assert.equal(c.tier.lambda, i < 3 ? 2 : 3);
    }
    assert.equal(c.observedCacheReads, 10000);
    c.configure({ model: { ...ctx.model, id: "fresh" } });
    assert.equal(c.observedRequests, 0);
    assert.equal(c.consecutiveUncachedRequests, 0);
    assert.equal(c.tier.lambda, 2);
    assert.deepEqual([p.rentDone, p.rentActive, p.rentSummary, p.rentMixed], [0, 0, 0, 0]);
  }
  assert.equal(resolveModelConservatism("other", "standard", "latest", 3, "unlisted_cloud", true).lambda, 1);
});

test("direct cost helpers use the same finite cache price as the unlisted host card", () => {
  const raw = [0.8, 0, 2.4];
  const effective = [0.8, 0.8 * 0.05, 2.4];
  for (const calculate of [
    rates => computeBashIngressThreshold(rates, 1, 35651, 10, 650),
    rates => computeFixedCompactionCost(rates, 1, 35651, 1000, 500),
    rates => computeReworkCost(rates, 1, 35651, 3000),
  ]) assert.equal(calculate(raw), calculate(effective));
  assert.equal(resolveModelConservatism("other").lambda, 2);
});

test("occupancy and net relief apply to all routine pools, only paper bypasses the barrier", () => {
  assert.deepEqual([16000, 200000, 1e6, 4e6].map(economicOccupancyFloor), [7200, 32000, 96000, 96000]);
  assert.deepEqual([16000, 200000, 1e6, 4e6].map(minEconomicRelief), [3200, 12000, 32000, 32000]);
  const base = { usableWindow: 1e6, rates: [1, 1, 1], rentCost: () => 1e9 };
  const p = new PolicyController(base);
  const nodes = [work("done", 60000), request];
  assert.equal(p.decide(nodes, 95999).mode, "none");
  assert.equal(p.decide(nodes, 96000).mode, "done");
  assert.equal(p.decide([work("small", 30000), request], 150000).mode, "none");
  const summaries = ["a", "b"].map(id => ({ ...work(id, 15000), kind: "summary" }));
  assert.equal(p.decide([...summaries, request], 150000).mode, "none");
  const active = [request, ...Array.from({ length: 40 }, (_, i) => work("w" + i, 700))];
  p.activeSplitUnlocked = true;
  assert.equal(p.decide(active, 150000).mode, "none");
  assert.equal(new PolicyController({ ...base, preset: "paper-v1" })
    .decide([work("small", 5000), request], 10000).mode, "done");
  const cliff = new PolicyController({ ...base, cliff: 60000 });
  assert.equal(cliff.decide([work("small", 20000), request], 59800).mode, "cliff");
  const firstDue = config => {
    const controller = new PolicyController({ ...base, rentCost: undefined, ...config });
    for (let i = 1; i <= 20; i++) if (controller.decide(nodes, 96000).shouldNotify) return i;
  };
  assert.equal(firstDue({}), 3);
  assert.equal(firstDue({ explicitPriceRates: true }), 3);
  assert.equal(firstDue({ preset: "paper-v1" }), 2);
  assert.equal(firstDue({ rates: [1, 0.1, 5] }), 3);
  for (const preset of ["latest", "experimental"]) {
    const rates = [1, 0.5, 1];
    assert.equal(firstDue({ preset, rates, explicitPriceRates: true }), firstDue({ preset, rates: [1, 0.1, 5] }));
    const c = new PenroSessionController({ ...settings({}), preset, priceRates: rates }, () => {})
      .configure({ model: { id: "cloud", contextWindow: 1e6 } });
    assert.deepEqual(c.rates, rates, "L1 retains the original price card");
    assert.equal(c.policy.decide(nodes, 96000).mode, "none");
    assert.equal(c.policy.decide(nodes, 96000).mode, "none");
    assert.equal(c.policy.decide(nodes, 96000).mode, "done");
  }
});

test("explicit local and flat billing suppress rent and cliffs even with explicit rates and rent callbacks", () => {
  const rates = [1, 0.5, 1];
  const nodes = [work("done", 60000), ...["x", "y"].map(id => ({ ...work(id, 30000), kind: "summary" })),
    request, ...Array.from({ length: 30 }, (_, i) => work("w" + i, 5000))];
  for (const billingMode of ["local", "flat"]) for (const preset of ["latest", "experimental", "paper-v1"]) {
    const c = new PenroSessionController({ ...settings({}), preset, billingMode, priceRates: rates }, () => {})
      .configure({ model: { provider: "gateway", id: "gpt-5.4", contextWindow: 1e6 } });
    assert.equal(c.regime, billingMode);
    assert.equal(c.rates, LOCAL_COMPUTE_RATES);
    assert.equal(c.policy.cfg.cliff, undefined);
    const direct = new PolicyController({ preset, billingMode, usableWindow: 1e6, rates,
      explicitPriceRates: true, cliff: 272000, rentCost: () => 1e9 });
    for (const p of [direct, c.policy]) {
      for (let i = 0; i < 5; i++) assert.equal(p.decide(nodes, 271000).mode, "none");
      assert.deepEqual([p.rentDone, p.rentActive, p.rentMixed, p.rentSummary], [0, 0, 0, 0]);
    }
    assert.equal(direct.decide(nodes, 999999).urgent, true);
  }
});

test("an explicit tariff cannot bypass the marginal L3 barrier for mixed summaries", () => {
  const nodes = [work("done", 60000), ...["a", "b"].map(id => ({ ...work(id, 5000), kind: "summary" })), request];
  for (const preset of ["latest", "experimental", "paper-v1"]) {
    const p = new PolicyController({ usableWindow: 1e6, preset, rates: [1, 0.5, 1], explicitPriceRates: true,
      rentCost: ({ pool }) => pool === "fold" ? 20000 : 1e9 });
    const decision = p.decide(nodes, 100000);
    assert.equal(decision.mode, "done");
    assert.equal(decision.piggybackFold, preset === "paper-v1");
  }
});

test("routine grants and submitted changes stop at four, urgent and cliff grants allow eight", () => {
  const groups = groupsOf(Array.from({ length: 8 }, (_, i) => [
    { sourceId: "done" + i, message: { role: "assistant", content: text("w".repeat(8000)) } }, user(i),
  ]).flat());
  const ids = groups.filter(g => g.kind === "work").map(g => g.id);
  for (const [mode, count] of [["done", 4], ["active", 4], ["urgent", 8], ["cliff", 8]]) {
    const grant = makeGrant(groups, { mode, urgent: mode === "urgent", authorizedIds: ids,
      authorizedWorkIds: ids, authorizedSummaryIds: [] }, { preset: "latest" });
    assert.equal(grant.ranges.length, count);
    const changes = [...grant.spans.keys()].map(start_id => ({ start_id, text: "done" }));
    assert.equal(planFold(groups, grant, changes).length, count);
    assert.throws(() => planFold(groups, grant, [...changes, changes[0]]), new RegExp("1–" + count));
  }
});

function economicReplay(sizes, preset = "latest") {
  const ctx = { model: { id: "cloud", contextWindow: 1e6 }, getContextUsage: () => ({ tokens: 150000, contextWindow: 1e6 }) };
  const c = new PenroSessionController({ ...settings({}), preset }, () => {})
    .configure(ctx, { compaction: { reserveTokens: 0 } });
  c.policy.updateConfig({ ...c.policy.cfg, rentCost: () => 1e9 });
  const items = sizes.flatMap((tokens, i) => [
    { sourceId: "w" + i, message: { role: "assistant", content: text("w".repeat(4 * tokens)) } }, user(i),
  ]);
  return { c, items, groups: groupsOf(items) };
}

test("1M rejects a four-change grant of 9587 tokens even when the eligible pool exceeds 32000", () => {
  for (const preset of ["latest", "experimental"]) {
    const sizes = [2605, 2605, 2605, ...Array(17).fill(2604)];
    const { c, items, groups } = economicReplay(sizes, preset);
    const ids = groups.filter(g => g.kind === "work").map(g => g.id);
    const unrestricted = { mode: "done", authorizedIds: ids, authorizedWorkIds: ids, authorizedSummaryIds: [] };
    const capped = makeGrant(groups, unrestricted, c.tier, undefined, undefined, c.policy.est);
    assert.equal(capped.ranges.length, 4);
    assert.equal(capped.relief, 9587);
    assert.equal(minEconomicRelief(c.usableWindow), 32000);
    const pool = sizes.reduce((a, b) => a + b);
    assert.ok(pool - c.policy.est.expectedSummaryOut(pool) > 32000);
    const decision = c.policy.decide(groups, c.latest);
    assert.equal(decision.mode, "none");
    assert.equal(decision.shouldNotify, false);
    assert.ok(c.policy.rentDone > 0, "a refused grant must not spend accrued rent");
    assert.equal(c.notice(items), undefined);
    assert.equal(c.grant, undefined);
    assert.equal(c.intent, undefined);
    assert.equal(c.stats.folds, 0);
    const bare = sizes.map((tokens, i) => work("w" + i, tokens));
    assert.equal(c.policy.decide([...bare, request], c.latest).mode, "none");
    assert.equal(c.policy.decide([...bare.map(g => ({ ...g, kind: "summary" })), request], c.latest).mode, "none");
    c.policy.activeSplitUnlocked = true;
    assert.equal(c.policy.decide([request, ...bare, ...bare.map(g => ({ ...g, id: g.id + "x" }))], c.latest).mode, "none");
  }
});

test("a qualifying economic notice still rejects a narrowed scope or partial submission below the minimum", () => {
  const { c, items, groups } = economicReplay([20000, 20000]);
  assert.ok(c.notice(items));
  assert.equal(c.grant.minimumSaving, 32000);
  assert.equal(c.grant.relief, 36800);
  const prior = { ...c.grant, spans: new Map([["rw0", c.grant.spans.get("rw0")]]) };
  assert.equal(makeGrant(groups, c.grant.decision, c.tier, prior, undefined, c.policy.est), undefined);
  items.push({ sourceId: "ask", message: { role: "assistant", content: [call("fold", "live_compact_context")] } });
  assert.throws(() => c.queue("fold", [{ start_id: "rw0", text: "Done." }], items, {}),
    /Insufficient net saving after maintenance exchange/);
  assert.equal(c.intent, undefined);
  assert.equal(c.stats.folds, 0);
});

test("the four-change cap counts ranges, so eight adjacent groups can qualify as one change", () => {
  const { c, items } = economicReplay(Array(8).fill(5000));
  const adjacent = [...items.filter(i => i.message.role === "assistant"), user("current")];
  assert.ok(c.notice(adjacent));
  assert.equal(c.grant.ranges.length, 1);
  assert.equal(c.grant.spans.size, 8);
  assert.equal(c.grant.relief, 36800);
});

test("only the disk fallback merges global and project overrides, even for partial live Pi settings", () => {
  const root = mkdtempSync(join(tmpdir(), "pi-settings-"));
  try {
    const agent = join(root, "agent"), project = join(root, ".pi");
    mkdirSync(agent);
    mkdirSync(project);
    const put = (where, compaction) => writeFileSync(join(where, "settings.json"), JSON.stringify({ compaction }));
    put(agent, { reserveTokens: 3000, modelOverrides: {
      "host/org/name": { reserveTokens: 4000 }, "org/name": { reserveTokens: 5000 },
      name: { reserveTokens: 6000 }, "host/*": { reserveTokens: 7000 },
    } });
    put(project, { reserveTokens: 8000, modelOverrides: {
      "host/org/name": { keepRecentTokens: 500 }, "org/name": { reserveTokens: 5500 },
    } });
    const ctx = { cwd: root, model: { provider: "host", id: "org/name" } };
    const reserve = (provider, id, compaction) => resolvePiReserveTokens(200000, {}, {
      getSettings: () => ({ compaction }),
    }, ctx, agent, { provider, id });
    assert.equal(reserve("host", "org/name"), 4000);
    assert.equal(reserve("host", "org/name", { enabled: true }), 16384);
    assert.equal(reserve("org", "name"), 5500);
    assert.equal(reserve("other", "org/name"), 8000);
    assert.equal(reserve("other", "alt/name"), 8000);
    assert.equal(reserve("host", "misc"), 8000);
    assert.equal(reserve("other", "misc"), 8000);
    assert.equal(reserve("host", "misc", { modelOverrides: { "host/*": { reserveTokens: 0 } } }), 16384);
    assert.equal(reserve("host", "misc", { modelOverrides: { "host/misc": { reserveTokens: 0 } } }), 0);
    assert.equal(reserve("host", "org/name", { modelOverrides: { "host/org/name": { reserveTokens: undefined } } }), 16384);
    assert.equal(resolvePiReserveTokens(200000, {}, { getSettings() { throw Error("unavailable"); } }, ctx, agent), 4000);
    assert.equal(resolvePiReserveTokens(16000, {}, {}, { cwd: join(root, "missing") }, join(root, "missing")), 8000);
    const tiny = { model: { id: "small", contextWindow: 16384 }, settings: { compaction: { reserveTokens: 65536 } } };
    const c = new PenroSessionController({ ...settings({}), agentDir: agent }, () => {}).configure(tiny);
    assert.equal(c.reserve, 15360);
    assert.equal(c.usableWindow, 1024);
    assert.equal(c.usableWindow - c.brakingMargin, 666);
    assert.equal(resolvePiReserveTokens(1024, { reserveTokens: 65536 }), 1023);
    const switched = { ...ctx, model: { ...ctx.model, contextWindow: 20000 },
      getContextUsage: () => ({ tokens: 2000, contextWindow: 1e6 }) };
    const afterSwitch = new PenroSessionController({ ...settings({}), agentDir: agent, reserveTokens: 0,
      usableWindow: "1m" }, () => {}).configure(switched);
    assert.equal(afterSwitch.reserve, 4000);
    assert.equal(afterSwitch.usableWindow, 16000);
    for (const [value, expected] of [["400k", 400000], ["0.5m", 500000], ["80%", 800000], ["1m", 983616],
      ["1234", 1234], ["1", 1], ["bad", 983616]]) {
      const opts = settings({ PI_LIVE_COMPACT_USABLE_WINDOW: value });
      assert.equal(resolveUsableWindow(1e6, 16384, opts.usableWindow), expected);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("both reserve guides describe disk modelOverrides as a fallback for live settings", () => {
  for (const [file, fallback] of [
    ["README.md", /实时 `compaction`.*(?:仅当|只有在)实时设置不可用/],
    ["README.en.md", /live `compaction`.*(?:disk fallback|live settings are unavailable)/i],
  ]) {
    const lines = readFileSync(new URL("../" + file, import.meta.url), "utf8").split("\n");
    const guide = lines.find(line => line.includes("`~/.pi/agent/settings.json`"));
    assert.match(guide, fallback, file);
    assert.match(guide, /`\.pi\/settings\.json`.*`modelOverrides`/, file);
    assert.match(lines.find(line => line.includes("`resolvePiReserveTokens`")), fallback, file);
  }
});

test("Penro reserve clamps distinguish explicit options, configured reserves and defaults", () => {
  const model = { provider: "host", id: "model" };
  const resolve = (window, compaction, reserveTokens) =>
    resolvePiReserveTokens(window, { piSettings: { compaction }, reserveTokens }, undefined, { model });
  assert.equal(resolve(20000, {}), 10000);
  assert.equal(resolve(20000, { reserveTokens: 16384 }), 16384);
  assert.equal(resolve(20000, { reserveTokens: 19999 }), 18976);
  assert.equal(resolve(16000, { enabled: false, reserveTokens: 16384 }), 8000);
  assert.equal(resolve(16000, { reserveTokens: 16384 }), 14976);
  assert.equal(resolve(16384, { reserveTokens: 10, modelOverrides: { "host/model": { reserveTokens: 65536 } } }), 15360);
  assert.equal(resolve(1025, { reserveTokens: 65536 }), 513);
  assert.equal(resolve(1025, {}), 512);
  assert.equal(resolve(1025, {}, 65536), 1024);
  assert.equal(resolve(1025, {}, -1), 0);
  assert.equal(resolve(1025, { reserveTokens: 800 }, 42), 42);
  assert.equal(resolve(1, {}), 0);
});

const reserveCases = [
  [{}, {}, {}],
  [{ reserveTokens: 16384 }, {}, {}, 16384],
  [{}, {}, { reserveTokens: 65536 }, 65536],
  [{ reserveTokens: 1000 }, { reserveTokens: 18000 }, {}, 18000],
  [{ reserveTokens: 9000, modelOverrides: { "host/org/name": { reserveTokens: 19999 } } },
    { reserveTokens: 2000, modelOverrides: { "host/org/name": { keepRecentTokens: 500 } } },
    { enabled: true }, 19999],
  [{ modelOverrides: { "host/org/name": { reserveTokens: 500 } } },
    { modelOverrides: { "host/org/name": { reserveTokens: 19000 } } },
    { modelOverrides: { "host/org/name": { keepRecentTokens: 1000 } } }, 19000],
  [{ modelOverrides: { "org/name": { reserveTokens: 1 }, "host/*": { reserveTokens: 0 }, name: { reserveTokens: 2 } } },
    {}, {}],
  [{ reserveTokens: 17000 }, {}, { modelOverrides: { "host/org/name": { reserveTokens: 0 } } }, 0],
  [{ reserveTokens: 16000, modelOverrides: { "host/org/name": { reserveTokens: 1 } } },
    { modelOverrides: null }, {}, 16000],
];

function checkWindows(t, native) {
  const cwd = temp(t), agentDir = join(cwd, ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  const groups = groupsOf([{ sourceId: "old", message: { role: "assistant", content: text("w".repeat(6000)) } }, user("now")]);
  for (const [global, project, host, configured] of reserveCases) {
    const expected = configured ?? 16384;
    for (const [dir, compaction] of [[agentDir, global], [join(cwd, ".pi"), project]]) {
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ compaction }));
    }
    const manager = native?.SettingsManager.create(cwd, agentDir);
    manager?.applyOverrides({ compaction: host });
    // Pi exposes the effective settings after applyOverrides. Without the SDK,
    // exercise the disk fallback unless the fixture supplies a live reserve.
    const liveReserve = host.modelOverrides?.["host/org/name"]?.reserveTokens ?? host.reserveTokens;
    const settingsHost = manager ?? (liveReserve === undefined ? undefined : { compaction: host });
    for (const contextWindow of [16000, 16384, 20000, 128000, 200000, 1e6]) {
      const model = { provider: "host", id: "org/name", contextWindow };
      const cfg = manager?.getCompactionSettings(model);
      if (cfg) assert.equal(cfg.reserveTokens, expected);
      const ctx = { model, cwd };
      const c = new PenroSessionController({ ...settings({}), agentDir, usableWindow: "100%" }, () => {})
        .configure(ctx, settingsHost);
      const limit = contextWindow - expected;
      const clamped = configured === undefined ? Math.floor(contextWindow / 2) : contextWindow - 1024;
      assert.equal(c.hostReserve, expected);
      assert.equal(c.reserve, limit > 0 ? expected : clamped);
      assert.equal(c.usableWindow, contextWindow - c.reserve);
      const urgentAt = c.usableWindow - c.brakingMargin;
      assert.ok(urgentAt >= 0 && urgentAt < c.usableWindow);
      if (limit > 0) assert.ok(urgentAt < limit);
      if (contextWindow === 1e6 && expected === 16384) assert.equal(urgentAt, 971616);
      if (contextWindow === 20000 && expected === 16384) assert.equal(urgentAt, 2350);
      if (urgentAt > 0) assert.equal(c.policy.decide(groups, urgentAt - 1).urgent, false);
      assert.equal(c.policy.decide(groups, urgentAt).urgent, true);
      assert.equal(compactionRoom(model, { compaction: { reserveTokens: expected } },
        { contextWindow, tokens: 1 }), Math.max(0, limit - 1));
      if (native && limit > 0) {
        assert.equal(native.shouldCompact(urgentAt, contextWindow, cfg), false);
        assert.equal(native.shouldCompact(limit, contextWindow, cfg), false);
        assert.equal(native.shouldCompact(limit + 1, contextWindow, cfg), true);
      } else if (native) {
        assert.equal(native.shouldCompact(1, contextWindow, cfg), true);
      }
    }
  }
}

test("hardUrgent precedes native L4 at 3617 on 20K and respects merged reserves through 1M", t => checkWindows(t));

function checkLiveReserve(t, native) {
  const cwd = temp(t), agentDir = join(cwd, ".pi", "agent");
  mkdirSync(agentDir, { recursive: true });
  const model = { provider: "host", id: "org/name", contextWindow: 200000 };
  const live = { compaction: { reserveTokens: 65536 } };
  const manager = native?.SettingsManager.create(cwd, agentDir);
  manager?.applyOverrides(live);
  const stale = { compaction: { modelOverrides: { "host/org/name": { reserveTokens: 0 } } } };
  for (const dir of [agentDir, join(cwd, ".pi")]) writeFileSync(join(dir, "settings.json"), JSON.stringify(stale));
  const ctx = { model, cwd, getContextUsage: () => ({ tokens: 100000, contextWindow: 200000 }) };
  assert.equal(resolvePiReserveTokens(200000, {}, undefined, ctx, agentDir), 0);
  const c = new PenroSessionController({ ...settings({}), agentDir }, () => {})
    .configure({ ...ctx, settings: manager ? stale : live }, manager);
  assert.equal(c.hostReserve, 65536);
  assert.equal(c.reserve, 65536);
  assert.equal(c.usableWindow, 134464);
  assert.equal(c.room, 34464);
  const at = c.usableWindow - c.brakingMargin;
  const nodes = groupsOf([...round("old"), user("now")]);
  assert.equal(at, 122464);
  assert.equal(c.policy.decide(nodes, at - 1).urgent, false);
  assert.equal(c.policy.decide(nodes, at).urgent, true);
  if (native) {
    const cfg = manager.getCompactionSettings(model);
    assert.equal(cfg.reserveTokens, 65536);
    assert.equal(native.shouldCompact(at, 200000, cfg), false);
    assert.equal(native.shouldCompact(134464, 200000, cfg), false);
    assert.equal(native.shouldCompact(134465, 200000, cfg), true);
  }
}

test("live Pi reserve wins over a stale zero-reserve disk override", t => checkLiveReserve(t));

test("a virtual model grants urgent work against Pi's smaller physical window", () => {
  const model = { provider: "router", id: "auto", api: "pi-virtual", contextWindow: 1e6 };
  const usage = { tokens: 183617, contextWindow: 200000 };
  const ctx = { model, getContextUsage: () => usage, settings: { compaction: { reserveTokens: 16384 } } };
  const c = new PenroSessionController(settings({}), () => {}).configure(ctx);
  const items = [...round("old"), user("now")];
  assert.equal(c.usableWindow, 183616);
  assert.equal(c.usableWindow - c.brakingMargin, 171616);
  assert.equal(c.policy.decide(groupsOf(items), 171615).urgent, false);
  assert.equal(c.policy.decide(groupsOf(items), 171616).urgent, true);
  assert.ok(c.notice(items));
  assert.equal(c.grant.decision.mode, "urgent");

  // A smaller selection still caps the previous route's usage snapshot.
  ctx.model = { provider: "host", id: "small", contextWindow: 32768 };
  assert.equal(c.configure(ctx).usableWindow, 16384);
  assert.equal(c.grant, undefined);
});

function lengthThreshold(t, model, reportedWindow) {
  const f = harness(t, model);
  f.ctx.model = model;
  f.usage.contextWindow = reportedWindow;
  f.hooks.model_select({ model }, f.ctx);
  const old = { role: "assistant" };
  f.entries.push({ sourceId: "old", message: old }, user("now"),
    { sourceId: "short", message: { role: "assistant", stopReason: "length", content: text("ok") } });
  return (tokens, visibleTokens = 0) => {
    f.usage.tokens = tokens;
    old.content = text("x".repeat(visibleTokens * 4));
    const preparation = { tokensBefore: tokens, settings: { reserveTokens: 16384 } };
    return f.hooks.session_before_compact({ reason: "threshold", branchEntries: [], preparation }, f.ctx);
  };
}

// Pi checks the next 200K destination but reports the last successful physical route.
for (const [catalog, reported] of [[1e6, 200000], [1e6, 500000], [1e6, 1e6], [200000, 200000], [undefined, 200000]]) {
  test(`native L4 allowed on virtual ${catalog ?? "unspecified"}/${reported} -> 200000`, t => {
    const model = { provider: "router", id: "auto", api: "pi-virtual", contextWindow: catalog ?? 0 };
    const check = lengthThreshold(t, model, reported);
    if (catalog === 1e6) assert.equal(check(183617, 183617), undefined);
    assert.equal(check(183617), undefined, "short visible projection and length stop");
    if (reported > 200000) {
      assert.equal(check(210000, 210000), undefined, "beyond the destination window");
      assert.equal(check(210000), undefined, "over-window usage with a short visible projection");
    }
    assert.equal(check(183616), undefined, "a virtual selection never defers native L4");
  });
}

for (const [catalog, reported] of [[200000, 200000], [200000, 1e6], [1e6, 200000]]) {
  test(`direct ${catalog}/${reported} respects the smaller window and prepared reserve`, t => {
    const check = lengthThreshold(t, { provider: "host", id: "direct", contextWindow: catalog }, reported);
    assert.deepEqual(check(183616), { cancel: true });
    assert.equal(check(183616, 183617), undefined, "the visible projection alone exceeds the limit");
    assert.equal(check(183617), undefined);
    assert.equal(check(210000), undefined);
  });
}

test("native L4 allowed with a virtual provider or no valid selected window", t => {
  const model = { provider: "virtual", id: "auto", contextWindow: 1e6 };
  const check = lengthThreshold(t, model, 200000);
  assert.equal(check(1000), undefined);
  model.provider = "host";
  for (const window of [undefined, 0, -1, NaN, Infinity]) {
    model.contextWindow = window;
    assert.equal(check(1000), undefined, String(window));
  }
});

function checkEqualRefresh(layer, buildSessionProjection, estimateProjectedContextTokens) {
  const entries = [];
  const append = (id, entry) => entries.push({ ...entry, id, parentId: entries.at(-1)?.id ?? null,
    timestamp: "2026-12-29T00:00:00.000Z" });
  const add = (id, message) => append(id, { type: "message", message });
  const getLeafId = () => entries.at(-1).id;
  const projection = () => buildSessionProjection(entries, getLeafId(), new Map(entries.map(e => [e.id, e])));
  const items = () => projection().entries.flatMap(({ sourceEntry, messages }) =>
    messages.map(message => ({ sourceId: sourceEntry.id, message })));
  const estimate = () => estimateProjectedContextTokens(projection(), entries);
  const contextWindow = 170000;
  const ctx = { model: { provider: "p", id: "cloud", contextWindow }, sessionManager: { getLeafId },
    settings: { compaction: { reserveTokens: 0 } }, getContextUsage: () => ({ tokens: estimate().tokens, contextWindow }) };
  const usage = { input: 1, totalTokens: 1, output: 0, cacheRead: 0, cacheWrite: 0 };
  add("user", { role: "user", content: "Task" });
  add("old", { role: "assistant", content: [call("job")] });
  add("data", { role: "toolResult", toolName: "bash", toolCallId: "job", content: text("line log\n".repeat(4000)) });
  add("next", { role: "user", content: "a".repeat(4 * 149000) });
  let proposed, edits;
  if (layer === "L2") {
    add("ask", { role: "assistant", content: text("OK"), usage, stopReason: "stop" });
    const cuts = selectCuts(items(), { totalTokens: 150000, usableWindow: contextWindow, startTokens: 48000,
      guardUserSpans: 1, settings: { keepRounds: 0, keepTokens: 0, chunkMin: 1000 } });
    proposed = { cuts };
    edits = cuts.map(cut => ({ type: "context_edit", targetId: cut.targetId, replacement: { content: cut.replacementContent } }));
  } else {
    const groups = groupsOf(items());
    const ids = groups.filter(g => g.kind === "work").map(g => g.id);
    const grant = makeGrant(groups, { urgent: true, mode: "urgent", authorizedIds: ids,
      authorizedWorkIds: ids, authorizedSummaryIds: [] }, { preset: "latest" });
    const name = "live_compact_context", changes = [{ start_id: ids[0], text: "Task completed." }];
    add("ask", { role: "assistant", content: [{ ...call("fold", name), arguments: { action: "fold", changes } }],
      usage, stopReason: "toolUse" });
    const plans = planFold(groupsOf(items()), grant, changes);
    add("receipt", { role: "toolResult", toolCallId: "fold", toolName: name, content: text("ok") });
    proposed = { plans, exchangeIds: ["ask", "receipt"], callId: "fold", minimumSaving: 1 };
    edits = foldDrafts(plans, groupsOf(items()));
  }
  // Match the last response bill plus trailing messages to Pi's independent post-edit estimate.
  const [tokens, saved] = layer === "L2" ? [149068, 8834] : [149211, 8792];
  usage.totalTokens = usage.input = tokens - estimate().trailingTokens;
  assert.equal(estimate().tokens, tokens);
  assert.ok(estimate().usageTokens > 0);
  // Without a leaf, expose the invalidated bill as evidence of the refresh.
  // This response has no output or cache charges, so all billed tokens are input.
  const standalone = { ...ctx, sessionManager: undefined, getContextUsage() {
    const { tokens, usageTokens } = estimate();
    return { tokens, contextWindow, input: usageTokens };
  } };
  for (const host of [ctx, standalone]) {
    const c = new PenroSessionController(settings({}), () => {}).configure(host);
    c.proposed = structuredClone(proposed);
    edits.forEach((edit, i) => append("edit" + i, edit));
    assert.equal(estimate().usageTokens, 0);
    assert.equal(estimate().tokens, tokens);
    c.configure(host);
    c.reconcile(items());
    c.reconcile(items());
    assert.equal(c.stats.saved, saved);
    assert.equal(c.latest, tokens);
    assert.equal(c.projectedUsage(host.getContextUsage()).tokens, tokens);
    assert.equal(c.underPressure({ tokens: 144499 }), false);
    assert.equal(c.underPressure({ tokens: 144500 }), true);
    assert.equal(c.underPressure(host.getContextUsage()), true);
    entries.length -= edits.length;
  }
}

// Exercise the actual installed hosts when available, keeping npm test dependency-free on clean checkouts.
const compat = new URL("../.compat/", import.meta.url);
for (const version of existsSync(compat) ? readdirSync(compat).filter(v => /^1\.\d+\.\d+$/.test(v)) : []) {
  const core = new URL(version + "/node_modules/@earendil-works/pi-coding-agent/dist/core/", compat);
  test("Pi " + version + " SettingsManager and shouldCompact agree with the full hardUrgent matrix", async t => {
    const { SettingsManager } = await import(new URL("settings-manager.js", core));
    const { shouldCompact } = await import(new URL("compaction/compaction.js", core));
    checkWindows(t, { SettingsManager, shouldCompact });
    checkLiveReserve(t, { SettingsManager, shouldCompact });
  });
  for (const layer of ["L2", "L3"]) {
    test("Pi " + version + " " + layer + " preserves pressure after an equal-count projection refresh", async () => {
      const { buildSessionProjection } = await import(new URL("session-manager.js", core));
      const { estimateProjectedContextTokens } = await import(new URL("compaction/compaction.js", core));
      checkEqualRefresh(layer, buildSessionProjection, estimateProjectedContextTokens);
    });
  }
}

test("counter cache rejects unsafe files, inconsistent totals and another session's data", t => {
  const root = temp(t);
  const value = { cuts: 2, saved: 4000, folds: 3, foldCalls: 2, native: 1, offloads: 4 };
  assert.ok(saveCounters("id", root, value));
  const path = join(vaultDirectory("id", root), "counters.json");
  assert.deepEqual(loadCounters("id", root), value);
  const data = readFileSync(path, "utf8");
  for (const invalid of ["{", data.padEnd(65537), JSON.stringify({ version: 1, session: "other", value }),
    JSON.stringify({ version: 1, session: "id", value: { ...value, saved: -1 } }),
    JSON.stringify({ version: 1, session: "id", value: { ...value, foldCalls: 4 } })]) {
    writeFileSync(path, invalid);
    assert.equal(loadCounters("id", root), undefined);
  }
  rmSync(path);
  const target = join(root, "other");
  writeFileSync(target, data);
  try {
    symlinkSync(target, path);
  } catch (e) {
    if (e.code === "EPERM" && process.platform === "win32") return t.skip("Creating symlinks requires permission");
    throw e;
  }
  assert.equal(loadCounters("id", root), undefined);
  assert.ok(saveCounters("id", root, { ...value, native: 5 }));
  assert.equal(readFileSync(target, "utf8"), data);
  rmSync(path);
  mkdirSync(path);
  assert.equal(loadCounters("id", root), undefined);
  assert.equal(saveCounters("id", root, value), false);
});

test("directional arguments reject mixed actions and snapshot each own accessor exactly once", async () => {
  let reads = 0;
  const change = Object.create({ correction: true });
  Object.defineProperties(change, { start_id: { value: "r000001" }, text: { get() { reads++; return "ok"; } } });
  const copy = snapshotChangeInputs([change, change]);
  assert.equal(copy, snapshotChangeInputs(copy));
  assert.deepEqual(copy[0], { start_id: "r000001", text: "ok" });
  assert.equal(copy[0], copy[1]);
  assert.equal(reads, 1);
  assert.ok(Object.isFrozen(copy) && Object.isFrozen(copy[0]));
  const unknown = snapshotChangeInputs([{ get invalid() { throw Error("unused"); }, get text() { throw Error("unused"); } }]);
  assert.deepEqual(Object.keys(unknown[0]), ["invalid"]);
  const tool = contextTool(() => ({ state: {}, controller: {
    settings: { stageFold: true }, queue: (_, changes) => changes,
  } }));
  for (const action of ["fold", "replace"]) {
    await assert.rejects(tool.execute("id", { action, queries: ["x"], changes: copy }), /omit "queries".*only action and changes/i);
    await assert.rejects(tool.execute("id", { action, queries: ["x"] }), /requires "changes".*omit "queries"/i);
    for (const [key, value] of [["queries", []], ["queries", null], ["target", ""], ["offset", 0],
      ["limit", 1], ["query", "x"], ["lines", 1], ["charOffset", 0], ["query", undefined]]) {
      await assert.rejects(tool.execute("id", { action, [key]: value, changes: copy }), new RegExp('Omit "' + key + '"'));
    }
    const nonEnumerable = Object.defineProperty({ action, changes: copy }, "offset", { get() { throw Error("unused"); } });
    await assert.rejects(tool.execute("id", nonEnumerable), /Omit "offset"/);
    assert.equal((await tool.execute("id", { action, changes: copy })).details, copy);
  }
  for (const action of ["read", "find"]) for (const changes of [copy, [], null, undefined]) {
    await assert.rejects(tool.execute("id", { action, target: "x", changes }), /omit "changes"/i);
  }
  await assert.rejects(tool.execute("id", Object.create({ action: "fold", changes: copy })), /Expected/);
});

function project(entries, drafts) {
  for (const { targetId, replacement } of drafts) {
    const index = entries.findIndex(item => item.sourceId === targetId);
    assert.ok(index >= 0);
    if (replacement) entries[index].message.content = replacement.content;
    else entries.splice(index, 1);
  }
}

function appliedL3(t, extra) {
  const { c, items } = economicReplay([35000]);
  const state = { sessionId: "l3", shadowPath: temp(t), releaseShadow: true };
  assert.ok(c.notice(items));
  assert.equal(c.grant.minimumSaving, 32000);
  const name = "live_compact_context";
  const message = { role: "assistant", content: [call("fold", name)] };
  items.push({ sourceId: "ask", message });
  const receipt = c.queue("fold", [{ start_id: "rw0", text: "Done." }], items, state);
  const result = { role: "toolResult", toolName: name, toolCallId: "fold", content: text(JSON.stringify(receipt)) };
  items.push({ sourceId: "receipt", message: result });
  c.observe(message, [result], undefined, "ask");
  const drafts = c.commit({ entries: [], message, messageEntryId: "ask", toolResultEntryIds: ["receipt"],
    outcome: "completed" }, items, state);
  project(items, drafts.entries);
  // A later handler expands the visible receipt after commit. Include both checkpoint and exchange.
  const overhead = () => groupsOf(items).reduce((n, g) => g.kind === "user" ? n : n + g.tokens, 0);
  result.content[0].text += "x".repeat((474 + extra - overhead()) * 4);
  assert.equal(overhead(), 474 + extra);
  assert.equal(c.latest, 150000);
  return { c, items };
}

test("an applied L3 draft rebases live usage and starts cooldown even below the final economic minimum", t => {
  for (const [extra, expected] of [[0, 115474], [4000, 119474], [35000, 150474]]) {
    const { c, items } = appliedL3(t, extra);
    c.reconcile(items);
    assert.equal(c.latest, expected);
    assert.equal(c.lastL3Step, c.steps);
    assert.equal(c.postFoldUntil, c.steps + 8);
    assert.equal(c.deferL2, true);
    assert.equal(c.failedRanges.size, extra ? 1 : 0);
    assert.equal(c.receipts.size, extra ? 0 : 1);
    c.reconcile(items);
    assert.equal(c.latest, expected);
  }
});

test("a rewrapped standalone usage sample stays stale across L3 reconciliation", t => {
  const { c: draft, items } = appliedL3(t, 4000);
  for (const mode of ["stable leaf", "standalone", "rebased", "new leaf", "response"]) {
    const usage = { tokens: 150000, input: 145000, cacheRead: 4000, output: 1000, contextWindow: 1e6 };
    let leaf = "turn";
    const ctx = { model: { id: "cloud", contextWindow: 1e6 }, getContextUsage: () => ({ ...usage }),
      settings: { compaction: { reserveTokens: 0 } } };
    if (mode.endsWith("leaf")) ctx.sessionManager = { getLeafId: () => leaf };
    const c = new PenroSessionController(settings({}), () => {}).configure(ctx);
    c.proposed = structuredClone(draft.proposed);
    if (mode === "rebased") usage.tokens = 119474;
    if (mode === "new leaf") leaf = "edit";
    if (mode === "response") c.recordUsage({ stopReason: "stop", usage });
    const expected = mode === "new leaf" || mode === "response" ? 150000 : 119474;
    for (let i = 0; i < 2; i++) {
      c.configure(ctx);
      c.reconcile(items);
      assert.equal(c.latest, expected, mode);
      assert.equal(c.projectedUsage(ctx.getContextUsage()).tokens, expected, mode);
      assert.equal(c.postFoldUntil - c.steps, 8, mode);
    }
  }
});

test("projected edits count one call for two folds, hold L2 four steps and persist every total across reload", async t => {
  const f = harness(t, { id: "gpt-5.4" });
  assert.ok(f.offload("archived"));
  const first = loadCounters("demo", f.shadow);
  assert.equal(first.offloads, 1);
  f.usage.tokens = 995000;
  for (const id of ["1", "2"]) {
    f.entries.push(user(id), { sourceId: "work" + id, message: { role: "assistant", content: text("w".repeat(80000)) } });
  }
  f.entries.push(user("next"));
  assert.match(f.notice(), /rwork1 .*rwork2 /);
  const name = "live_compact_context", tool = f.tools[name];
  const message = { role: "assistant", content: [call("fold", name)] };
  f.entries.push({ sourceId: "ask", message });
  const changes = ["rwork1", "rwork2"].map(start_id => ({ start_id, text: "Done." }));
  const result = await tool.execute("fold", { action: "fold", changes }, undefined, undefined, f.ctx);
  f.entries.push({ sourceId: "receipt", message: { role: "toolResult", toolName: name, toolCallId: "fold", content: result.content } });
  const drafts = f.boundary(message, ["receipt"], "ask").entries;
  assert.deepEqual(loadCounters("demo", f.shadow), first);
  project(f.entries, drafts);
  f.hooks.agent_settled({}, f.ctx);
  const folded = loadCounters("demo", f.shadow);
  assert.equal(folded.foldCalls, 1);
  assert.equal(folded.folds, 2);
  assert.ok(folded.saved - first.saved > 39000);
  const rebased = Number(((995000 - folded.saved + first.saved) / 1000).toFixed(1));
  assert.ok((await f.status()).includes("active " + rebased + "K/"));
  f.usage.tokens = 500000;
  for (let i = 0; i < 6; i++) f.entries.push(...round(String(i)));
  f.entries.push(user("later"), user("current"));
  for (let i = 0; i < 4; i++) assert.equal(f.boundary(), undefined);
  const cuts = f.boundary().entries;
  assert.equal(cuts.length, 3);
  project(f.entries, cuts);
  f.hooks.agent_settled({}, f.ctx);
  const pruned = loadCounters("demo", f.shadow);
  assert.equal(pruned.cuts, 3);
  assert.ok(pruned.saved > folded.saved);
  f.hooks.session_compact({}, f.ctx);
  const totals = { ...pruned, native: 1 };
  assert.deepEqual(loadCounters("demo", f.shadow), totals);
  f.hooks.session_shutdown({}, f.ctx);
  f.hooks.session_start({ reason: "reload" }, f.ctx);
  assert.match(await f.status(), /L2 cuts 3 .*L3 folds 2 .*1 call.*native 1 .*offload 1/);
  f.hooks.session_compact({}, f.ctx);
  assert.deepEqual(loadCounters("demo", f.shadow), { ...totals, native: 2 });
});

for (const layer of ["L2", "L3"]) {
  test(layer + " counts confirmed edits once and keeps fresh Pi usage at 20602 regardless of reconciliation order", () => {
    for (const timing of ["before", "after", "equal"]) {
      const usage = { tokens: timing === "equal" ? 20602 : 80000, contextWindow: 200000, percent: 0 };
      const ctx = { model: { id: "gpt-5.4", contextWindow: usage.contextWindow }, getContextUsage: () => usage };
      const c = new PenroSessionController(settings({}), () => {}).configure(ctx);
      const items = [user("old")];
      if (layer === "L2") {
        const cuts = Array.from({ length: 5 }, (_, i) => {
          const [assistant, result] = round(String(i));
          const cardText = "card " + i;
          result.message.content = text(cardText);
          items.push(assistant, result);
          return { targetId: result.sourceId, tokens: 7100, cardTokens: 100, cardText };
        });
        items.push(user("next"));
        c.proposed = { cuts };
      } else {
        const name = "live_compact_context";
        items.push({ sourceId: "old", message: { role: "assistant", content: text("Done.") } }, user("next"),
          { sourceId: "ask", message: { role: "assistant", content: [call("fold", name)] } },
          { sourceId: "receipt", message: { role: "toolResult", toolName: name, toolCallId: "fold", content: text("ok") } });
        c.proposed = { callId: "fold", exchangeIds: ["ask", "receipt"], minimumSaving: 1,
          plans: [{ ids: ["old"], summary: "Done.", observation: {
            kind: "append", pool: "done", removedTokens: 35000, removedSummaryCount: 0,
          } }] };
      }
      const nextResponse = () => {
        usage.tokens = 20602;
        usage.percent = 100 * usage.tokens / usage.contextWindow;
        c.configure(ctx);
        c.recordUsage({ stopReason: "stop", usage: { input: 20600, output: 2, totalTokens: 20602 } });
      };
      if (timing === "before") {
        usage.tokens = 20602;
        c.configure(ctx); // Pi already repriced the projection, even before turn_end.
      }
      c.reconcile(items);
      assert.equal(c.stats.cuts, layer === "L2" ? 5 : 0);
      assert.equal(c.stats.folds, layer === "L3" ? 1 : 0);
      assert.ok(c.stats.saved > 20602);
      if (timing === "before") assert.equal(c.latest, 20602);
      else {
        const stale = Math.max(0, usage.tokens - c.stats.saved);
        assert.equal(c.latest, stale);
        c.recordUsage({ stopReason: "aborted", usage: { input: 20602 } });
        assert.equal(c.configure(ctx).projectedUsage(usage).tokens, stale);
      }
      nextResponse();
      c.reconcile(items);
      assert.equal(c.configure(ctx).latest, 20602);
      assert.equal(c.projectedUsage(usage).tokens, 20602);
      assert.equal(c.projectedUsage(usage).percent, 100 * 20602 / 200000);
      assert.equal(c.stats.cuts + c.stats.folds, layer === "L2" ? 5 : 1);
    }
  });
}

test("repeated reads of one Pi leaf stay stale until an equal-count refresh after reconciliation", () => {
  let leaf = "turn";
  const ctx = { model: { id: "cloud", contextWindow: 170000 }, settings: { compaction: { reserveTokens: 0 } },
    sessionManager: { getLeafId: () => leaf }, getContextUsage: () => ({ tokens: 149068, contextWindow: 170000 }) };
  const c = new PenroSessionController(settings({}), () => {}).configure(ctx);
  const [assistant, result] = round("old");
  result.message.content = text("card");
  c.proposed = { cuts: [{ targetId: result.sourceId, tokens: 9000, cardTokens: 166, cardText: "card" }] };
  c.configure(ctx);
  c.reconcile([assistant, result, user("next")]);
  assert.equal(c.configure(ctx).latest, 140234);
  assert.equal(c.underPressure(ctx.getContextUsage()), false);
  leaf = "edit";
  assert.equal(c.configure(ctx).latest, 149068);
  assert.equal(c.underPressure(ctx.getContextUsage()), true);
  assert.equal(c.stats.saved, 8834);
});

test("an L2 commit rebases the live usage once, freezes four steps, and never masks hard pressure", () => {
  const ctx = { model: { id: "gpt-5.4", contextWindow: 200000 }, getContextUsage: () => ({ tokens: 60000 }) };
  const c = new PenroSessionController(settings({}), () => {}).configure(ctx);
  const items = [...round("one"), user("next")];
  c.onLocalPrune([{ targetId: "rone", tokens: 9000, cardTokens: 1000 }], items);
  assert.equal(c.latest, 52000);
  assert.equal(c.configure(ctx).latest, 52000);
  assert.equal(c.postFoldUntil, 4);
  for (let i = 0; i < 4; i++) {
    assert.equal(c.notice(items), undefined);
    assert.equal(c.policy.rentDone, 0);
    c.observe({});
  }
  c.notice(items);
  assert.ok(c.policy.rentDone > 0);
  c.onLocalPrune([{ targetId: "rone", tokens: 100000, cardTokens: 1000 }], items);
  assert.equal(c.latest, 0);
  assert.ok(c.policy.decide(groupsOf(items), 183615, { postCompaction: true }).urgent);
});

test("a confirmed L2 cut suppresses the 271K cliff for four steps but allows physical urgency", () => {
  for (const urgent of [false, true]) {
    const usage = { tokens: 271000, contextWindow: 500000 };
    const ctx = { model: { id: "gpt-5.4", contextWindow: usage.contextWindow }, getContextUsage: () => usage };
    const c = new PenroSessionController(settings({}), () => {}).configure(ctx, { compaction: { reserveTokens: 0 } });
    const [assistant, result] = round("old");
    const items = [assistant, result, { sourceId: "work", message: { role: "assistant", content: text("w".repeat(80000)) } }, user("new")];
    result.message.content = text("card");
    c.proposed = { cuts: [{ targetId: result.sourceId, cardText: "card", tokens: 1671, cardTokens: 1 }] };
    c.reconcile(items);
    assert.equal(c.latest, 269330);
    if (urgent) {
      usage.tokens = 499000;
      assert.match(c.configure(ctx, { compaction: { reserveTokens: 0 } }).notice(items), /Low headroom/);
      assert.equal(c.grant.decision.mode, "urgent");
      continue;
    }
    for (let i = 0; i < 4; i++) {
      assert.equal(c.notice(items), undefined);
      assert.equal(c.grant, undefined);
      assert.equal(c.policy.lastCliffHeadroom, undefined);
      c.observe({});
    }
    assert.ok(c.notice(items));
    assert.equal(c.grant.decision.mode, "cliff");
  }
});

test("hard urgency authorizes physical relief without charging post-compaction rent", () => {
  const p = new PolicyController({ usableWindow: 500000, rates: [1, 0.5, 1] });
  const summaries = ["a", "b"].map(id => ({ ...work(id, 30000), kind: "summary" }));
  const nodes = [work("done", 50000), ...summaries, request];
  const decision = p.decide(nodes, 499000, { postCompaction: true });
  assert.equal(decision.urgent, true);
  assert.equal(decision.mode, "urgent");
  assert.deepEqual([p.rentDone, p.rentActive, p.rentSummary, p.rentMixed], [0, 0, 0, 0]);
});

for (const preset of ["latest", "experimental"]) {
  test(preset + " freezes accrued rent when backoff blocks the only urgent grant after L2", () => {
    const usage = { tokens: 51000, contextWindow: 500000 };
    const ctx = { model: { id: "cloud", contextWindow: usage.contextWindow }, getContextUsage: () => usage };
    const live = { compaction: { reserveTokens: 0 } };
    const c = new PenroSessionController({ ...settings({}), preset }, () => {}).configure(ctx, live);
    const [assistant, result] = round("job");
    result.message.content = text("card");
    const items = [{ sourceId: "old", message: { role: "assistant", content: text("w".repeat(200000)) } },
      user("new"), assistant, result];
    assert.equal(c.notice(items), undefined);
    c.observe({});
    const [first] = groupsOf(items);
    const budget = [c.route, preset];
    const key = sha256(JSON.stringify([budget, [groupFingerprint(first)]]));
    c.backoff([{ key, first: first.id, count: 1 }], "exchange_cost");
    c.proposed = { cuts: [{ targetId: result.sourceId, tokens: 1001, cardTokens: 1, cardText: "card" }] };
    c.reconcile(items);
    assert.equal(c.policy.rentDone, 46000);
    assert.ok(c.steps < c.postFoldUntil);
    usage.tokens = 499000;
    assert.equal(c.configure(ctx, live).notice(items), undefined);
    assert.equal(c.noticeDelivered, false);
    assert.equal(c.grant, undefined);
    assert.equal(c.stats.folds, 0);
    assert.equal(c.policy.rentDone, 46000);
    c.failedRanges.clear();
    c.observe({});
    assert.match(c.notice(items), /Low headroom/);
    assert.equal(c.policy.rentDone, 0);
  });
}

test("pressure warnings follow the configured usable window and projected savings", () => {
  const ctx = { model: { id: "cloud", contextWindow: 1e6 } };
  const c = new PenroSessionController(settings({ PI_LIVE_COMPACT_USABLE_WINDOW: "400k" }), () => {}).configure(ctx);
  const usage = { tokens: 340000, contextWindow: 1e6 };
  assert.equal(c.underPressure({ ...usage, tokens: 339999 }), false);
  assert.equal(c.underPressure(usage), true);
  for (let i = 0; i < 32; i++) c.trackProgress(usage, false);
  assert.equal(c.stalled(), true);
  c.observeHostUsage(usage.tokens);
  c.onLocalPrune([{ targetId: "rone", tokens: 2000, cardTokens: 100 }], [...round("one"), user("next")]);
  assert.equal(c.underPressure(usage), false);
});

test("repository paths and file contents contain no confidential preview identifiers", () => {
  const blocked = /step[\s\p{Dash_Punctuation}\u2212_]*5|26[1]223/iu;
  const root = fileURLToPath(new URL("../", import.meta.url));
  let hits = 0;
  function visit(dir) {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if ([".git", ".compat", "node_modules"].includes(item.name)) continue;
      if (blocked.test(item.name)) hits++;
      const path = join(dir, item.name);
      if (item.isDirectory()) visit(path);
      else if (item.isFile() && blocked.test(readFileSync(path, "utf8"))) hits++;
    }
  }
  visit(root);
  assert.equal(hits, 0);
});
