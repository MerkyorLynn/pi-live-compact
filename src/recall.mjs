import { sessionIdOf } from "./pi-session.js";
import { directory } from "./penro-directory.js";
import { archiveTarget } from "./penro-ids.js";
import { Script, createContext } from "node:vm";
import { safeSliceStart, temporaryOutputPath } from "./plan.mjs";
import { isPersisted, readShadowRecord, shadowRecords } from "./shadow.mjs";

const MAX_TEXT = 20000;
const MAX_MATCHES = 100;
const MAX_HIT_LINES = 5;
const MAX_PREVIEW_CHARS = 160;
export const RECALL_SCAN_MAX_BYTES = 64 * 1024 * 1024;
const regexMatchLines = new Script(`
  expression.lastIndex = 0;
  if (!expression.test(text)) {
    result = null;
  } else {
    const lines = text.split("\\n");
    const found = [];
    let more = false;
    for (let i = 0; i < lines.length; i++) {
      expression.lastIndex = 0;
      if (!expression.test(lines[i])) continue;
      if (found.length < maxLines) {
        found.push({ line: i + 1, raw: lines[i].slice(0, maxPreview + 1) });
      } else {
        more = true;
        break;
      }
    }
    result = { found, more };
  }
`);

function matcher(pattern) {
  const regex = /^\/(.*)\/([a-z]*)$/s.exec(pattern);
  if (!regex) {
    return (text) => {
      if (!text.includes(pattern)) return null;
      const lines = text.split("\n");
      const matchLines = [];
      let moreMatches = false;
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].includes(pattern)) continue;
        if (matchLines.length < MAX_HIT_LINES) {
          matchLines.push({ line: i + 1, preview: safeSliceStart(lines[i], MAX_PREVIEW_CHARS) });
        } else {
          moreMatches = true;
          break;
        }
      }
      return { matchLines, ...(moreMatches ? { moreMatches: true } : {}) };
    };
  }
  const context = createContext({
    expression: new RegExp(regex[1], regex[2]), text: "", maxLines: MAX_HIT_LINES, maxPreview: MAX_PREVIEW_CHARS, result: null,
  });
  return (text) => {
    context.text = text;
    context.result = null;
    regexMatchLines.runInContext(context, { timeout: 250 });
    const outcome = context.result;
    if (!outcome) return null;
    const matchLines = Array.from(outcome.found, ({ line, raw }) => ({ line, preview: safeSliceStart(raw, MAX_PREVIEW_CHARS) }));
    return { matchLines, ...(outcome.more ? { moreMatches: true } : {}) };
  };
}

function positiveInteger(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function recordInfo(record) {
  const fullOutputPath = temporaryOutputPath(record.fullOutputPath);
  return {
    toolCallId: record.toolCallId,
    toolName: record.toolName,
    lines: record.lines,
    bytes: record.bytes,
    ...(fullOutputPath ? { fullOutputPath } : {}),
  };
}

function excerpt(record, offset, limit, charOffset = 1) {
  const lines = record.text.split("\n");
  const start = positiveInteger(offset, 1) - 1;
  const end = Math.min(start + positiveInteger(limit, lines.length), lines.length);
  const selected = lines.slice(start, end).join("\n");
  const from = charOffset - 1;
  if (!Number.isSafeInteger(charOffset) || from < 0 || from > selected.length
    || (from > 0 && /[\uDC00-\uDFFF]/.test(selected.charAt(from)) && /[\uD800-\uDBFF]/.test(selected.charAt(from - 1)))) {
    return { error: "字符位置无效，请使用上次返回的 nextCharOffset。" };
  }
  let text = selected.slice(from, from + MAX_TEXT);
  if (from + text.length < selected.length && /[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1);
  return {
    ...recordInfo(record), text, offset: start + 1, linesReturned: start < end ? text.split("\n").length : 0,
    truncated: from > 0 || from + text.length < selected.length || start > 0 || end < lines.length,
    ...(from + text.length < selected.length ? { nextCharOffset: from + text.length + 1 } : {}),
  };
}

function foldIndex(sessionId, root) {
  const rows = [];
  for (const ref of shadowRecords(sessionId, root)) {
    if (ref.version !== "v3") continue;
    try {
      const meta = readShadowRecord(ref, sessionId, { metadataOnly: true });
      if (meta?.archiveKind === "fold" && /^fold:[a-f0-9-]+$/.test(meta.targetId)) {
        rows.push(`${meta.ts} ${meta.targetId}:catalog (${meta.bytes} bytes)`);
      }
    } catch { /* A damaged record cannot hide other entries. */ }
  }
  const text = rows.sort().reverse().join("\n");
  return { toolCallId: "fold:index", text, lines: rows.length, bytes: Buffer.byteLength(text) };
}

function renderArchive(record, catalog) {
  if (record.archiveKind !== "fold") return record;
  const pages = directory(JSON.parse(record.text), record.targetId, record.transcriptVersion === 2);
  const text = catalog ? pages.catalog : pages.transcript;
  return { ...record, text, lines: text.split("\n").length };
}

function readTarget(args, sessionId, root, onRead) {
  const { toolCallId, query, offset, limit, charOffset } = args;
  const parsed = archiveTarget(toolCallId) ?? { key: toolCallId };
  if (!parsed || parsed.resultSeq !== undefined) return { error: "Invalid archive target" };
  const { key, first, last } = parsed;
  const start = first ? Number(first) : positiveInteger(offset, 1);
  const end = last ? Number(last) : first ? start : undefined;
  if (!Number.isSafeInteger(start) || start < 1 || (end !== undefined && (!Number.isSafeInteger(end) || end < start))) {
    return { error: "Invalid line range" };
  }
  const catalog = key.startsWith("fold:") && key.endsWith(":catalog");
  const base = catalog ? key.slice(0, -8) : key;
  const candidates = base.startsWith("cut:") ? [base.slice(4)] :
    /^(ingress|fold):/.test(base) ? [base] : ["ingress:" + base, base];
  let source;
  let record = key === "fold:index" ? foldIndex(sessionId, root) : undefined;
  let skipped = 0;
  for (const id of candidates) {
    if (record) break;
    for (const ref of shadowRecords(sessionId, root)) {
      try {
        const found = readShadowRecord(ref, sessionId,
          base.startsWith("cut:") ? { cutId: id } : { toolCallId: id });
        if (found) {
          record = renderArchive(found, catalog);
          // File reads and all tool aliases identify the same verified body.
          // Ingress uses the original trial key, even after settlement.
          if (!catalog) source = found.archiveKind === "ingress" ? found.targetId : ref.key + ".txt";
          break;
        }
      } catch (error) {
        if (error.toolCallId === id) return { error: `备份校验失败（${error.message}）。` };
        skipped++;
      }
    }
  }
  if (!record) return { error: "当前会话中没有该工具调用的可读备份。", skipped };
  if (query !== undefined) {
    if (typeof query !== "string" || !query || query.length > 512) return { error: "Invalid query" };
    const hits = [];
    const lines = record.text.split("\n");
    for (let i = start - 1; i < Math.min(end ?? lines.length, lines.length); i++) {
      const at = lines[i].indexOf(query);
      if (at < 0) continue;
      hits.push({ line: i + 1, text: lines[i].slice(Math.max(0, at - 60), at + 160) });
      if (hits.length >= Math.min(positiveInteger(limit, 20), MAX_MATCHES)) break;
    }
    onRead?.(record.toolCallId, hits.length && query.trim() ? source : undefined);
    return { ...recordInfo(record), hits };
  }
  const page = excerpt(record, start, end ? end - start + 1 : limit, charOffset);
  if (!page.error) onRead?.(record.toolCallId, page.text.trim() ? source : undefined);
  return page;
}

export function recallShadow(args, sessionId, root, options = {}) {
  if (!sessionId) return { error: "无可召回的持久化会话。" };
  const { toolCallId, pattern, limit, charOffset } = args ?? {};
  if (toolCallId !== undefined && (typeof toolCallId !== "string" || !toolCallId || pattern !== undefined)) {
    return { error: "请只指定 toolCallId 或 pattern 中的一项。" };
  }

  if (toolCallId !== undefined) return readTarget(args, sessionId, root, options.onRead);
  if (charOffset !== undefined) return { error: "charOffset 仅用于按 toolCallId 取回原文。" };
  let matches;
  if (typeof pattern !== "string" || !pattern.length || pattern.length > 200) return { error: "pattern 必须为 1–200 个字符。" };
  try {
    matches = matcher(pattern);
  } catch {
    return { error: "无效的正则表达式。" };
  }
  const hits = [];
  const seen = new Set();
  const maxMatches = Math.min(positiveInteger(limit, 20), MAX_MATCHES);
  const maxScanBytes = positiveInteger(options.maxScanBytes, RECALL_SCAN_MAX_BYTES);
  let skipped = 0;
  let scannedBytes = 0;
  let scanTruncated = false;
  for (const ref of shadowRecords(sessionId, root)) {
    if (seen.has(ref.key)) continue;
    if (scannedBytes >= maxScanBytes) {
      scanTruncated = true;
      break;
    }
    let record;
    try {
      record = readShadowRecord(ref, sessionId);
      if (record) record = renderArchive(record);
    } catch (error) {
      skipped++;
      continue;
    }
    if (!record) continue;
    seen.add(ref.key);
    scannedBytes += record.bytes;
    let found;
    try {
      found = matches(record.text);
    } catch {
      return { error: "正则匹配超时。", hits, skipped };
    }
    if (!found) continue;
    hits.push({ ...recordInfo(record), ...found });
    if (hits.length >= maxMatches) break;
  }
  return { hits, skipped, ...(scanTruncated ? { scanTruncated: true, scannedBytes } : {}) };
}

// Pi's tool validator reads TypeBox's schema kind from the host's global symbol registry.
const kind = Symbol.for("TypeBox.Kind");
const string = (description, maxLength) => ({ [kind]: "String", type: "string", minLength: 1, ...(maxLength ? { maxLength } : {}), description });
const integer = (description) => ({ [kind]: "Integer", type: "integer", minimum: 1, description });

export function createRecallTool(onRead, canRead = () => true) {
  return {
    name: "live_compact_recall",
    label: "Live Compact Recall",
    description: "Search backed-up tool output in the current persisted session, or retrieve its original text by exact toolCallId.",
    parameters: {
      [kind]: "Object",
      type: "object",
      additionalProperties: false,
      properties: {
        toolCallId: string("Tool call ID, cut:id, ingress:id, fold:index, fold:id or fold:id:catalog. Optional #L1-L20."),
        pattern: string("Case-sensitive text or /regex/flags. Use instead of toolCallId.", 200),
        charOffset: integer("Continuation position in the same line range. Pass nextCharOffset with the same offset and limit."),
        offset: integer("First line to retrieve, starting at 1."),
        limit: integer("Maximum lines for toolCallId, or maximum matches for pattern (default 20)."),
      },
    },
    async execute(_callId, args, _signal, _onUpdate, ctx) {
      const manager = ctx.sessionManager;
      const sessionId = isPersisted(manager) && canRead(ctx) ? sessionIdOf(manager) : undefined;
      const { text, ...details } = recallShadow(args, sessionId, undefined, {
        onRead: (target, source) => onRead?.(target, ctx, source),
      });
      const description = JSON.stringify(details);
      return { content: [{ type: "text", text: text === undefined ? description : `${description}\n\n${text}` }], details };
    },
  };
}
