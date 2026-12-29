// Derived from Penro Loop by Xiangjin Xie. Apache-2.0, see NOTICE and LICENSE-PENRO.
import { estimateTokens, isCard, safeSliceStart, textOf, tokenQuarters } from "./plan.mjs";
import { forEachReadableRow } from "./penro-structure-view.js";
import { validArchiveId } from "./penro-ids.js";

export function checkpointId(message) {
  if (message.role !== "assistant") return;
  return /\n\[shadow:fold:([a-f0-9-]+)\]\n<penro_directory>\n/.exec(textOf(message.content))?.[1];
}

function messageLinks(message) {
  const links = [];
  const child = checkpointId(message);
  if (child) links.push(`- Earlier stage → fold:${child}:catalog`);
  const id = message.toolCallId;
  if (message.role === "toolResult" && validArchiveId("ingress", id)) {
    const pointer = `[shadow:ingress:${id}]`;
    if (textOf(message.content).includes(pointer)) links.push("- " + pointer);
    if (isCard(message.content)) links.push(`- [shadow:cut:${id}]`);
  }
  return links;
}

// Cumulative line costs let overlapping ranges pack a span without rendering
// or splitting the body again. Only recall needs the actual transcript.
function lineCosts(message, structured, output) {
  const costs = [0];
  const search = output?.search;
  function append(text, parts, lines) {
    // One UTF-16 unit costs at most 1.5 tokens. Most log lines need
    // neither clipping nor a transcript during speculative pricing.
    if (!output && !parts && text.length < 1000) {
      costs.push(costs[costs.length - 1] + estimateTokens(text) + 1);
      return;
    }
    const first = search && output.lines.length + 1;
    let segments, offset = 0;
    for (let index = 0; index < (lines?.length ?? 1); index++) {
      let line = lines ? lines[index] : text;
      // Continued rows begin with a header. Count the unescaped payload
      // once per fragment, regardless of the rendered quotes and escapes.
      if (search && parts && index > 0) {
        (segments ??= []).push({ line: output.lines.length + 1, offset });
        offset += parts[index - 1].length;
      }
      do {
        let part = safeSliceStart(line, 6000);
        let tokens = estimateTokens(part);
        while (tokens > 1950) {
          part = safeSliceStart(part, Math.ceil(part.length / 2));
          tokens = estimateTokens(part);
        }
        costs.push(costs.at(-1) + tokens + 1);
        output?.lines.push(part);
        if (search && !parts && (offset || line.length !== part.length)) {
          (segments ??= []).push({ line: output.lines.length, offset });
          offset += part.length;
        }
        line = line.slice(part.length);
      } while (line);
    }
    if (search) {
      search.lines.push(text);
      search.locations.push(segments ?? first);
    }
  }
  const id = message.toolCallId;
  append(message.role + (id ? " " + id : ""));
  if (structured) {
    forEachReadableRow(message.content, append);
  } else {
    const body = message.content.map(b => b.type === "text" ? b.text : JSON.stringify(b)).join("\n");
    for (const text of body.split("\n")) append(text);
  }
  return costs;
}

function messageView(message, views) {
  // Identical plain assistant text has identical lines and links. Tool
  // results and structured messages also depend on IDs or other blocks.
  const { role, content, toolCallId } = message;
  const plain = role === "assistant" && !toolCallId && Array.isArray(content) &&
    content.length === 1 && content[0].type === "text" && typeof content[0].text === "string";
  const key = plain ? content[0].text : message;
  let view = views?.get(key);
  if (!view) {
    view = { message, links: messageLinks(message) };
    views?.set(key, view);
  }
  return view;
}

const INLINE_LIMIT = 760 * 4;
const catalogEntry = target => `- ${target}:catalog`;
const wrap = inline => "<penro_directory>\n" + inline + "\n</penro_directory>";
const spanEntry = ({ label, tokens, first, last }, target) =>
  `- ${label} [~${tokens} tok] → ${target}#L${first}-L${last}`;

function openSpan() {
  return { first: 1, last: 0, tokens: 0, label: "" };
}

// Append as many whole lines as fit. If none fit, close the previous
// message's trailing span and retry the same line in an empty span.
function extendSpan(span, view, start) {
  const { costs, message } = view;
  const limit = costs[start] + 2000 - span.tokens;
  let end = costs.length - 1;
  if (costs[end] > limit) {
    let lo = start;
    while (end - lo > 1) {
      const mid = (lo + end) >>> 1;
      if (costs[mid] <= limit) lo = mid;
      else end = mid;
    }
    end = lo;
  }
  if (!span.tokens) {
    const id = message.toolCallId;
    span.label = view.label ??= message.role + (validArchiveId("ingress", id) ? " " + id : "");
  }
  span.tokens += costs[end] - costs[start];
  span.last += end - start;
  return end;
}

function closeSpan(span) {
  span.first = span.last + 1;
  span.tokens = 0;
}

// Links precede all spans, even when the referenced message is beyond the
// inline cutoff. Keep direct edges only, never flatten their descendants.
function* entries(messages, target, structured, views, output) {
  const prepared = messages.map(message => messageView(message, views));
  const links = new Set();
  for (const view of prepared) for (const link of view.links) links.add(link);
  yield* links;

  const span = openSpan();
  for (const view of prepared) {
    const costs = view.costs ??= lineCosts(view.message, structured, output);
    let start = 0;
    while ((start = extendSpan(span, view, start)) < costs.length - 1) {
      yield spanEntry(span, target);
      closeSpan(span);
    }
  }
  if (span.tokens) yield spanEntry(span, target);
}

function inlineDirectory(entries, target) {
  let inline = catalogEntry(target);
  let cost = tokenQuarters(inline);
  for (const entry of entries) {
    cost += 1 + tokenQuarters(entry);
    if (cost > INLINE_LIMIT) break;
    inline += "\n" + entry;
  }
  return wrap(inline);
}

export function directoryText(messages, target, views = new Map()) {
  return inlineDirectory(entries(messages, target, true, views), target);
}

export const checkpoint = (text, target, index) => text + "\n[shadow:" + target + "]\n" + index;
const sampleTarget = "fold:00000000-0000-0000-0000-000000000000";
const fixedCost = tokenQuarters(checkpoint("a", sampleTarget, wrap("")));
const catalogCost = tokenQuarters(catalogEntry(sampleTarget));

export function checkpointMinimum(messages, views) {
  return estimateTokens(checkpoint("a", sampleTarget, directoryText(messages, sampleTarget, views)));
}

// Charge the newline and static text once. The numeric fields are decimal
// ASCII, and the label can include a tool ID. Round only the final checkpoint.
const spanBase = 1 + tokenQuarters(spanEntry({ label: "", tokens: "", first: "", last: "" }, sampleTarget));
function spanCost(span) {
  return spanBase + tokenQuarters(span.label) + String(span.tokens).length +
    String(span.first).length + String(span.last).length;
}

function appendView(row, view) {
  // Later links precede even already closed spans. Evict from the back:
  // once a closed span is excluded it can never fit again. A link that
  // itself overflows stops the inline directory before *any* spans.
  if (row.full) return;
  for (const link of view.links) {
    if (row.links.has(link)) continue;
    row.links.add(link);
    const cost = 1 + tokenQuarters(link);
    while (row.cost + cost > INLINE_LIMIT && row.closed.length) {
      row.cost -= row.closed.pop();
      row.clipped = true;
    }
    if (row.cost + cost > INLINE_LIMIT) {
      row.full = row.clipped = true;
      return;
    }
    row.cost += cost;
  }
  if (row.clipped) return;
  const costs = view.costs ??= lineCosts(view.message, true);
  const span = row.span;
  let start = 0;
  while ((start = extendSpan(span, view, start)) < costs.length - 1) {
    const cost = spanCost(span);
    if (row.cost + cost > INLINE_LIMIT) {
      row.clipped = true;
      return;
    }
    row.closed.push(cost);
    row.cost += cost;
    closeSpan(span);
  }
}

// Each row starts with line 1 at its own group boundary. A growing run
// resumes at row.end, with its last span still open for the next group.
export function checkpointMinima(messages, offsets, views = new Map(), rows = []) {
  const prepared = messages.map(message => messageView(message, views));
  for (let start = 0; start < offsets.length - 1; start++) {
    const row = rows[start] ??= {
      end: start, minima: [], links: new Set(), closed: [], cost: catalogCost,
      span: openSpan(), clipped: false, full: false,
    };
    while (row.end < offsets.length - 1) {
      const end = row.end + 1;
      for (let i = offsets[row.end]; i < offsets[end]; i++) appendView(row, prepared[i]);
      // The trailing span's token and line digits can change at the next end.
      const open = !row.clipped && row.span.tokens ? spanCost(row.span) : 0;
      const inline = row.cost + open <= INLINE_LIMIT ? row.cost + open : row.cost;
      row.minima[end] = Math.ceil((fixedCost + inline) / 4);
      row.end = end;
    }
  }
  return rows;
}

export function directory(messages, target, structured = true, searchable = false) {
  const lines = [];
  const search = searchable ? { lines: [], locations: [] } : undefined;
  const catalog = [...entries(messages, target, structured, undefined, { lines, search })];
  return {
    ...(search ? { search } : {}),
    transcript: lines.join("\n"),
    catalog: catalog.join("\n"),
    text: inlineDirectory(catalog, target),
  };
}
