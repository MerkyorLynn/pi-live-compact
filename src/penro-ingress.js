// Derived from Penro Loop v1.2.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for Pi Live Compact from DSH Live Compact.
import { resolve, sep } from "node:path";
import { realpathSync } from "node:fs";
import { sessionPaused } from "./penro-route.js";
import { validArchiveId } from "./penro-ids.js";
import { jsonArraySamples, jsonPreview, jsonValuePreview, previewKeys } from "./penro-structure-view.js";
import { rememberOriginal } from "./shadow.mjs";
import { estimateTokens, safeSliceStart, safeSliceEnd } from "./plan.mjs";
import { POLICY_PRIORS, computeBashIngressThreshold, measuredPreviewFloorBase, shouldOffloadMeasuredIngress } from "./penro-policy.js";

const excluded = new Set([
  "live_compact_context", "live_compact_recall", "edit", "write", "todo_write", "subagent_run", "job_kill", "job_list",
]);
const reads = new Set(["read", "read_file", "view", "fs_read", "str_replace_editor"]);
const diagnostic = /error\b|exception\b|\b(?:fail(?:ed)?|fatal|panic:|traceback|TS\d+|HTTP [45]\d\d)/i;

function touchesVault(args, path, cwd) {
  const root = resolve(path);
  const input = JSON.stringify(args ?? {})
    .replaceAll("\\\\", "/")
    .toLowerCase();
  if (
    input.includes(root.replaceAll("\\", "/").toLowerCase()) ||
    /live-compact[\\/]shadow|compaction-spine[\\/]shadow|spine-shadow/.test(input)
  )
    return true;
  for (const path of [args?.path, args?.file_path, args?.file, args?.directory]) {
    if (typeof path !== "string") continue;
    let full = resolve(cwd ?? process.cwd(), path);
    if (full === root || full.startsWith(root + sep)) return true;
    try {
      full = realpathSync(full);
    } catch {}
    if (full === root || full.startsWith(root + sep)) return true;
  }
  return false;
}

function structured(text, lines, preset) {
  // The measured preview cost is part of the frozen paper-v1 offload decision.
  const paper = preset === "paper-v1";
  // Only paper-v1 needs the exact opener beyond the preview budget.
  let openAt;
  if (paper) {
    const leading = /^\s*[[{]/.exec(text);
    if (!leading) return;
    openAt = leading[0].length - 1;
  } else if (!/^[\s[{"\dtfn-]/.test(text)) return;
  const keys = paper ? obj => Object.keys(obj).slice(0, 32).join(", ").slice(0, 500) : previewKeys;
  try {
    const obj = JSON.parse(text);
    // Preserve the source spelling of scalar values, including numbers
    // outside JS precision. An oversized string or number is indivisible.
    if (obj === null || typeof obj !== "object") return paper ? undefined : jsonValuePreview(text, 1000);
    if (Array.isArray(obj)) {
      if (!obj.length) return paper ? undefined : "JSON array (0)";
      const [first, last] = paper
        ? [obj[0], obj.at(-1)].map(value => JSON.stringify(value).slice(0, 500))
        : jsonArraySamples(text, obj.length);
      return `JSON array (${obj.length})\nFirst: ${first}\nLast: ${last}`;
    }
    const sample = paper ? text.slice(openAt, openAt + 1000) : jsonValuePreview(text, 1000);
    return `JSON object keys: ${keys(obj)}\nSample: ${sample}`;
  } catch {}
  if (lines.length < 2) return;
  const records = lines.filter(s => /\S/.test(s));
  if (records.length < 2) return;
  try {
    const first = JSON.parse(records[0]);
    for (const line of [...records.slice(0, 16), ...records.slice(-16)]) {
      const record = JSON.parse(line);
      if (!record || typeof record !== "object" || (paper && Array.isArray(record))) return;
    }
    const sample = line => paper ? line.slice(0, 700) : jsonPreview(line, 700);
    const fields = Array.isArray(first) ? "" : " keys: " + keys(first);
    return `NDJSON (${records.length} records)${fields}\nFirst: ${sample(records[0])}\nLast: ${sample(records.at(-1))}`;
  } catch {}
}

function excerpt(lines) {
  const head = safeSliceStart(lines.slice(0, 30).join("\n"), 1500);
  const tail = safeSliceEnd(lines.slice(-35).join("\n"), 1750);
  const error = lines.findIndex((line) => diagnostic.test(line));
  const parts = [head];
  if (error >= 0) {
    const at = lines[error].search(diagnostic);
    parts.push(`[first error @ line ${error + 1}] ${lines[error].slice(Math.max(0, at - 150), at + 450)}`);
  }
  parts.push(
    lines.length > 65 ? `[omitted lines 31–${lines.length - 35}, edges may be clipped]` : "[middle omitted]",
    tail,
  );
  return parts.join("\n");
}

const pressureTools = new Set(["bash", "powershell", "grep", "find", "ls", "glob", "fs_search"]);

function pressureCandidate({ toolName, content, isError, details }) {
  // Pi sets isError for failed built-ins. Honor explicit failures from adapters too.
  return pressureTools.has(toolName) && content.length === 1 && isError === false &&
    !details?.timedOut && !details?.aborted && !details?.error &&
    (details?.exitCode ?? details?.exit_code ?? 0) === 0;
}

function allowStructuredContent(name, structuredContent) {
  if (structuredContent === undefined) return true;
  if (name === "read") return typeof structuredContent === "string";
  if (name === "bash" || name === "powershell") {
    return Boolean(
      structuredContent && typeof structuredContent === "object" &&
      !Array.isArray(structuredContent) && typeof structuredContent.output === "string",
    );
  }
  return false;
}

export function offload(event, ctx, state, controller, settings, guarded) {
  const { toolName: name, toolCallId: callId, content, details, isError, input } = event;
  if (sessionPaused(state) || !settings.ingressOffload || !state.releaseShadow || !validArchiveId("ingress", callId) ||
      event.parentToolCallId || !allowStructuredContent(name, event.structuredContent) || excluded.has(name) ||
      (name === "str_replace_editor" && input?.command !== "view") ||
      !Array.isArray(content) || !content.length ||
      content.some(b => b.type !== "text" || typeof b.text !== "string") ||
      touchesVault(input, state.shadowPath, ctx.cwd)) return;
  const read = reads.has(name);
  const text = content.map(b => b.text).join("\n");
  if (!text.isWellFormed()) return;
  const policy = controller.policy;
  const cw = controller.cacheWriteMultiplier ?? 1;
  const readCap = POLICY_PRIORS.DEFAULT_READ_HARD_CAP;
  const base = read
    ? readCap
    : computeBashIngressThreshold(
        controller.rates, cw, controller.latest, policy.getCarrySteps(),
        POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS, policy.getOffloadPrior(), readCap,
      );
  const dynamicThreshold = isError ? Math.max(POLICY_PRIORS.ERROR_INGRESS_FLOOR_TOKENS, base) : base;
  const threshold = settings.ingressMinTokens > 0 ? Math.max(dynamicThreshold, settings.ingressMinTokens) : dynamicThreshold;
  const large = text.length > 200000;
  // Pi estimates plain text tool results as ceil(chars / 4). The current
  // usage excludes this result, so compare the two possible appends once.
  const pressure = !large && controller.settings.preset === "latest" && controller.room > 0 &&
    Math.ceil(text.length / 4) >= controller.room && pressureCandidate(event);
  const floor = pressure
    ? Math.min(threshold, Math.max(settings.ingressMinTokens, 2 * POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS))
    : threshold;
  if (!large && Buffer.byteLength(text) * 2 < floor) return;
  const total = estimateTokens(text);
  if (!large && total <= floor) return;
  const lines = text.split("\n");
  const { preset } = controller.settings;
  const body = ((!isError || preset !== "paper-v1") && structured(text, lines, preset)) || excerpt(lines);
  const target = "ingress:" + callId;
  const preview = `${body}\n[shadow:${target}]\n[Live Compact ingress preview: ${lines.length} lines, ~${total} tokens. Use live_compact_context read ${target}#L1-L120 or find with query.]`;
  const cost = estimateTokens(preview);
  const bodyTokens = estimateTokens(body);
  if (cost >= total) return;
  const priced = large || read || (total > threshold && shouldOffloadMeasuredIngress(
    controller.rates, cw, controller.latest, policy.getCarrySteps(), total, cost,
    policy.getOffloadPrior(), readCap, bodyTokens,
  ));
  if (!priced && (!pressure || Math.ceil(preview.length / 4) >= controller.room ||
      total < 2 * measuredPreviewFloorBase(cost, bodyTokens) || !guarded?.())) return;
  const backup = rememberOriginal({
    targetId: target, toolCallId: target, toolName: name, text, archiveKind: "ingress",
    fullOutputPath: details?.fullOutputPath,
  }, state.sessionId, state.shadowPath);
  if (backup.status !== "stored") return;
  controller.recordOffload(target, total - cost, backup.path);
  controller.log({ event: "ingress", target, savedTokens: total - cost,
    ...(!priced ? { reason: "append-only-pressure" } : {}) });
  return {
    content: [{ type: "text", text: preview.toWellFormed() }],
    details,
    isError,
    ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
  };
}
