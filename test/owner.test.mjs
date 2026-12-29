import assert from "node:assert/strict";
import test from "node:test";
import { billionOwner } from "../src/owner.mjs";

test("recognizes the current proxy route, including Responses, without consulting ambient settings", () => {
  for (const prefix of ["/bili/", "/bili/responses/"]) {
    assert.equal(billionOwner({}, { baseUrl: "http://localhost:8787" + prefix + "https://upstream.example/v1" }, {}), "proxy_route");
  }
  assert.equal(billionOwner({}, { baseUrl: "https://other.example/v1" }, { BILLION_CONTEXT_PROXY: "http://localhost:8787" }), undefined);
  assert.equal(billionOwner({}, undefined, { PI_LIVE_COMPACT_OWNER: "billion" }), "explicit");
});

test("native Pi requires a runtime marker and a command from the official extension", () => {
  const pi = { getCommands: () => [{ name: "acp", source: "extension", sourceInfo: { path: "X:\\node_modules\\billion-context\\dist\\agent\\billion-context.js" } }] };
  assert.equal(billionOwner(pi, {}, { BILLION_CONTEXT_NATIVE: "pi" }), "native_extension");
  assert.equal(billionOwner(pi, {}, {}), undefined);
  assert.equal(billionOwner(pi, {}, { BILLION_CONTEXT_NATIVE: "pi", BILI_NATIVE_PI: "0" }), undefined);
  assert.equal(billionOwner({ getCommands: () => [{ name: "acp", source: "extension", sourceInfo: { path: "/unrelated/acp.js" } }] }, {}, { BILLION_CONTEXT_NATIVE: "pi" }), undefined);
});

test("Billion inline needs live evidence even when Pi commands are disabled", t => {
  const env = { BILLION_CONTEXT_NATIVE: "pi" };
  const tools = [{ name: "compress", sourceInfo: { path: "/other/dist/agent/pi-native.js" } }];
  const pi = { getCommands: () => [], getAllTools: () => tools };
  assert.equal(billionOwner(pi, {}, env), undefined);
  tools[0].sourceInfo = { source: "npm:billion-context@0.1.217" };
  assert.equal(billionOwner(pi, {}, env), "native_extension");
  assert.equal(billionOwner(pi, {}, {}), undefined);
  assert.equal(billionOwner(pi, {}, { ...env, BILLION_CONTEXT_PLUGIN: "0" }), undefined);
  tools.length = 0;
  assert.equal(billionOwner(pi, {}, env), undefined);
  for (const name of ["native-fetch-intercept", "native-ws-intercept"]) {
    const flag = Symbol.for("billion-context." + name);
    const previous = Object.getOwnPropertyDescriptor(globalThis, flag);
    t.after(() => { if (previous) Object.defineProperty(globalThis, flag, previous); else delete globalThis[flag]; });
    globalThis[flag] = true;
    assert.equal(billionOwner(pi, {}, env), "native_extension");
    assert.equal(billionOwner(pi, {}, { ...env, BILI_NATIVE_PI: "0" }), undefined);
    delete globalThis[flag];
  }
});
