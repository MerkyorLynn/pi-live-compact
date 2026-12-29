// Derived from Penro Loop v1.2.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted to Pi messages and Shadow.
import { estimateTokens as tokens } from "./plan.mjs";
const lex = /"(?:\\[\s\S]|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:"]+/g;

// Sticky matching stops at an unfinished string. One character of lookahead
// makes an over-budget number or literal overflow even if its prefix is valid.
const previewLex = new RegExp("\\s*(" + lex.source + ")", "gy");
function* previewTokens(source, limit) {
  let depth = 0;
  for (const match of source.slice(0, limit + 1).matchAll(previewLex)) {
    const end = match.index + match[0].length;
    if (end > limit) break;
    const token = match[1];
    if (token === "{" || token === "[") depth++;
    if (token === "}" || token === "]") depth--;
    yield { token, depth, end };
  }
}

const PARTIAL = "[partial]";
const PARTIAL_SUFFIX = " " + PARTIAL;

function partialPreview(prefix, limit) {
  if (prefix) return prefix + PARTIAL_SUFFIX;
  return limit >= PARTIAL.length ? PARTIAL : "";
}

export function jsonPreview(source, limit) {
  // A complete value can use the entire budget. Keep a separate boundary
  // for a partial value so the marker never displaces part of a token.
  let end = 0;
  for (const item of previewTokens(source, limit)) {
    if (!item.depth) return source.slice(0, item.end);
    if (item.end <= limit - PARTIAL_SUFFIX.length) end = item.end;
  }
  return partialPreview(source.slice(0, end), limit);
}

export function previewKeys(object) {
  const limit = 500;
  let keys = "", end = 0;
  for (const [i, key] of Object.keys(object).entries()) {
    const separator = i ? ", " : "";
    if (i === 32 || keys.length + separator.length + key.length > limit) {
      return partialPreview(keys.slice(0, end), limit);
    }
    keys += separator + key;
    if (keys.length <= limit - PARTIAL_SUFFIX.length) end = keys.length;
  }
  return keys;
}

// JSON.parse has validated the input. Bound the search for the value as
// well as the preview itself, including the lexer's one-character lookahead.
export function jsonValuePreview(text, limit, from = 0) {
  const offset = text.slice(from, from + limit).search(/\S/);
  if (offset < 0) return partialPreview("", limit);
  const start = from + offset;
  return jsonPreview(text.slice(start, start + limit + 1), limit);
}

// Walk back from the closing bracket. Commas inside strings or nested
// containers cannot start the last element. Never scan the unbounded middle.
function lastElement(text, open, count, limit) {
  const tail = text.slice(-2 * limit).trimEnd();
  let depth = 0, quoted = false;
  for (let i = tail.length - 2; i >= 0; i--) {
    const char = tail[i];
    if (char === '"') {
      const quote = i;
      while (i > 0 && tail[i - 1] === "\\") i--;
      if ((quote - i) % 2 === 0) quoted = !quoted;
    } else if (!quoted) {
      if (char === "]" || char === "}") depth++;
      if (char === "[" || char === "{") depth--;
      if (char === "," && !depth) return jsonValuePreview(tail, limit, i + 1);
    }
  }
  // A long last element may start near the front instead. Only trust a
  // top-level comma when the validated array length proves it is the last.
  if (open < 0) return PARTIAL;
  const head = text.slice(open + 1, open + 1 + 2 * limit + 1);
  for (const { token, depth, end } of previewTokens(head, 2 * limit)) {
    if (!depth && token === "," && --count === 1) return jsonValuePreview(text, limit, open + 1 + end);
  }
  return PARTIAL;
}

export function jsonArraySamples(text, count) {
  const limit = 500;
  const open = text.slice(0, limit).search(/\S/);
  const first = open < 0 ? PARTIAL : jsonValuePreview(text, limit, open + 1);
  return [first, count === 1 ? first : lastElement(text, open, count, limit)];
}

function pretty(text) {
  if (!/^\s*[\[{]/.test(text)) return text;
  try {
    JSON.parse(text);
  } catch {
    return text;
  }
  const terms = Array.from(text.matchAll(lex));
  let depth = 0,
    previous = '',
    formatted = '',
    offset = 0;
  const gaps = [];
  for (const [index, term] of terms.entries()) {
    if (term.index > offset) gaps.push([index, text.slice(offset, term.index)]);
    offset = term.index + term[0].length;
    const token = term[0],
      closing = token === ']' || token === '}';
    if (closing) depth--;
    if (depth > 80 || formatted.length > 4_000_000) return text;
    const newline =
      (closing && !['{', '['].includes(previous)) || (!closing && ['{', '[', ','].includes(previous));
    formatted += (newline ? '\n' + '  '.repeat(depth) : previous === ':' ? ' ' : '') + token;
    if (token === '{' || token === '[') depth++;
    previous = token;
  }
  if (offset < text.length) gaps.push([terms.length, text.slice(offset)]);
  if (formatted === text) return text;
  return `@@json-layout ${JSON.stringify(gaps)}\n` + formatted;
}
function render(content) {
  if (Array.isArray(content))
    return content
      .map((block) => {
        if (block.type === 'text') return pretty(String(block.text ?? ''));
        if (block.type === 'tool_call' || block.type === 'toolCall') {
          const body =
            typeof block.arguments === 'string'
              ? pretty(block.arguments)
              : JSON.stringify(block.arguments, null, 2);
          return `tool: ${block.name}\n${body}`;
        }
        return JSON.stringify(block, null, 2);
      })
      .join('\n');
  return pretty(content);
}
function wrapLine(line) {
  if (
    (line.length < 1000 || (Buffer.byteLength(line) < 3000 && tokens(line + '\n') <= 2048)) &&
    !/^@@ (?:r|x)\d+ revision=/.test(line) &&
    !line.startsWith('@@continued ')
  )
    return;
  const parts = [];
  let part = '';
  for (const char of line) {
    part += char;
    if (Buffer.byteLength(part) >= 1000) {
      parts.push(part);
      part = '';
    }
  }
  if (part) parts.push(part);
  for (let i = 0; i < parts.length; i++) {
    if (tokens(JSON.stringify(parts[i]) + '\n') <= 2048) continue;
    const chars = Array.from(parts[i]);
    if (chars.length === 1) throw Error('Token estimator exceeds archive line budget');
    const mid = Math.floor(chars.length / 2);
    parts.splice(i, 1, chars.slice(0, mid).join(''), chars.slice(mid).join(''));
    i--;
  }
  return parts;
}

// Keep the logical text and the unescaped UTF-16 lengths of its fragments
// together. A literal "@@continued" in the input is itself escaped.
export function forEachReadableRow(content, visit) {
  for (const text of render(content).split("\n")) {
    const parts = wrapLine(text);
    if (!parts) visit(text);
    else visit(text, parts, ["@@continued " + parts.length, ...parts.map(part => JSON.stringify(part))]);
  }
}

export function readable(content) {
  const output = [];
  forEachReadableRow(content, (text, _parts, lines) => output.push(lines ? lines.join("\n") : text));
  return output.join("\n");
}

export function recoverBody(view) {
  const input = view.split('\n'),
    lines = [];
  for (let index = 0; index < input.length; index++) {
    const marker = /^@@continued (\d+)$/.exec(input[index]);
    if (!marker) {
      lines.push(input[index]);
      continue;
    }
    const count = Number(marker[1]);
    lines.push(
      input
        .slice(index + 1, index + 1 + count)
        .map((part) => JSON.parse(part))
        .join(''),
    );
    index += count;
  }
  const marker = lines[0]?.match(/^@@json-layout (\[.*\])$/);
  if (!marker) return lines.join('\n');
  const gaps = new Map(JSON.parse(marker[1]));
  const terms = lines.slice(1).join('\n').match(lex) ?? [];
  return terms.map((term, index) => (gaps.get(index) ?? '') + term).join('') + (gaps.get(terms.length) ?? '');
}
