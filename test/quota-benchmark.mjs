import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [baselineDir, candidateDir] = process.argv.slice(2);
const versions = await Promise.all([baselineDir, candidateDir].map(async dir => {
  const { default: extension } = await import(pathToFileURL(join(resolve(dir), "src/extension.js")));
  return extension;
}));
const rounds = 11;
const raw = "ordinary output row\n".repeat(420);
for (const pairs of [0, 1000]) {
  const samples = [[], []];
  for (let pass = 0; pass < 24; pass++) {
    for (const version of [pass % 2, 1 - pass % 2]) {
      const root = mkdtempSync(join(tmpdir(), "pi-lc-p95-"));
      try {
        const dir = join(root, "v3", "a".repeat(32));
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        for (let i = 0; i < pairs; i++) {
          const file = join(dir, i.toString(16).padStart(32, "0"));
          writeFileSync(file + ".txt", raw);
          writeFileSync(file + ".meta.json", "{}");
        }
        Object.assign(process.env, { PI_LIVE_COMPACT_SHADOW: root, PI_LIVE_COMPACT_LOG: join(root, "events"),
          PI_LIVE_COMPACT_START: "20000", PI_LIVE_COMPACT_GUARD_USER_SPANS: "0", PI_LIVE_COMPACT_KEEP_ROUNDS: "3" });
        const hooks = {};
        versions[version]({ on: (name, fn) => { hooks[name] = fn; } });
        const ctx = { sessionManager: { getSessionId: () => "current", isPersisted: () => true },
          getContextUsage: () => ({ tokens: 50000, contextWindow: 200000 }) };
        const row = (id, message) => ({ sourceEntry: { id }, messages: [message] });
        const projection = [row("user", { role: "user", content: "fixture" })];
        for (let i = 0; i < rounds; i++) {
          projection.push(row("a" + i, { role: "assistant", content: [{ type: "toolCall", name: "read", id: String(i), arguments: {} }] }),
            row("r" + i, { role: "toolResult", toolName: "read", toolCallId: String(i), content: [{ type: "text", text: raw }] }));
        }
        hooks.session_start({}, ctx);
        const event = { outcome: "completed", entries: [], turnIndex: 1, toolResultEntryIds: ["r10"], context: { contextEntries: projection } };
        const started = performance.now();
        const out = hooks.turn_end(event, ctx);
        const ms = performance.now() - started;
        assert.equal(out.entries.length, 8);
        hooks.session_shutdown({}, ctx);
        if (pass >= 4) samples[version].push(ms);
      } finally { rmSync(root, { recursive: true, force: true }); }
    }
  }
  console.log(JSON.stringify({ pairs, proposalsPerBoundary: 8, warmup: 4, measured: 20, versions: samples.map(values => {
    const ordered = [...values].sort((a,b) => a-b);
    return { p50Ms: (ordered[9]+ordered[10])/2, p95Ms: ordered[18], samplesMs: values };
  }) }));
}
