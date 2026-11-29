import { Script, createContext } from "node:vm";
import { temporaryOutputPath } from "./plan.mjs";
import { readShadowRecord, shadowRecords } from "./shadow.mjs";

const MAX_TEXT = 20000;
const MAX_MATCHES = 100;
const regexTest = new Script("expression.lastIndex = 0; expression.test(text)");

function matcher(pattern) {
  const regex = /^\/(.*)\/([a-z]*)$/s.exec(pattern);
  if (!regex) return (text) => text.includes(pattern);
  const context = createContext({ expression: new RegExp(regex[1], regex[2]), text: "" });
  return (text) => {
    context.text = text;
    return regexTest.runInContext(context, { timeout: 25 });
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

export function recallShadow(args, sessionId, root) {
  if (!sessionId) return { error: "无可召回的持久化会话。" };
  const { toolCallId, pattern, offset, limit, charOffset } = args ?? {};
  if (toolCallId !== undefined && (typeof toolCallId !== "string" || !toolCallId || pattern !== undefined)) {
    return { error: "请只指定 toolCallId 或 pattern 中的一项。" };
  }

  if (charOffset !== undefined && toolCallId === undefined) return { error: "charOffset 仅用于按 toolCallId 取回原文。" };
  let matches;
  if (toolCallId === undefined) {
    if (typeof pattern !== "string" || !pattern.length || pattern.length > 200) return { error: "pattern 必须为 1–200 个字符。" };
    try {
      matches = matcher(pattern);
    } catch {
      return { error: "无效的正则表达式。" };
    }
  }
  const hits = [];
  const seen = new Set();
  const maxMatches = Math.min(positiveInteger(limit, 20), MAX_MATCHES);
  let skipped = 0;
  for (const ref of shadowRecords(sessionId, root)) {
    if (seen.has(ref.key)) continue;
    let record;
    try {
      record = readShadowRecord(ref, sessionId, { toolCallId });
    } catch (error) {
      if (toolCallId !== undefined && error.toolCallId === toolCallId) {
        return { error: `备份校验失败（${error.message}）。` };
      }
      skipped++;
      continue;
    }
    if (!record) continue;
    if (toolCallId !== undefined) return excerpt(record, offset, limit, charOffset);
    seen.add(ref.key);
    try {
      if (!matches(record.text)) continue;
    } catch {
      return { error: "正则匹配超时。", hits, skipped };
    }
    hits.push(recordInfo(record));
    if (hits.length >= maxMatches) break;
  }
  return toolCallId !== undefined ? { error: "当前会话中没有该工具调用的可读备份。", skipped } : { hits, skipped };
}

// Pi's tool validator reads TypeBox's schema kind from the host's global symbol registry.
const kind = Symbol.for("TypeBox.Kind");
const string = (description, maxLength) => ({ [kind]: "String", type: "string", minLength: 1, ...(maxLength ? { maxLength } : {}), description });
const integer = (description) => ({ [kind]: "Integer", type: "integer", minimum: 1, description });

export function createRecallTool() {
  return {
    name: "live_compact_recall",
    label: "Live Compact Recall",
    description: "Search backed-up tool output in the current persisted session, or retrieve its original text by exact toolCallId.",
    parameters: {
      [kind]: "Object",
      type: "object",
      additionalProperties: false,
      properties: {
        toolCallId: string("Exact tool call ID. Use instead of pattern."),
        pattern: string("Case-sensitive text or /regex/flags. Use instead of toolCallId.", 200),
        charOffset: integer("Continuation position in the same line range. Pass nextCharOffset with the same offset and limit."),
        offset: integer("First line to retrieve, starting at 1."),
        limit: integer("Maximum lines for toolCallId, or maximum matches for pattern (default 20)."),
      },
    },
    async execute(_callId, args, _signal, _onUpdate, ctx) {
      const manager = ctx.sessionManager;
      const sessionId = manager?.isPersisted?.() === false ? undefined : manager?.getSessionId?.();
      const { text, ...details } = recallShadow(args, sessionId);
      const description = JSON.stringify(details);
      return { content: [{ type: "text", text: text === undefined ? description : `${description}\n\n${text}` }], details };
    },
  };
}
