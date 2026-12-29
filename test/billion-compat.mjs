// Run each mode in a fresh process: Billion installs process-wide transport hooks.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const [mode, hostPath, billionPath, order = "live-first"] = process.argv.slice(2);
if (!mode) {
  const prefix = fileURLToPath(new URL("../.compat/billion/", import.meta.url));
  const host = join(prefix, "node_modules/@earendil-works/pi-coding-agent");
  const peer = join(prefix, "node_modules/billion-context");
  if (!existsSync(join(peer, "package.json")) || !existsSync(join(host, "package.json"))) {
    const npmArgs = ["install", "--prefix", prefix, "--ignore-scripts", "--no-save",
      "--no-package-lock", "--no-audit", "--no-fund", "--registry", "https://registry.npmjs.org",
      "@earendil-works/pi-coding-agent@1.7.0", "billion-context@0.1.217"];
    const opts = { stdio: "inherit", timeout: 120000 };
    const install = process.env.npm_execpath && existsSync(process.env.npm_execpath)
      ? spawnSync(process.execPath, [process.env.npm_execpath, ...npmArgs], opts)
      : process.platform === "win32"
        ? spawnSync("npm.cmd", npmArgs, { ...opts, shell: true })
        : spawnSync("npm", npmArgs, opts);
    assert.equal(install.status, 0);
  }
  for (const scenario of ["local", "routed", "inline", "proxy"]) {
    for (const sequence of ["inline", "proxy"].includes(scenario) ? ["live-first", "billion-first"] : ["live-first"]) {
      const child = spawnSync(process.execPath, [process.argv[1], scenario, host, peer, sequence],
        { stdio: "inherit", timeout: 90000 });
      assert.equal(child.status, 0, scenario + " " + sequence);
    }
  }
  process.exit(0);
}
assert.ok(["local", "inline", "proxy", "routed"].includes(mode));
const root = mkdtempSync(join(tmpdir(), "pi-billion-compat-"));
const config = join(root, "bili.json");
const log = join(root, "events.jsonl");
const shadow = join(root, "shadow");
for (const key of Object.keys(process.env)) {
  if (/^(?:BILI_|BILLION_CONTEXT_|PI_LIVE_COMPACT_)/.test(key)) delete process.env[key];
}
Object.assign(process.env, {
  BILI_CONFIG_FILE: config, BILI_SESSIONS_DIR: join(root, "bili-sessions"), ACP_AUTO_UPDATE: "0",
  XDG_CONFIG_HOME: join(root, "config"), XDG_CACHE_HOME: join(root, "cache"), XDG_DATA_HOME: join(root, "data"),
  XDG_STATE_HOME: join(root, "state"), PI_CODING_AGENT_DIR: join(root, "agent"),
  // Keep L2 eligible on the loopback fixture so zero edits prove Billion took over.
  PI_LIVE_COMPACT_BILLING_MODE: "metered",
  PI_LIVE_COMPACT_START: "1000", PI_LIVE_COMPACT_GUARD_USER_SPANS: "0", PI_LIVE_COMPACT_SHADOW: shadow, PI_LIVE_COMPACT_LOG: log,
  PI_LIVE_COMPACT_SETTLE_SWEEP: "1",
});
mkdirSync(process.env.PI_CODING_AGENT_DIR);
const engine = mode !== "local";
writeFileSync(config, JSON.stringify({ pi: { subagents: false }, update: { enabled: false } }));
let requests = 0;
let stage = "read";
let requested = false;
let sawFolded = false;
let sawRestored = false;
const originalToolText = "sample 1 ordinary line";
let blockId;
const original = "ORIGINAL_FIXTURE_CONTENT";
const summaryText = "All six numbered fixture files were read in order. Each contained 430 ordinary output rows; the host completed the checkpoint after the sixth read.";
const wire = [];
const results = [];
const provider = createServer(async (req, res) => {
  try {
    let input = "";
    for await (const chunk of req) input += chunk;
    const body = JSON.parse(input);
    assert.ok(req.url.endsWith("/chat/completions"));
    writeFileSync(join(root, "wire-" + (requests + 1) + ".json"), JSON.stringify(body));
    const tools = body.tools?.map((t) => t.function?.name) ?? [];
    const messages = body.messages ?? [];
    wire.push({ tools, ids: JSON.stringify(messages).match(/\bm\d{3,}\b/g)?.slice(-12) ?? [],
      hasCard: JSON.stringify(messages).includes("spine-checkpoint") });
    const i = ++requests;
    assert.ok(i < 23, "unexpected extra requests");
    const history = messages.filter(m => m.role !== "system").map(m => typeof m.content === "string" ? m.content : JSON.stringify(m.content)).join("\n");
    const receipt = history.match(/· (b\d+) full summary/);
    if (receipt) blockId = receipt[1];
    const folded = JSON.stringify(messages).includes(summaryText) && !history.includes(originalToolText);
    sawFolded ||= folded;
    if (sawFolded && stage === "restore" && requested && existsSync(join(root, "restored.txt"))) {
      const restored = readFileSync(join(root, "restored.txt"), "utf8");
      sawRestored = Array.from({ length: 6 }, (_, j) => j + 1).every(j =>
        restored.includes(readFileSync(join(root, "sample-" + j), "utf8")));
    }
    let action;
    if ((stage === "fold" || stage === "restore") && !requested) {
      requested = true;
      const refs = messages.filter(m => m.role !== "system").flatMap(m => [...String(m.content).matchAll(/>(m\d+)<\/acp>/g)].map(x => x[1]));
      if (stage === "fold") {
        assert.ok(refs.length >= 2);
        action = { name: "compress", arguments: JSON.stringify({ content: refs[0] + "–" + refs.at(-2) + " Fixture\n" + summaryText }) };
      } else {
        assert.ok(blockId, "missing real folded block id");
        action = { name: "decompress", arguments: JSON.stringify({ blockId, full: true, toFile: join(root, "restored.txt") }) };
      }
    }
    const delta = action ? { role: "assistant", tool_calls: [{index: 0, id: "acp-" + i, type: "function", function: action}] } : i <= 6 ? { role: "assistant", tool_calls: [{ index: 0, id: "read-" + i,
      type: "function", function: { name: "read", arguments: JSON.stringify({ path: join(root, "sample-" + i) }) } }] }
      : { role: "assistant", content: "COMPAT_DONE" };
    const chunk = (fields) => "data: " + JSON.stringify({ id: "chatcmpl-" + i, object: "chat.completion.chunk",
      created: 1700000000, model: "fixture", ...fields }) + "\n\n";
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(chunk({ choices: [{ index: 0, delta, finish_reason: null }] })
      + chunk({ choices: [{ index: 0, delta: {}, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 20000, completion_tokens: 40, total_tokens: 20040 } }) + "data: [DONE]\n\n");
  } catch (e) { results.push(String(e)); res.writeHead(500); res.end("fixture error"); }
});
async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}
const port = await listen(provider);
const upstream = "http://127.0.0.1:" + port + "/v1";
let baseUrl = upstream;
let proxy, session;
const manifest = (folder) => JSON.parse(readFileSync(join(folder, "package.json"), "utf8"));
const host = resolve(hostPath), billion = resolve(billionPath);
assert.equal(manifest(host).version, "1.7.0");
assert.equal(manifest(billion).version, "0.1.217");
console.log(JSON.stringify({ mode, order, pid: process.pid, evidence: root }));
try {
  if (mode === "proxy" || mode === "routed") {
    const socket = createServer();
    const proxyPort = await listen(socket);
    await new Promise((done) => socket.close(done));
    const origin = "http://127.0.0.1:" + proxyPort;
    proxy = spawn(process.execPath, [join(billion, manifest(billion).bin.bili), "--host", "127.0.0.1", "--port", String(proxyPort)],
      { stdio: ["ignore", "ignore", "inherit"], env: process.env });
    let ready = false;
    for (let i = 0; i < 150 && proxy.exitCode === null; i++) {
      try { ready = (await fetch(origin + "/__bili/health", { signal: AbortSignal.timeout(500) })).ok; } catch {}
      if (ready) break;
      await delay(100);
    }
    assert.ok(ready, "real Billion proxy did not become ready");
    baseUrl = origin + "/bili/" + upstream;
    if (mode === "proxy") process.env.BILLION_CONTEXT_PROXY = origin;
  } else if (mode === "inline") process.env.BILI_PI_INLINE = "1";

  const sdkFile = (name) => pathToFileURL(join(host, "dist/core", name + ".js")).href;
  const { AuthStorage } = await import(sdkFile("auth-storage"));
  const { ModelRuntime } = await import(sdkFile("model-runtime"));
  const { DefaultResourceLoader } = await import(sdkFile("resource-loader"));
  const { SettingsManager } = await import(sdkFile("settings-manager"));
  const { SessionManager } = await import(sdkFile("session-manager"));
  const { createAgentSession } = await import(sdkFile("sdk"));
  const modelsPath = join(root, "models.json");
  writeFileSync(modelsPath, JSON.stringify({ providers: { fixture: { baseUrl, api: "openai-completions", apiKey: "offline",
    models: [{ id: "fixture", name: "Local deterministic provider", input: ["text"], contextWindow: 200000, maxTokens: 4096 }] } } }));
  const runtime = await ModelRuntime.create({ modelsPath, credentials: AuthStorage.inMemory({ fixture: { type: "api_key", key: "offline" } }), refreshOnCreate: false });
  const liveEntry = fileURLToPath(new URL("../src/extension.js", import.meta.url));
  const paths = [liveEntry];
  if (["inline", "proxy"].includes(mode)) paths.push(join(billion, manifest(billion).pi.extensions[0]));
  if (order === "billion-first") paths.reverse();
  const settings = SettingsManager.inMemory({ compaction: { enabled: true }, retry: { enabled: false } });
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  const loader = new DefaultResourceLoader({ cwd: root, agentDir, settingsManager: settings, additionalExtensionPaths: paths,
    noSkills: true, noPromptTemplates: true, noContextFiles: true, noThemes: true });
  await loader.reload();
  const opened = await createAgentSession({ cwd: root, agentDir, modelRuntime: runtime, model: runtime.getModel("fixture", "fixture"),
    settingsManager: settings, resourceLoader: loader, sessionManager: SessionManager.create(root, join(root, "sessions")) });
  assert.deepEqual(opened.extensionsResult.errors, []);
  session = opened.session;
  await session.bindExtensions({});
  for (let i = 1; i <= 6; i++) writeFileSync(join(root, "sample-" + i), ("sample " + i + " ordinary line\n").repeat(430));
  await session.prompt(original + " Read the six fixture files in order, then finish.");
  if (engine) {
    await session.prompt("Checkpoint the six reads.");
    stage = "fold";
    await session.prompt("Fold the completed fixture history.");
    stage = "restore";
    requested = false;
    await session.prompt("Restore the folded history.");
    await session.prompt("Confirm restored fixture history.");
  }
  const entries = session.sessionManager.getEntries();
  const edits = entries.filter((e) => e.type === "context_edit").length;
  const reads = entries.filter((e) => e.message?.role === "toolResult" && e.message.toolName === "read" && !e.message.isError).length;
  const events = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(JSON.parse) : [];
  const owners = events.filter((x) => x.event === "ownership");
  const summary = { mode, order, requests, reads, edits, owners, captured: existsSync(join(shadow, "v3")),
    peers: [...new Set(wire.flatMap(x => x.tools).filter(n => /compress|recall|expand|search/.test(n)))], wire, results,
    sawFolded, sawRestored, blockId, last: entries.filter((e) => e.message?.role === "assistant").at(-1)?.message?.stopReason };
  writeFileSync(join(root, "result.json"), JSON.stringify(summary, null, 2));
  assert.deepEqual(results, []);
  assert.equal(summary.last, "stop");
  assert.equal(reads, 6);
  assert.ok(engine ? edits === 0 : edits > 0);
  assert.equal(summary.captured, !engine);
  assert.equal(owners.some((x) => x.owner === "billion"), engine);
  if (engine) assert.ok(summary.peers.some(n => /compress/.test(n)), "Billion compression tools missing on upstream wire");
  if (engine) { assert.ok(sawFolded, "original was not folded on wire"); assert.ok(sawRestored, "original was not restored on wire"); }
  console.log(JSON.stringify({ mode, order, requests, reads, edits, sawFolded, sawRestored, blockId, peers: summary.peers, owners, captured: summary.captured, pass: true }));
} finally {
  session?.dispose();
  provider.closeAllConnections();
  provider.close();
  if (proxy && proxy.exitCode === null) proxy.kill("SIGTERM");
}
process.exit(0);
