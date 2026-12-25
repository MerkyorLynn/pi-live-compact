import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Drive the actual SDK with a loopback provider. No model or account required.
export async function checkSession(core, root) {
  const requests = [];
  const provider = createServer(async (req, res) => {
    let input = "";
    for await (const chunk of req) input += chunk;
    const body = JSON.parse(input);
    requests.push(body);
    const n = requests.length;
    const notice = body.messages.find(m => JSON.stringify(m.content).includes("<live_compact_notice>"));
    const start_id = /(r[a-f0-9]+) \(\d+ tokens/.exec(JSON.stringify(notice))?.[1];
    if (n === 2) console.log("SDK notice", Boolean(notice), "parsed ID", Boolean(start_id));
    const change = { start_id, text: "Earlier step completed successfully." };
    const delta = n === 2 && start_id ? {
      role: "assistant", tool_calls: [{ index: 0, id: "fold-real", type: "function",
        function: { name: "live_compact_context", arguments: JSON.stringify({ action: "fold", changes: [change] }) } }],
    } : { role: "assistant", content: n === 1 ? "historical work\n".repeat(4000) : "DONE" };
    const chunk = fields => "data: " + JSON.stringify({ id: "chatcmpl-" + n, object: "chat.completion.chunk",
      created: 1700000000, model: "fixture", ...fields }) + "\n\n";
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(chunk({ choices: [{ index: 0, delta, finish_reason: null }] })
      + chunk({ choices: [{ index: 0, delta: {}, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }],
        usage: { prompt_tokens: 98000, completion_tokens: 40, total_tokens: 98040 } }) + "data: [DONE]\n\n");
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  const baseUrl = "http://127.0.0.1:" + provider.address().port + "/v1";
  let session;
  const previousStatus = process.env.PI_LIVE_COMPACT_STATUS;
  try {
    process.env.PI_LIVE_COMPACT_STATUS = "0";
    const sdk = name => import(pathToFileURL(join(core, name + ".js")).href);
    const { AuthStorage } = await sdk("auth-storage");
    const { ModelRuntime } = await sdk("model-runtime");
    const { DefaultResourceLoader } = await sdk("resource-loader");
    const { SettingsManager } = await sdk("settings-manager");
    const { SessionManager } = await sdk("session-manager");
    const { createAgentSession } = await sdk("sdk");
    const agentDir = join(root, "agent");
    mkdirSync(agentDir, { recursive: true });
    const modelsPath = join(root, "models.json");
    writeFileSync(modelsPath, JSON.stringify({ providers: { fixture: { baseUrl, api: "openai-completions", apiKey: "offline",
      models: [{ id: "fixture", name: "Fixture", input: ["text"], contextWindow: 100000, maxTokens: 4096 }] } } }));
    const runtime = await ModelRuntime.create({ modelsPath, credentials: AuthStorage.inMemory({
      fixture: { type: "api_key", key: "offline" },
    }), refreshOnCreate: false });
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
    const loader = new DefaultResourceLoader({ cwd: root, agentDir, settingsManager,
      additionalExtensionPaths: [fileURLToPath(new URL("../src/extension.js", import.meta.url))],
      noSkills: true, noPromptTemplates: true, noContextFiles: true, noThemes: true });
    await loader.reload();
    const manager = SessionManager.create(root, join(root, "sessions"));
    const opened = await createAgentSession({ cwd: root, agentDir, modelRuntime: runtime, model: runtime.getModel("fixture", "fixture"),
      settingsManager, resourceLoader: loader, sessionManager: manager });
    assert.deepEqual(opened.extensionsResult.errors, []);
    session = opened.session;
    const status = [], widgets = new Map(), notifications = [];
    await session.bindExtensions({ uiContext: {
      setStatus(key, value) { if (key === "live-compact") status.push(value); },
      setWidget: (key, value) => widgets.set(key, value),
      notify: text => notifications.push(text),
    } });
    const command = args => session.prompt("/live-compact " + args);
    await command("status");
    assert.match(notifications.at(-1), /Live Compact[\s\S]*statusbar off$/);
    await command("panel on");
    assert.equal(widgets.get("live-compact").length, 3);
    assert.deepEqual(status, []);
    await command("statusbar on");
    assert.match(status.at(-1), /^LC\[/);
    await command("preset paper-v1");
    assert.match(status.at(-1), /paper-v1/);
    status.length = 0;
    widgets.clear();
    await session.reload();
    assert.match(status.at(-1), /paper-v1/);
    assert.equal(widgets.get("live-compact").length, 3);
    await command("freeze");
    assert.match(status.at(-1), /frozen/);
    await command("disable");
    await session.reload();
    await command("status");
    assert.match(notifications.at(-1), /session disabled .*freeze on[\s\S]*statusbar on$/);
    await command("unfreeze");
    assert.match(status.at(-1), /disabled/);
    await command("enable");
    await session.reload();
    await command("status");
    assert.match(notifications.at(-1), /session enabled .*freeze off[\s\S]*statusbar on$/);
    assert.doesNotMatch(status.at(-1), /frozen|disabled/);
    await command("preset experimental");
    assert.match(status.at(-1), /experimental/);
    status.length = 0;
    await command("status-bar off");
    assert.deepEqual(status, [undefined]);
    delete process.env.PI_LIVE_COMPACT_STATUS;
    await session.reload();
    await command("help");
    assert.match(notifications.at(-1), /statusbar on\|off[\s\S]*statusbar off$/);
    await command("preset latest");
    assert.match(widgets.get("live-compact")[0], /latest/);
    await command("widget off");
    assert.equal(widgets.get("live-compact"), undefined);
    assert.equal(requests.length, 0);
    await session.prompt("Complete a first step.");
    await session.prompt("Start next task.");
    const entries = manager.getEntries();
    const result = entries.find(e => e.message?.toolName === "live_compact_context")?.message;
    assert.equal(requests.length, 3, "Expected a stage notice followed by a solo tool round");
    assert.ok(result && !result.isError, JSON.stringify(result?.content));
    assert.equal(entries.filter(e => e.type === "context_edit").length, 1);
    assert.deepEqual(status, [undefined]);
    const last = JSON.stringify(requests.at(-1).messages);
    assert.ok(last.includes("<penro_directory>") && !last.includes("historical work"));
    assert.ok(!JSON.stringify(entries).includes("<live_compact_notice>"));
    const reopened = SessionManager.open(manager.getSessionFile()).buildSessionProjection();
    assert.ok(JSON.stringify(reopened.messages).includes("<penro_directory>"));
  } finally {
    if (previousStatus === undefined) delete process.env.PI_LIVE_COMPACT_STATUS;
    else process.env.PI_LIVE_COMPACT_STATUS = previousStatus;
    session?.dispose();
    provider.closeAllConnections();
    provider.close();
  }
}
