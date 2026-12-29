import assert from "node:assert/strict";
import test from "node:test";
import { PenroSessionController } from "../src/penro-session.js";
import { settings } from "../src/penro-route.js";
import { readTargets } from "../src/penro-read-targets.js";
import { readable, recoverBody } from "../src/penro-structure-view.js";
import { directory } from "../src/penro-directory.js";
import { phantomLengthThreshold, reserveTokens } from "../src/pi-compaction.js";
import { POLICY_PRIORS } from "../src/penro-policy.js";

const model = { provider: "test", id: "DeepSeekFlash202612[1m]", contextWindow: 200000 };
const controller = (preset = "experimental") => new PenroSessionController(settings({
  PI_LIVE_COMPACT_PRESET: preset, PI_LIVE_COMPACT_HYSTERESIS: "3.5",
}), () => {}).configure({ model });

test("preset priority, aliases, model transitions, immutable paper settings and invalidation", () => {
  assert.equal(settings({}).preset, "latest");
  assert.equal(settings({ PENRO_PRESET: "paper-v1" }).preset, "paper-v1");
  assert.equal(settings({ PI_LIVE_COMPACT_PRESET: "vnext", PENRO_PRESET: "experimental" }).preset, "latest");
  assert.equal(settings({ PI_LIVE_COMPACT_HYSTERESIS: "-1" }).activeWorkHysteresis, 2);
  const c = controller("latest");
  for (const preset of ["latest", "experimental"]) {
    c.setPreset(preset);
    for (const id of [model.id, "deepseek_v4_flash-202612", "provider/DeepSeek-V4-Flash[1m]"]) {
      c.configure({ model: { ...model, id } });
      assert.equal(c.policy.settings.lambda, 2);
      assert.equal(c.policy.settings.activeWorkHysteresis, 3.5);
    }
    c.configure({ model: { ...model, id: "Pro" } });
    assert.equal(c.policy.settings.lambda, 2);
    c.configure({ model: { ...model, id: "deepseek-v4-pro" } });
    assert.equal(c.policy.settings.lambda, 1);
  }
  c.recordOffload("ingress:prior", 12);
  c.grant = {};
  c.settings.foldConservatism = 4;
  c.setPreset("paper-v1");
  c.configure({ model });
  assert.equal(c.policy.settings.lambda, 1);
  assert.equal(c.policy.settings.activeWorkHysteresis, 2);
  assert.equal(c.pending.size, 0);
  assert.equal(c.grant, undefined);
  assert.equal(c.stats.saved, 12);
});

test("Pi reserve follows provider/model then global then 16384, including explicit zero", () => {
  const c = controller();
  assert.equal(c.policy.cfg.usableWindow, 183616);
  const compaction = { reserveTokens: 23000, modelOverrides: { ["test/" + model.id]: { reserveTokens: 30000 } } };
  c.configure({ model }, { compaction });
  assert.equal(c.policy.cfg.usableWindow, 170000);
  assert.equal(reserveTokens({ ...model, provider: "other" }, { compaction }), 23000);
  assert.equal(reserveTokens(model, { compaction: { reserveTokens: 0 } }), 0);
  assert.equal(reserveTokens(model, { compaction: { reserveTokens: -1 } }), 16384);
});

test("v1.2.1 latest keeps archive misses, done compactions and tau cumulative", () => {
  const c = controller("latest");
  const { est } = c.policy;
  c.reread("fold:one");
  est.doneCompactions = 3;
  const tau = est.getTau();
  for (let turn = 0; turn < 10; turn++) {
    c.policy.decide([], 10000);
    c.onUserTurn();
  }
  assert.equal(est.archiveMisses, 1);
  assert.equal(est.doneCompactions, 3);
  assert.equal(est.getDoneMissRate(), 1 / 3);
  assert.equal(est.getTau(), tau);
});

test("experimental misses decay, quiet turns restore tau and compaction intervals set carry", () => {
  const c = controller();
  const p = c.policy, est = p.est;
  const initial = p.getReuseTau();
  c.reread("fold:index");
  c.reread("fold:one");
  c.reread("fold:two");
  assert.equal(c.stats.miss, 1);
  const boosted = p.getReuseTau();
  assert.ok(boosted > initial);
  c.onUserTurn();
  assert.equal(est.archiveMisses, POLICY_PRIORS.ARCHIVE_FEEDBACK_DECAY);
  assert.equal(p.getReuseTau(), boosted);
  c.onUserTurn();
  assert.ok(p.getReuseTau() < boosted && p.getReuseTau() > initial);
  for (let i = 0; i < 30; i++) p.decide([], 100 + i);
  c.onNativeCompacted();
  assert.equal(p.getCarrySteps(), 16);
});

test("delayed offload rereads transfer a trial once within the experimental 256-entry window", () => {
  const c = controller();
  c.recordOffload("ingress:one", 47);
  c.onUserTurn();
  for (let n = 0; n < 250; n++) c.observe({});
  c.reread("ingress:one");
  c.reread("ingress:one");
  assert.equal(c.stats.reread, 1);
  assert.equal(c.policy.getOffloadPrior().toFixed(4), "0.1818");
  for (let n = 0; n < 257; n++) c.recordOffload("ingress:" + n, 10);
  assert.equal(c.pending.size, 256);
  assert.ok(!c.pending.has("ingress:0"));
  for (let n = 0; n < 257; n++) c.reread("ingress:" + n);
  assert.equal(c.resolved.size, 256);
  assert.equal(c.stats.reread, 257);
  assert.equal(c.stats.miss, 0);
});

test("phantom length requires short output, short thinking and projected headroom", () => {
  const check = (text, thinking, size = 100) => phantomLengthThreshold([{
    role: "assistant", stopReason: "length", content: [{ type: "text", text }, { type: "thinking", thinking }],
  }], 10000, 0, () => size);
  assert.ok(check("", ""));
  assert.ok(!check("x".repeat(64), ""));
  assert.ok(!check("", "x".repeat(1000)));
  assert.ok(!check("", "", 7700));
});

const read = (command, root) => readTargets("bash", JSON.stringify({ command }), root);

test("Windows drive, UNC and relative reads survive literal shell parsing and POSIX escapes", () => {
  for (const root of ["C:\\repo\\.penro\\own", "\\\\server\\share\\.penro\\own"]) {
    const file = root + "\\tool-out\\t01.txt";
    for (const cmd of ["cat " + file, 'head -n 20 "' + file + '"', "cat .penro\\own\\tool-out\\t01.txt",
      "cat .\\tool-out\\t01.txt", "\\cat tool-out/t01.txt"]) {
      assert.deepEqual(read(cmd, root), ["tool-out/t01.txt"], cmd);
    }
    assert.deepEqual(read("cat " + file.replace("own", "other"), root), []);
    assert.deepEqual(read("echo ok \\&\\& cat " + file, root), []);
    assert.deepEqual(read("echo " + file + " && cat other >" + file, root), []);
  }
  assert.deepEqual(read("env LC_ALL=C grep -n needle .penro/history.txt"), ["history.txt"]);
  for (const cmd of ["false && cat", "echo", "git add", "sed -i 's/a/b/'", "cat other >", "rg --files"]) {
    assert.deepEqual(read(cmd + " .penro/history.txt"), []);
  }
});

test("only successful read operands teach reuse, including a private Shadow body", () => {
  const c = controller();
  const root = "/vault/v3/own", file = "a".repeat(32) + ".txt";
  const send = (name, args, isError = false) => c.observe({
    content: [{ type: "toolCall", name, id: "call", arguments: args }],
  }, [{ toolCallId: "call", isError }], root);
  send("write", { path: "/tmp/skip" });
  send("read", { path: "/tmp/skip" }, true);
  send("bash", { command: "echo /tmp/skip" });
  assert.equal(c.lastRead.size, 0);
  send("read", { path: "C:\\src\\code.js" });
  send("bash", { command: "head -n 10 C:/src/code.js" });
  assert.deepEqual([...c.lastRead], [["C:/src/code.js", 5]]);
  send("bash", { command: "cat file\\ name.txt" });
  assert.equal(c.lastRead.get("file name.txt"), 6);
  c.recordOffload("ingress:foo", 20, root + "/" + file);
  send("bash", { command: "cat " + root + "/" + file }, true);
  assert.equal(c.stats.reread, 0);
  send("bash", { command: "cat " + root + "/" + file });
  send("read", { path: root + "/" + file });
  assert.equal(c.stats.reread, 1);
  assert.equal(c.stats.miss, 0);
  send("read", { path: root + "/" + "b".repeat(32) + ".txt" });
  assert.equal(c.stats.miss, 1);
});

test("readable transcript preserves whitespace, duplicate JSON keys, large numbers and Unicode", () => {
  const original = ' {"large":9007199254740993123,  "large":2,"str":"' + "🐈".repeat(3000) + '"}  ';
  const view = readable(original);
  assert.match(view, /^@@json-layout /);
  assert.match(view, /@@continued /);
  assert.equal(recoverBody(view), original);
  const messages = [{ role: "assistant", content: [{ type: "text", text: original }] }];
  assert.match(directory(messages, "fold:abc").transcript, /@@json-layout/);
  assert.doesNotMatch(directory(messages, "fold:abc", false).transcript, /@@json-layout/);
  assert.equal(recoverBody(readable("@@continued 8")), "@@continued 8");
});

test("PowerShell tracks literal reads across drive-letter case and ignores non-read operands", () => {
  const root = "C:\\user data\\vault", name = "a".repeat(32) + ".txt";
  const file = "'c:\\user data\\vault\\" + name + "'";
  const read = command => readTargets("powershell", JSON.stringify({ command }), root);
  for (const command of ["Get-Content -LiteralPath", "GC -path", "cat -Raw", "get-content -Encoding utf8 -Path"]) {
    assert.deepEqual(read(command + " " + file + " | Select-Object -First 2"), [name]);
  }
  for (const command of ["Set-Content -Path", "Out-File", "echo", "Remove-Item", "Get-Content input >", "Write-Host"]) {
    assert.deepEqual(read(command + " " + file), []);
  }
  const files = new Set();
  readTargets("pwsh", JSON.stringify({ cmd: 'gc -LiteralPath "c:\\repo\\src.js" -Tail 10' }), root, files);
  assert.deepEqual([...files], ["C:/repo/src.js"]);
});

test("PowerShell single quotes preserve dollar signs and decode doubled apostrophes", () => {
  const name = "b".repeat(32) + ".txt";
  for (const folder of ["$data", "O'Brien", "O'Brien $data"]) {
    const root = "C:\\" + folder + "\\vault";
    const path = root + "\\" + name;
    const command = "Get-Content -LiteralPath '" + path.replaceAll("'", "''") + "'";
    assert.deepEqual(readTargets("powershell", JSON.stringify({ command }), root), [name], folder);
  }
  const files = new Set();
  const cmd = "gc 'c:\\$data\\O''Brien.txt' | cat; gc \"C:\\$data\\other.txt\"; gc $dynamic";
  readTargets("pwsh", JSON.stringify({ cmd }), undefined, files);
  assert.deepEqual([...files], ["C:/$data/O'Brien.txt"]);
});
