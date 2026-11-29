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
