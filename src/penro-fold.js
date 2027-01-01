// Derived from Penro Loop by Xiangjin Xie. Apache-2.0, see NOTICE and LICENSE-PENRO.
// Pi owns the log. Only return native drafts at a completed boundary.
import { randomUUID } from "node:crypto";
import { checkpoint, checkpointId, checkpointMinima, checkpointMinimum, directoryText } from "./penro-directory.js";
import { estimateTokens, IMAGE_TOKENS, isGenuineUserMessage, safeSliceStart, textOf, tokenQuarters } from "./plan.mjs";
import { deletionBoundaryError, fidelityContract, inventoryContext, MAX_ECON_FOLD_CHANGES, safeFoldGroups } from "./penro-policy.js";
import { RECALL_MAX_BYTES, rememberOriginal, sha256 } from "./shadow.mjs";

const calls = m => m?.role === "assistant" && Array.isArray(m.content)
  ? m.content.filter(b => b.type === "toolCall") : [];
const isDroppedAssistant = m =>
  m?.role === "assistant" && (m.stopReason === "aborted" || m.stopReason === "error");
const minimumSaving = tokens => Math.max(256, Math.ceil(tokens * 0.01));
function cue(text) {
  // Usually the first 128 characters already supply the entire title.
  const clean = value => value.replace(/[<>]/g, "").replace(/\s+/g, " ");
  const prefix = clean(text.slice(0, 128));
  return safeSliceStart(prefix.length > 64 || text.length <= 128 ? prefix : clean(text), 64);
}
export const groupFingerprint = group => sha256(JSON.stringify([group.ids, group.messages]));
const MAX_FOLD_CHANGES = 8;
export { MAX_ECON_FOLD_CHANGES };

function changeLimit(decision) {
  return decision.urgent || decision.cliffTriggered || decision.mode === "cliff" || decision.mode === "urgent"
    ? MAX_FOLD_CHANGES : MAX_ECON_FOLD_CHANGES;
}
const MAX_NOTICE_TOKENS = 800;

function profitable(range, urgent) {
  // A normal revision may keep or expand a summary. An emergency rewrite
  // must save at least one token after its directory, just like planFold.
  if (range.kind === "summary") return !urgent || range.tokens > range.minimum;
  return range.tokens - range.minimum >= minimumSaving(range.tokens);
}

const emptyWindow = { blocks: [], relief: 0, cost: 0 };
function joinWindows(a, b) {
  return { blocks: [...a.blocks, ...b.blocks], relief: a.relief + b.relief, cost: a.cost + b.cost };
}

// Charge each entry its following ", " in quarter tokens. The last separator
// is removed once per notice. Equal-cost states need only the greatest relief.
function retain(frontier, candidate) {
  const dominates = (a, b) => a.blocks.length <= b.blocks.length && a.cost <= b.cost && a.relief >= b.relief;
  if (frontier.some(p => dominates(p, candidate))) return;
  for (let i = frontier.length - 1; i >= 0; i--) {
    if (dominates(candidate, frontier[i])) frontier.splice(i, 1);
  }
  frontier.push(candidate);
}

const HEAVY_GROUP_BYTES = 64 * 1024;
const MAX_PARTITION_BOUNDARIES = 48;
const EXACT_SINGLE_EDGES = 96;
const SAMPLED_INTERIOR_EDGES = 12;

function lowerBound(values, target) {
  let lo = 0, hi = values.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (values[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Give each signal one new cut per round. Duplicates consume no quota.
function sample(cuts, limit, sources) {
  const queues = sources.map(source => source.values());
  while (cuts.size < limit) {
    const before = cuts.size;
    for (const queue of queues) {
      for (const cut of queue) {
        if (cuts.has(cut)) continue;
        cuts.add(cut);
        break;
      }
      if (cuts.size === limit) break;
    }
    if (cuts.size === before) break;
  }
  return [...cuts];
}

function boundarySignals(run, totals, entry, archiveEnd) {
  const n = run.length;
  const mass = [4, 2, 6, 1, 3, 5, 7].map(q => lowerBound(totals, totals[n] * q / 8));
  const high = [], heavy = [], cheaper = [];
  let previous = 0;
  for (let i = 0; i < n; i++) {
    if (run[i].group.tokens > totals[n] / n) high.push(i);
    if (archiveEnd && run[i].size >= HEAVY_GROUP_BYTES) heavy.push(i);
    const cost = tokenQuarters(entry(i, n));
    if (cost < previous) cheaper.push({ start: i, saving: previous - cost });
    previous = cost;
  }
  high.sort((a, b) => run[b].group.tokens - run[a].group.tokens);
  heavy.sort((a, b) => run[b].size - run[a].size);
  cheaper.sort((a, b) => b.saving - a.saving);
  return [
    mass,
    high.flatMap(i => [i, i + 1]),
    cheaper.flatMap(({ start }) => archiveEnd ? [start, archiveEnd(start)] : [start]),
    heavy.flatMap(i => [i, i + 1, archiveEnd(i), archiveEnd(i + 1)]),
  ];
}

function sampledSingleBoundaries(run, totals, entry) {
  const n = run.length;
  const signals = boundarySignals(run, totals, entry).map(source => source.filter(i => i > 0 && i < n));
  // Small edge groups can cost an extra directory span. Give both ends
  // a chance to trim them even when token mass favors the middle.
  const trims = [];
  for (let i = 2; i <= 12; i++) {
    if (run[i - 1].group.tokens < minimumSaving(totals[n])) trims.push(i);
    if (run[n - i].group.tokens < minimumSaving(totals[n])) trims.push(n - i);
  }
  const inner = sample(new Set([1, n - 1]), SAMPLED_INTERIOR_EDGES, [trims, ...signals]);
  const cuts = new Set(inner);
  for (let i = 1; i <= 12; i++) cuts.add(i).add(n - i);
  // The full run is priced separately and accounts for start zero.
  return { edges: sample(cuts, MAX_PARTITION_BOUNDARIES - 1, signals), inner };
}

// Prefix bytes exclude one array bracket per group. A range fits exactly
// when bytes[end] - bytes[start] + 1 <= RECALL_MAX_BYTES.
function partitionBoundaries(run, bytes, totals, entry) {
  const n = run.length;
  if (n <= MAX_PARTITION_BOUNDARIES) return Array.from({ length: n + 1 }, (_, i) => i);
  const archiveEnd = start => lowerBound(bytes, bytes[start] + RECALL_MAX_BYTES) - 1;
  const left = [0], right = [n];
  for (let i = 0; i < MAX_FOLD_CHANGES && left[i] < n; i++) {
    left.push(archiveEnd(left[i]));
    right.push(lowerBound(bytes, bytes[right[i]] - RECALL_MAX_BYTES + 1));
  }
  const cuts = new Set([...left, ...right]);

  // With k greedy archives, cut i can slide between the earliest start
  // of the last k-i archives and the latest end of the first i. Sample
  // token mass inside this slack even when every cue and byte size ties.
  const slack = [];
  const k = left.length - 1;
  for (let i = 1; i < k; i++) {
    const lo = right[k - i], hi = left[i];
    if (lo >= hi) continue;
    const a = totals[lo], b = totals[hi];
    const points = [2, 1, 3].map(q => lowerBound(totals, a + (b - a) * q / 4));
    for (const threshold of [400, 800]) {
      if (b - a < threshold) continue;
      // First prefix and last suffix with at least this much token mass.
      points.push(lowerBound(totals, a + threshold), lowerBound(totals, b - threshold + 1) - 1);
    }
    slack.push(points.filter(cut => lo < cut && cut < hi));
  }
  const [mass, ...sources] = boundarySignals(run, totals, entry, archiveEnd);
  for (const cut of mass) cuts.add(cut);
  return sample(cuts, MAX_PARTITION_BOUNDARIES, [...sources, ...slack]).sort((a, b) => a - b);
}

function splitRun(run, urgent, est, tailForWork, views = new Map(), cache) {
  const n = run.length, kind = run[0].group.kind;
  const totals = [0], bytes = [0];
  for (const { group, size } of run) {
    totals.push(totals.at(-1) + group.tokens);
    bytes.push(bytes.at(-1) + size);
  }

  if (kind === "work" && totals[n] <= minimumSaving(totals[n])) return [];

  // Flatten once per run. Tool groups may contain several messages.
  const groups = run.map(item => item.group);
  const messages = [], offsets = [0];
  for (const group of groups) {
    for (const message of group.messages) messages.push(message);
    offsets.push(messages.length);
  }

  const single = bytes[n] + 1 <= RECALL_MAX_BYTES;
  const exact = single && n <= EXACT_SINGLE_EDGES;
  const rows = exact ? checkpointMinima(messages, offsets, views, cache?.rows) : cache?.rows;

  function entry(start, end) {
    const first = run[start];
    return noticeEntry(first.group, run[end - 1].group, totals[end] - totals[start],
      first.title ??= groupTitle(first.group));
  }
  function price(start, end) {
    const tokens = totals[end] - totals[start];
    if (kind === "work" && tokens <= minimumSaving(tokens)) return;
    // A suffix can become an interior range on the next offer. Only the
    // checkpoint minimum is intrinsic to the slice, independent of joins.
    const row = rows && (rows[start] ??= { minima: [] }).minima;
    let minimum = row?.[end];
    if (minimum === undefined) {
      minimum = checkpointMinimum(messages.slice(offsets[start], offsets[end]), views);
      if (row) row[end] = minimum;
    }
    const range = { kind, tokens, minimum };
    if (!profitable(range, urgent)) return;
    range.groups = groups.slice(start, end);
    range.index = run[start].index;
    range.entry = entry(start, end);
    return { blocks: [range], relief: rangeRelief(range, est), cost: tokenQuarters(range.entry) + 2 };
  }

  // A partial cover cannot extend right. Include its final protected tail
  // exactly once when comparing alternatives that stop at different ends.
  const tails = [];
  const tailCost = end => kind === "work" && tailForWork
    ? tails[end] ??= tokenQuarters(tailForWork(run[end - 1].group) ?? "latest user request") : 0;

  if (single) {
    // Only compare candidates with the same possible joins. A suffix
    // cannot replace the full run when a left neighbor is needed, and
    // even equal entry costs can hide different directory span counts.
    const full = price(0, n);
    if (n === 1) return full ? [full] : [];
    const suffix = [], prefix = cache?.prefix ?? [], interior = cache?.interior ?? [];
    function consider(start, end) {
      const part = price(start, end);
      if (!part) return;
      if (end === n) return retain(suffix, part);
      part.cost += tailCost(end);
      retain(start === 0 ? prefix : interior, part);
    }
    if (exact) {
      // All 0 <= start < end < n, in end order. The active timeline is
      // fixed, so a stopped window keeps its tail price on later offers.
      // Reprice the old right edge as stopped, never reuse it as a suffix.
      for (let end = cache?.nextEnd ?? 1; end < n; end++) {
        for (let start = 0; start < end; start++) consider(start, end);
      }
      if (cache) Object.assign(cache, { nextEnd: n, prefix, interior });
      for (let start = 1; start < n; start++) consider(start, n);
    } else {
      const { edges, inner } = sampledSingleBoundaries(run, totals, entry);
      for (const cut of edges) {
        consider(cut, n);
        consider(0, cut);
      }
      for (const start of inner) for (const end of inner) {
        if (start < end) consider(start, end);
      }
    }
    return [...(full ? [full] : []), ...suffix, ...prefix, ...interior];
  }

  const cuts = partitionBoundaries(run, bytes, totals, entry);
  // All full covers at a given start share an endpoint, hence the same
  // protected tail and possible continuations. Keep the exact frontier over
  // chunk count, notice cost and relief, never just the highest relief.
  const suffixes = [];
  suffixes[cuts.length - 1] = [emptyWindow];
  const partials = [];
  const parts = [];
  for (let i = cuts.length - 2; i >= 0; i--) {
    const start = cuts[i];
    const full = suffixes[i] = [];
    const partial = partials[i] = [];
    for (let j = cuts.length - 1; j > i; j--) {
      const end = cuts[j];
      if (bytes[end] - bytes[start] + 1 > RECALL_MAX_BYTES) continue;
      const tokens = totals[end] - totals[start];
      if (kind === "work" && tokens <= minimumSaving(tokens)) break;
      const head = price(start, end);
      if (!head) continue;
      for (const tail of suffixes[j]) {
        if (tail.blocks.length < MAX_FOLD_CHANGES) retain(full, joinWindows(head, tail));
      }
      // A window may also stop at an archive boundary, e.g. when the
      // remaining work is unprofitable or the full cover exceeds eight.
      if (end < n) {
        retain(partial, { ...head, cost: head.cost + tailCost(end) });
        for (const tail of partials[j]) {
          if (tail.blocks.length < MAX_FOLD_CHANGES) retain(partial, joinWindows(head, tail));
        }
      }
    }
    parts.push(...full, ...partial);
  }
  return parts;
}

const archiveBytes = messages => Buffer.byteLength(JSON.stringify(messages));

function isAnchor({ message }) {
  return message.role === "user" && !isGenuineUserMessage(message);
}

// Retain status sources for prefix validation and source collision checks.
// They consume context but are never offered, archived or edited.
function anchorGroup({ sourceId, message }) {
  return { id: "r" + sourceId, kind: "anchor", ids: [sourceId], messages: [message],
    complete: false, tokens: estimateTokens(textOf(message.content)), maintenance: false };
}

export function foldMessageTokens({ content }) {
  if (typeof content === "string") return estimateTokens(content);
  let images = 0;
  const parts = [];
  for (const b of content ?? []) {
    if (b?.type === "image") images++;
    else parts.push(b?.type === "text" ? b.text : JSON.stringify(b));
  }
  return images * IMAGE_TOKENS + estimateTokens(parts.join("\n"));
}

export function groupsOf(items, log) {
  const groups = [];
  for (let i = 0; i < items.length; i++) {
    const { message, sourceId } = items[i];
    if (isAnchor(items[i])) {
      groups.push(anchorGroup(items[i]));
      continue;
    }
    const anchors = [];
    const ids = [sourceId];
    const messages = [message];
    const dropped = isDroppedAssistant(message);
    const tools = dropped ? [] : calls(message);
    const maintenance = tools.length > 0 && tools.every(c => c.name === "live_compact_context");
    const pending = new Map(tools.map(c => [c.id, c.name]));
    let complete = message.role === "assistant" && Array.isArray(message.content)
      && pending.size === tools.length && !dropped && message.stopReason !== "length";
    if (message.role === "assistant" && !dropped) {
      while (items[i + 1]) {
        if (pending.size && isAnchor(items[i + 1])) {
          anchors.push(anchorGroup(items[++i]));
          continue;
        }
        if (items[i + 1].message.role !== "toolResult") break;
        const result = items[++i];
        const { toolCallId, toolName } = result.message;
        if (!toolCallId || pending.get(toolCallId) !== toolName || !pending.delete(toolCallId)) complete = false;
        ids.push(result.sourceId);
        messages.push(result.message);
      }
    }
    complete &&= pending.size === 0 && ids.every(Boolean) &&
      messages.every(m => Array.isArray(m.content) && !m.content.some(b => b.type === "image"));
    const kind = message.role === "user" ? "user" : checkpointId(message) ? "summary" : "work";
    const tokens = messages.reduce((sum, m) => sum + foldMessageTokens(m), 0);
    const group = { id: (kind === "summary" ? "x" : "r") + sourceId, kind, ids, messages, complete, tokens, maintenance };
    // Completion controls pairing and search. Only archivable groups can
    // supply relief, but the entire projection still contributes pressure.
    if (complete && !maintenance) {
      group.archiveBytes = archiveBytes(messages);
      group.archivable = group.archiveBytes <= RECALL_MAX_BYTES;
      if (!group.archivable) log?.({ event: "fold_excluded", reason: "archive_limit",
        id: group.id, bytes: group.archiveBytes, limit: RECALL_MAX_BYTES });
    }
    groups.push(group, ...anchors);
  }
  return groups;
}

export const activeUser = groups => groups.findLast(g => g.kind === "user")?.id;

// A system/custom entry can interrupt an otherwise paired historical
// exchange. It stays ineligible, but only genuinely outstanding calls
// should block a new solitary maintenance call.
function hasUnpairedCalls(groups) {
  const pending = new Map();
  for (const group of groups) {
    if (group.complete && !pending.size) continue;
    for (const message of group.messages) {
      if (message.role === "toolResult") {
        if (!pending.size) continue;
        const { toolCallId, toolName } = message;
        if (!toolCallId || pending.get(toolCallId) !== toolName || !pending.delete(toolCallId)) return true;
      } else if (message.role === "assistant") {
        if (pending.size) return true;
        if (isDroppedAssistant(message)) continue;
        for (const { id, name } of calls(message)) {
          if (!id || !name || pending.has(id)) return true;
          pending.set(id, name);
        }
      } else if (pending.size && group.kind !== "anchor" &&
          !["system", "custom", "customMessage", "custom_message"].includes(message.role)) return true;
    }
  }
  return pending.size > 0;
}

export function soloCall(groups, callId, completed = false) {
  const group = groups.at(-1);
  const head = group?.messages[0];
  const outer = isDroppedAssistant(head) ? [] : calls(head);
  if (!callId || outer.length !== 1 || outer[0].id !== callId || outer[0].name !== "live_compact_context" ||
      group.messages.length !== (completed ? 2 : 1) ||
      (completed && (!group.complete || group.messages[1].isError)) ||
      hasUnpairedCalls(groups.slice(0, -1))) {
    throw Error("Fold must be called alone");
  }
  return group;
}

function rangeRelief({ kind, tokens, minimum }, est) {
  const expected = kind === "summary" ? est?.expectedFoldOut(tokens) : est?.expectedSummaryOut(tokens);
  return Math.max(0, tokens - Math.max(minimum, expected ?? 0));
}

// Join only at the exact next position of this kind. A trimmed suffix can
// start a window, but cannot skip a group to extend an earlier run. Once a
// window is built, only its endpoint affects the tail and future extensions.
function contiguousWindows(runs, order) {
  const positions = new Map(order.map((id, i) => [id, i]));
  const ending = new Map();
  for (const parts of runs) {
    // Only earlier runs may extend into this one. In particular, never
    // use a partial cover as a bridge to another part of the same run.
    const current = new Map();
    for (const part of parts) {
      const start = positions.get(part.blocks[0].groups[0].id);
      const end = positions.get(part.blocks.at(-1).groups.at(-1).id);
      if (!current.has(end)) current.set(end, []);
      const choices = current.get(end);
      for (const before of ending.get(start - 1) ?? []) {
        if (before.blocks.length + part.blocks.length <= MAX_FOLD_CHANGES) retain(choices, joinWindows(before, part));
      }
      retain(choices, part);
    }
    for (const [end, choices] of current) ending.set(end, choices);
  }
  return [emptyWindow, ...[...ending.values()].flat()]
    .sort((a, b) => b.relief - a.relief || a.blocks.length - b.blocks.length);
}

function bestNotice(parts, order, decision, tier, tailForWork) {
  const maxChanges = decision.maxChanges ?? changeLimit(decision);
  const work = contiguousWindows(parts.work, order.work);
  const summaries = contiguousWindows(parts.summary, order.summary);
  // Omit the tail ID for a lower bound. The final render is authoritative.
  const mixedFloor = tokenQuarters(renderNotice("", { work: true, summaries: true, tail: "" }, decision, tier)) - 2;
  let best;
  for (const w of work) {
    const tail = tailForWork ? tailForWork(w.blocks.at(-1)?.groups.at(-1)) : decision.protectedTailStartId;
    for (const s of summaries) {
      const relief = w.relief + s.relief;
      const count = w.blocks.length + s.blocks.length;
      // For fixed work, later summary windows cannot improve this score.
      if (best && (relief < best.relief || (relief === best.relief && count >= best.shown.length))) break;
      if (!count || count > maxChanges) continue;
      if (w.blocks.length && s.blocks.length && mixedFloor + w.cost + s.cost > MAX_NOTICE_TOKENS * 4) continue;
      const shown = [...w.blocks, ...s.blocks].sort((a, b) => a.index - b.index);
      const entries = shown.map(r => r.entry).join(", ");
      const notice = renderNotice(entries, { work: w.blocks.length, summaries: s.blocks.length, tail }, decision, tier);
      if (estimateTokens(notice) <= MAX_NOTICE_TOKENS) best = { shown, notice, relief };
    }
  }
  return best ?? { shown: [], relief: 0 };
}

function selectRanges(groups, eligible, est, decision, tier, { prior, log, tailForWork, memo } = {}) {
  const { revisionOnly, urgent } = decision;
  const runs = [];
  const order = { work: [], summary: [] };
  // A shared source is unsafe regardless of which occurrences the offer
  // includes. Check uniqueness once, then intersect with each live pool.
  const safe = memo ? memo.safe ??= safeFoldGroups(groups, () => true) : safeFoldGroups(groups, eligible);
  let run;
  for (const [index, g] of groups.entries()) {
    if (g.kind === "anchor") continue;
    // An excluded or stale group can separate independently usable blocks.
    // Keep its position for boundary validation without granting its ID.
    if (g.kind !== "user" && g.complete && !g.maintenance) order[g.kind].push(g.id);
    const allowed = safe.has(g) && eligible(g);
    const bytes = g.archiveBytes ?? (allowed ? archiveBytes(g.messages) : 0);
    if (bytes > RECALL_MAX_BYTES && eligible(g)) {
      log?.({ event: "fold_excluded", reason: "archive_limit", id: g.id, bytes, limit: RECALL_MAX_BYTES });
    }
    if (!allowed || bytes > RECALL_MAX_BYTES || (prior && prior.spans.get(g.id) !== groupFingerprint(g))) {
      run = undefined;
      continue;
    }
    // No partition can join neighbors that exceed the archive cap by
    // themselves. Price both runs independently before choosing a window.
    if (!run || run.at(-1).size + bytes > RECALL_MAX_BYTES ||
        run[0].group.kind !== g.kind || (g.kind === "summary" && revisionOnly) ||
        prior?.blocks?.get(run[0].group.id) !== prior?.blocks?.get(g.id)) {
      run = [];
      runs.push(run);
    }
    run.push({ group: g, size: bytes - 1, index });
  }
  const parts = { work: [], summary: [] };
  for (const run of runs) {
    // Within one decision a run is a gapless slice of a fixed
    // projection. Positions identify occurrences even with duplicate IDs.
    const start = run[0].index, end = run.at(-1).index;
    let cached = memo?.runs.get(start);
    if (cached?.end !== end) {
      // Resume only a rightward expansion. On a shorter offer even a
      // previously stopped window could now include protected groups.
      const previous = cached && cached.end < end ? cached.pricing : undefined;
      const pricing = memo && run.length <= EXACT_SINGLE_EDGES ? previous ?? { rows: [] } : undefined;
      const windows = splitRun(run, urgent, est, tailForWork, memo?.views, pricing);
      cached = { end, windows, pricing };
      memo?.runs.set(start, cached);
    }
    parts[run[0].group.kind].push(cached.windows);
  }
  return { ...bestNotice(parts, order, decision, tier, tailForWork), order };
}

function activeTail(groups) {
  const active = groups.slice(groups.findLastIndex(g => g.kind === "user") + 1);
  const timeline = active.filter(g => g.kind === "work" && g.complete && !g.maintenance);
  const next = new Map(timeline.map((g, i) => [g, i + 1]));
  const maintenance = active.find(g => g.maintenance)?.id;
  return last => timeline[next.get(last) ?? 0]?.id ?? maintenance;
}

// A change covers a whole contiguous range. Use the same archive, ordering,
// notice-size and change limits as makeGrant, not a slice of the raw groups.
export function economicRelief(groups, work, summaries, est, tier, memo) {
  const candidates = new Set([...work, ...summaries]);
  const protectedTailStartId = activeTail(groups)(work.at(-1));
  return selectRanges(groups, g => candidates.has(g), est, { protectedTailStartId }, tier, { memo }).relief;
}

// Price urgent alternatives before one can preempt another. Use group identity
// so a repeated source ID cannot pull in an occurrence from the active tail.
export function planUrgentWork(groups, work, est, summaries = [], tier = {}, memo) {
  const candidates = new Set([...work, ...summaries]);
  const tailForWork = memo ? memo.tailForWork ??= activeTail(groups) : activeTail(groups);
  const { shown, relief } = selectRanges(groups, g => candidates.has(g), est, { urgent: true }, tier, { tailForWork, memo });
  return {
    work: shown.filter(r => r.kind === "work").flatMap(r => r.groups),
    summaries: shown.filter(r => r.kind === "summary").flatMap(r => r.groups),
    relief,
  };
}

function authorizedGroup(groups, decision) {
  const allowed = new Set(decision.authorizedIds);
  const { protectedCount, protectedTailStartId } = decision;
  if (!protectedCount && !protectedTailStartId) return g => allowed.has(g.id);
  // The ID is a consistency check, never a locator. If the projection no
  // longer agrees with the count, keep the entire active turn protected.
  const { activeWorkNodes } = inventoryContext(groups);
  const first = activeWorkNodes[activeWorkNodes.length - (protectedCount ?? 0)];
  const boundary = first && (!protectedTailStartId || first.id === protectedTailStartId)
    ? first : activeWorkNodes[0];
  const tail = new Set(boundary ? groups.slice(groups.indexOf(boundary)).filter(g => g.kind === "work") : []);
  return g => allowed.has(g.id) && !tail.has(g);
}

function groupTitle(group) {
  return cue(calls(group.messages[0])[0]?.name ?? textOf(group.messages[0].content));
}

const rangeLabel = (start, end) => start === end ? start : start + ".." + end;

function noticeEntry(first, last, tokens, title) {
  const ids = rangeLabel(first.id, last.id);
  return `${ids} (${tokens} tokens, ${first.kind}${title ? ": " + title : ""})`;
}

function renderNotice(entries, { work, summaries, tail }, decision, tier) {
  const maxChanges = decision.maxChanges ?? changeLimit(decision);
  return [
    "<live_compact_notice>",
    "Completed ranges: " + entries + ".",
    "Protected tail: " + (tail ?? "latest user request") + ".",
    "Each listed entry is a separate block. Never span across listed entries or user/protected turns.",
    `Submit 1–${maxChanges} changes in one call.`,
    ...(decision.urgent ? ["Low headroom. Fold now."] : []),
    ...(work ? ["Prefer one summary per completed block, using its full range. Use text:null to delete obsolete work."] : []),
    ...(summaries && !decision.revisionOnly ? [
      "Merge adjacent summaries in each xA..xB block into one current-state summary. Condense singletons individually.",
      "To merge disjoint summaries, use text:null on earlier ones and write merged state on the last.",
    ] : []),
    ...(summaries && decision.revisionOnly ? ["Only revise a single summary for a factual correction. No summary merges or deletions."] : []),
    "Call live_compact_context alone: action=fold, changes=[{start_id,end_id?,text}] in order. For A..B: start_id=A,end_id=B.",
    ...(summaries && tier.preset === "experimental" ? ["For one summary use correction:true to append a fact, or override:true to rewrite without shrinking."] : []),
    tier.fidelityContract ? fidelityContract : "Keep constraints, decisions, evidence, failures and next actions.",
    "</live_compact_notice>",
  ].join("\n");
}

export function makeGrant(groups, decision, tier, prior, log, est, memo) {
  const user = activeUser(groups);
  if (!user || (prior && prior.user !== user)) return;
  const maxChanges = prior?.maxChanges ?? changeLimit(decision);
  const { shown, order, notice, relief } = selectRanges(groups, authorizedGroup(groups, decision), est,
    { ...decision, maxChanges }, tier, { prior, log, memo });
  // Backoff and follow-up scopes can reduce the visible grant further.
  const minimumSaving = prior?.minimumSaving ?? decision.minimumSaving ?? 0;
  if (!notice || relief < minimumSaving) return;
  const spans = new Map(), blocks = new Map();
  for (const [i, range] of shown.entries()) for (const g of range.groups) {
    spans.set(g.id, groupFingerprint(g));
    blocks.set(g.id, i);
  }
  const visible = id => spans.has(id);
  return {
    relief, maxChanges, minimumSaving,
    ranges: shown.map(({ kind, tokens, minimum, groups }) => ({
      kind, tokens, minimum, startId: groups[0].id, endId: groups.at(-1).id,
    })),
    user, spans, blocks, revisionOnly: decision.revisionOnly, preset: tier.preset, notice,
    decision: {
      mode: decision.mode, foldOnlyAuthorized: decision.foldOnlyAuthorized,
      order,
      protectedCount: decision.protectedCount,
      protectedTailStartId: decision.protectedTailStartId,
      authorizedIds: decision.authorizedIds.filter(visible),
      authorizedWorkIds: decision.authorizedWorkIds.filter(visible),
      authorizedSummaryIds: decision.authorizedSummaryIds.filter(visible),
    },
  };
}

// groupsOf prefixes Pi entry IDs (eight hex digits or a UUID) with r or x.
// Also accept the six-digit notice form used by DSH.
const rangeEndpoint = /^[rx](?:\d{6}|[a-f0-9]{8}(?:(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})?)$/;

function normalizeRange(change) {
  if (typeof change?.start_id !== "string" || !change.start_id.includes("..")) return change;
  if (Object.hasOwn(change, "end_id")) {
    throw Error('Use a single start_id when end_id is provided. For A..B use {start_id: "A", end_id: "B"}.');
  }
  const ids = change.start_id.split("..");
  if (ids.length !== 2 || !ids.every(id => rangeEndpoint.test(id))) {
    throw Error("Invalid start_id range. Use two listed IDs as start_id and end_id, or omit end_id for one group.");
  }
  return { ...change, start_id: ids[0], end_id: ids[1] };
}

function blockingReason(group, kind, spans) {
  if (group.kind === "user") return "user turn";
  if (!group.complete) return "incomplete group";
  if (group.kind !== kind) return "different kind: " + group.kind;
  if (!spans.has(group.id)) return "unauthorized group";
  if (spans.get(group.id) !== groupFingerprint(group)) return "stale group";
}

function matchingListedEntries(groups, start, end, grant, used) {
  const ids = new Set(groups.slice(start, end + 1).map(g => g.id));
  for (const pool of used.values()) for (const id of pool) ids.delete(id);
  return (grant.ranges ?? [])
    .filter(({ startId, endId }) => ids.has(startId) && ids.has(endId))
    .map(({ startId, endId }) => rangeLabel(startId, endId)).join(", ");
}

function listedBlockHints(groups, grant, safe, start, end, used) {
  // Recheck whole listed blocks in their original order, including interior
  // groups that may have disappeared or changed since the invitation.
  if (!grant.ranges?.length || !grant.blocks) return "";
  const visible = groups.filter(g => g.kind !== "anchor");
  const members = grant.ranges.map(() => []);
  for (const [id, index] of grant.blocks) members[index]?.push(id);
  const ranges = grant.ranges.filter(({ startId, endId, kind }) => {
    const ids = members[grant.blocks.get(startId)];
    if (ids?.[0] !== startId || ids.at(-1) !== endId) return false;
    const first = visible.findIndex(g => g.id === startId);
    if (first < 0 || first + ids.length >= visible.length || deletionBoundaryError(grant.decision, ids)) return false;
    return ids.every((id, i) => {
      const g = visible[first + i];
      return g.id === id && safe.has(g) && !blockingReason(g, kind, grant.spans);
    });
  });
  if (!ranges.length) return "";
  const splits = matchingListedEntries(groups, start, end, { ranges }, used);
  const { startId, endId, tokens } = ranges.toSorted((a, b) => b.tokens - a.tokens)[0];
  return (splits ? ` Use separate changes: ${splits}.` : "") +
    ` Largest legal block: ${rangeLabel(startId, endId)} (~${tokens} tokens).`;
}

export function planFold(groups, grant, changes) {
  const limit = grant?.maxChanges ?? changeLimit(grant?.decision ?? {});
  if (Array.isArray(changes) && changes.length > limit) {
    throw Error(`Expected 1–${limit} changes (got ${changes.length}; submit at most ${limit} listed entries in this call and leave remaining entries for a later notice).`);
  }
  if (!Array.isArray(changes) || !changes.length) {
    throw Error(`Expected 1–${limit} changes (got 0; pass 1–${limit} non-overlapping listed entries).`);
  }
  changes = changes.map(normalizeRange);
  if (!grant || grant.user !== activeUser(groups)) throw Error("No current fold notice");
  const safe = safeFoldGroups(groups, authorizedGroup(groups, grant.decision));
  const poolIds = new Map();
  let previous = -1;
  const plans = changes.map(change => {
    if (!change || Object.keys(change).some(k => !["start_id", "end_id", "text", "correction", "override"].includes(k))) {
      throw Error("Invalid change");
    }
    for (const flag of ["correction", "override"]) {
      if (Object.hasOwn(change, flag) && (grant.preset !== "experimental" || typeof change[flag] !== "boolean")) {
        throw Error("Expected boolean correction or override in experimental only");
      }
    }
    const { start_id, end_id = start_id, text, correction, override } = change;
    const start = groups.findIndex(g => g.id === start_id);
    const end = groups.findIndex(g => g.id === end_id);
    if (start < 0) throw Error("Unknown start_id. Copy the first ID of your range from the current notice.");
    if (end < 0) throw Error("Unknown end_id. Copy the last ID of your range from the current notice or omit it for one group.");
    if (start <= previous) throw Error("Fold ranges must be in notice order and cannot overlap.");
    if (end < start) throw Error("Reversed fold range. end_id must follow start_id in notice order.");
    if (end >= groups.length - 1) throw Error(`Protected fold range. Exclude the current tool call ${end_id} and use a listed block.`);
    if (text !== null && (typeof text !== "string" || !text.trim() || text.length > 32000 ||
        /<\/?penro_directory\b|\[shadow:fold:/i.test(text))) {
      throw Error("Invalid fold summary. Use nonempty text up to 32000 characters without archive markers, or null to delete.");
    }
    previous = end;
    if (groups[start].kind === "anchor" || groups[end].kind === "anchor") throw Error("Protected status source");
    const span = groups.slice(start, end + 1).filter(g => g.kind !== "anchor");
    for (const g of span) {
      const reason = blockingReason(g, span[0].kind, grant.spans) || (!safe.has(g) && "protected source");
      if (reason) {
        throw Error(`Protected range ${start_id}..${end_id} blocked by ${g.id} (${reason}). Split around it and submit separate changes for separate listed entries.` +
          listedBlockHints(groups, grant, safe, start, end, poolIds));
      }
    }
    if (grant.blocks?.get(start_id) !== grant.blocks?.get(end_id)) {
      throw Error(`Range ${start_id}..${end_id} crosses listed blocks. Split at the archive or revision boundary.` +
        listedBlockHints(groups, grant, safe, start, end, poolIds));
    }
    // An intervening unselected summary is not part of either deletion boundary.
    const error = deletionBoundaryError(grant.decision, span.map(g => g.id));
    if (error) throw Error(error);
    const fold = span[0].kind === "summary";
    const pool = fold ? "fold" : start > groups.findLastIndex(g => g.kind === "user") ? "active" : "done";
    if (!poolIds.has(pool)) poolIds.set(pool, []);
    poolIds.get(pool).push(...span.map(g => g.id));
    if (grant.revisionOnly && fold && (!correction && !override || changes.length !== 1)) {
      throw Error("Revision only: revise a single summary");
    }
    if ((correction || override) && (!fold || span.length !== 1 || text === null || (correction && override))) {
      throw Error("Choose one correction mode for one summary");
    }
    if (correction && changes.length !== 1) throw Error("Append one correction at a time");
    const removedTokens = span.reduce((n, g) => n + g.tokens, 0);
    return {
      target: "fold:" + randomUUID(), messages: span.flatMap(g => g.messages), ids: span.flatMap(g => g.ids),
      groupIds: span.map(g => g.id),
      summary: text, correction, override,
      observation: {
        kind: text === null ? "delete" : fold ? "fold" : "append",
        removedTokens, summaryTokens: 0,
        removedSummaryCount: fold ? span.length : 0, removedSummaryTokens: fold ? removedTokens : 0,
        pool,
      },
    };
  });
  // Deletions can fund one retained checkpoint in their own pool only.
  // Explicit merges may bridge intact authorized groups. All ordinary rewrites still
  // have to be consecutive in the authorized work / summary sequences.
  const merges = new Map(), ordered = [];
  for (const [pool, ids] of poolIds) {
    const members = plans.filter(p => p.observation.pool === pool);
    const deleted = members.filter(p => p.summary === null);
    const retained = members.filter(p => p.summary !== null);
    if (deleted.length && retained.length) {
      if (retained.length !== 1) throw Error("Ambiguous merge: keep one checkpoint per pool with deletions");
      merges.set(retained[0], deleted);
      const allowed = pool === "fold" ? grant.decision.authorizedSummaryIds : grant.decision.authorizedWorkIds;
      ordered.push(...allowed.slice(allowed.indexOf(ids[0]), allowed.indexOf(ids.at(-1)) + 1));
    } else ordered.push(...ids);
  }
  const error = ordered.length && deletionBoundaryError(grant.decision, ordered);
  if (error) throw Error(error);
  for (const plan of plans) {
    if (plan.summary === null) continue;
    const { target, messages, observation: obs } = plan;
    const deleted = merges.get(plan) ?? [];
    const links = deleted.map(p => "- Merged stage → " + p.target + ":catalog");
    const prefix = plan.correction ? "Factual correction to " + changes[0].start_id + ": " : "";
    const index = directoryText(messages, target).replace("</penro_directory>", [...links, "</penro_directory>"].join("\n"));
    plan.summary = checkpoint(prefix + plan.summary.trim(), target, index);
    obs.summaryTokens = estimateTokens(plan.summary);
    const transferred = deleted.reduce((sum, p) => sum + p.observation.removedTokens, 0);
    const minimum = obs.kind === "fold" ? 1 : minimumSaving(obs.removedTokens);
    const removed = obs.removedTokens + transferred;
    const net = removed - obs.summaryTokens;
    if (!plan.override && !plan.correction && net < minimum) {
      const overheadTokens = estimateTokens(checkpoint(prefix, target, index));
      const maxTextTokens = Math.max(0, removed - minimum - overheadTokens);
      const range = rangeLabel(plan.groupIds[0], plan.groupIds.at(-1));
      throw Object.assign(Error(`Insufficient net saving for ${range}: removed ${removed} tok - summary ${obs.summaryTokens} tok ` +
        `(overhead ${overheadTokens} tok) = ${net} tok < required ${minimum} tok; keep summary text <= ${maxTextTokens} tok or pass text:null to delete.`),
        { unprofitable: plan.groupIds });
    }
  }
  return plans;
}

export function archivePlans(plans, state) {
  if (!state.releaseShadow) throw Error("Unavailable session archive");
  for (const plan of plans) {
    const { target, messages } = plan;
    const text = JSON.stringify(messages);
    const result = rememberOriginal({
      targetId: target, toolCallId: target, toolName: "live_compact_context",
      archiveKind: "fold", text,
    }, state.sessionId, state.shadowPath);
    if (result.status !== "stored") throw Error("Shadow backup is full or unavailable");
    plan.checksum = sha256(text);
    delete plan.messages;
  }
}

// Compare the complete visible prefix, including intervening users, before commit.
export const prefixKey = groups => sha256(JSON.stringify(groups.map(g => [g.ids, g.messages])));

export function foldDrafts(plans, groups) {
  // Recheck the final projection, including the newly completed tool result.
  // Each source must belong exclusively to the groups validated at queue time.
  const planned = new Set(plans.flatMap(plan => plan.groupIds));
  const targets = new Set(plans.flatMap(plan => plan.ids));
  for (const group of groups) {
    if (group.ids.some(id => targets.has(id)) && !planned.delete(group.id)) throw Error("Protected fold source");
  }
  if (planned.size) throw Error("Stale fold source");
  return plans.flatMap(plan => plan.ids.map((targetId, index) => ({
    type: "context_edit", targetId,
    replacement: index === 0 && plan.summary !== null ? { content: [{ type: "text", text: plan.summary }] } : null,
  })));
}
