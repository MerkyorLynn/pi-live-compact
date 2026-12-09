import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
  const result = spawnSync(process.execPath, [process.env.npm_execpath, ...args], {
    cwd: cache, encoding: "utf8", timeout: 60000, maxBuffer: 4 * 1024 * 1024,
  });
  if (result.status !== 0) {
    const stderr = result.stderr?.split("\n").find((line) => /error/i.test(line));
    throw new Error(result.error?.code || stderr || `npm exited with status ${result.status}`);
  }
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
  piLiveCompact({ on(name, handler) { handlers[name] = handler; } });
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

const logs = mkdtempSync(join(tmpdir(), "pi-lc-compat-"));
process.env.PI_LIVE_COMPACT_LOG = join(logs, "events.jsonl");
try {
  for (const version of ["1.5.2", "1.7.0"]) {
    let module;
    try {
      module = hostModule(version);
    } catch (error) {
      console.log(`SKIP Pi ${version} (${error.message})`);
      continue;
    }
    await checkHost(await import(pathToFileURL(module).href));
    console.log(`PASS Pi ${version} (real projection, three recent rounds intact, no repeated edit)`);
  }
} finally {
  rmSync(logs, { recursive: true, force: true });
}
