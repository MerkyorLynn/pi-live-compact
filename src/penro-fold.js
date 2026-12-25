// Derived from Penro Loop by Xiangjin Xie. Apache-2.0, see NOTICE and LICENSE-PENRO.
// Pi owns the log. Only return native drafts at a completed boundary.
import { randomUUID } from "node:crypto";
import { checkpointId, directory } from "./penro-directory.js";
import { estimateTokens, safeSliceStart, textOf } from "./plan.mjs";
import { deletionBoundaryError, fidelityContract } from "./penro-policy.js";
import { rememberOriginal, sha256 } from "./shadow.mjs";

const calls = m => m?.role === "assistant" && Array.isArray(m.content)
  ? m.content.filter(b => b.type === "toolCall") : [];
const minimumSaving = tokens => Math.max(256, Math.ceil(tokens * 0.01));
const cue = text => safeSliceStart(text.replace(/[<>]/g, "").replace(/\s+/g, " "), 64);
const fingerprint = group => sha256(JSON.stringify([group.ids, group.messages]));

export function groupsOf(items) {
  const groups = [];
  for (let i = 0; i < items.length; i++) {
    const { message, sourceId } = items[i];
    const ids = [sourceId];
    const messages = [message];
    const pending = new Map(calls(message).map(c => [c.id, c.name]));
    let complete = message.role === "assistant" && Array.isArray(message.content)
      && pending.size === calls(message).length && !["aborted", "error", "length"].includes(message.stopReason);
    if (message.role === "assistant") {
      while (items[i + 1]?.message.role === "toolResult") {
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
    const tokens = messages.reduce((sum, m) => sum + estimateTokens(typeof m.content === "string"
      ? m.content : (m.content ?? []).map(b => b.type === "text" ? b.text : JSON.stringify(b)).join("\n")), 0);
    groups.push({ id: (kind === "summary" ? "x" : "r") + sourceId, kind, ids, messages, complete, tokens });
  }
  return groups;
}

export const activeUser = groups => groups.findLast(g => g.kind === "user")?.id;

export function soloCall(groups, callId, completed = false) {
  const group = groups.at(-1);
  const outer = calls(group?.messages[0]);
  if (!callId || outer.length !== 1 || outer[0].id !== callId || outer[0].name !== "live_compact_context" ||
      group.messages.length !== (completed ? 2 : 1) ||
      (completed && (!group.complete || group.messages[1].isError)) ||
      groups.slice(0, -1).some(g => !g.complete && calls(g.messages[0]).length && g.messages.length <= calls(g.messages[0]).length)) {
    throw Error("Fold must be called alone");
  }
  return group;
}

export function makeGrant(groups, decision, tier, prior) {
  const allowed = new Set(decision.authorizedIds);
  const user = activeUser(groups);
  if (!user) return;
  // Small adjacent groups may pay for one checkpoint together. Keep every
  // individual ID visible, and do not bridge protected or unlisted entries.
  const shown = [];
  let run = [];
  let tokens = 0;
  for (const g of groups) {
    if (shown.length === 8) break;
    if (!g.complete || !allowed.has(g.id) || (prior && prior.spans.get(g.id) !== fingerprint(g))) {
      run = [];
      tokens = 0;
      continue;
    }
    if (run.length && g.kind !== run[0].kind) {
      run = [];
      tokens = 0;
    }
    run.push(g);
    tokens += g.tokens;
    if (run.length + shown.length > 8) tokens -= run.shift().tokens;
    if (g.kind === "summary" || tokens >= minimumSaving(tokens) + 90) {
      shown.push(...run);
      run = [];
      tokens = 0;
    }
  }
  const render = () => [
    "<live_compact_notice>",
    decision.revisionOnly && decision.authorizedIds.length === decision.authorizedSummaryIds.length ? "Only revise a summary if a factual correction is needed." :
      decision.urgent ? "Low headroom. Fold completed work now." : "Fold obsolete work if useful. Skip if finishing soon.",
    "Call live_compact_context alone with action=fold, changes=[{start_id,end_id?,text}].",
    "Use listed IDs in order. Each range must be adjacent, of one type and within one user turn.",
    "Use text:null to delete. To merge disjoint summaries, delete earlier ones and write merged state on the last.",
    ...(tier.preset === "experimental" ? ["For one summary use correction:true to append a fact, or override:true to rewrite without shrinking."] : []),
    tier.fidelityContract ? fidelityContract : "Keep constraints, decisions, evidence, failures and next actions.",
    ...(decision.revisionOnly ? ["Listed summaries allow only correction or override."] : []),
    ...shown.map(g => `${g.id} (${g.tokens} tokens, ${g.kind}) ${cue(calls(g.messages[0])[0]?.name ?? textOf(g.messages[0].content))}`),
    "</live_compact_notice>",
  ].join("\n");
  while (shown.length && estimateTokens(render()) > 800) shown.pop();
  if (!shown.length) return;
  const spans = new Map(shown.map(g => [g.id, fingerprint(g)]));
  const visible = id => spans.has(id);
  return {
    user, spans, revisionOnly: decision.revisionOnly, preset: tier.preset, notice: render(), retry: Boolean(prior),
    decision: {
      mode: decision.mode, foldOnlyAuthorized: decision.foldOnlyAuthorized,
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

export function planFold(groups, grant, changes) {
  if (!Array.isArray(changes) || !changes.length || changes.length > 8) throw Error("Expected 1–8 changes");
  changes = changes.map(normalizeRange);
  if (!grant || grant.user !== activeUser(groups)) throw Error("No current fold notice");
  const work = [], summaries = [];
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
    if (end >= groups.length - 1) throw Error("Protected fold range. The current tool call cannot be folded.");
    if (text !== null && (typeof text !== "string" || !text.trim() || text.length > 32000 ||
        /<\/?penro_directory\b|\[shadow:fold:/i.test(text))) {
      throw Error("Invalid fold summary. Use nonempty text up to 32000 characters without archive markers, or null to delete.");
    }
    previous = end;
    const span = groups.slice(start, end + 1);
    for (const g of span) {
      if (!g.complete || g.kind !== span[0].kind || grant.spans.get(g.id) !== fingerprint(g)) {
        throw Error("Protected or stale range");
      }
    }
    // An intervening unselected summary is not part of either deletion boundary.
    const error = deletionBoundaryError(grant.decision, span.map(g => g.id));
    if (error) throw Error(error);
    const fold = span[0].kind === "summary";
    (fold ? summaries : work).push(...span.map(g => g.id));
    if (grant.revisionOnly && fold && !correction && !override) throw Error("Revision only");
    if ((correction || override) && (!fold || span.length !== 1 || text === null || (correction && override))) {
      throw Error("Choose one correction mode for one summary");
    }
    if (correction && changes.length !== 1) throw Error("Append one correction at a time");
    const removedTokens = span.reduce((n, g) => n + g.tokens, 0);
    return {
      target: "fold:" + randomUUID(), messages: span.flatMap(g => g.messages), ids: span.flatMap(g => g.ids),
      summary: text, correction, override,
      observation: {
        kind: text === null ? "delete" : fold ? "fold" : "append",
        removedTokens, summaryTokens: 0,
        removedSummaryCount: fold ? span.length : 0, removedSummaryTokens: fold ? removedTokens : 0,
        pool: fold ? "fold" : start > groups.findLastIndex(g => g.kind === "user") ? "active" : "done",
      },
    };
  });
  const deleted = plans.filter(p => p.summary === null);
  const primary = plans.find(p => p.summary !== null);
  // An explicit null + retained state may bridge unselected, intact groups
  // of the same kind. Ordinary rewrites still obey the full sequence check.
  const merge = deleted.some(p => p.observation.pool === primary?.observation.pool);
  const ordered = !merge ? [...work, ...summaries] : primary.observation.pool === "fold" ? work : summaries;
  const error = ordered.length && deletionBoundaryError(grant.decision, ordered);
  if (error) throw Error(error);
  for (const plan of plans) {
    if (plan.summary === null) continue;
    const { target, messages, observation: obs } = plan;
    const links = plan === primary ? deleted.map(p => "- Merged stage → " + p.target + ":catalog") : [];
    const prefix = plan.correction ? "Factual correction to " + changes[0].start_id + ": " : "";
    const index = directory(messages, target).text.replace("</penro_directory>", [...links, "</penro_directory>"].join("\n"));
    plan.summary = prefix + plan.summary.trim() + "\n[shadow:" + target + "]\n" + index;
    obs.summaryTokens = estimateTokens(plan.summary);
    const transferred = plan === primary ? deleted.reduce((sum, p) => sum + p.observation.removedTokens, 0) : 0;
    const minimum = obs.kind === "fold" ? 1 : minimumSaving(obs.removedTokens);
    if (!plan.override && !plan.correction && obs.removedTokens + transferred - obs.summaryTokens < minimum) {
      throw Error("Insufficient net saving");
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

export function foldDrafts(plans) {
  return plans.flatMap(plan => plan.ids.map((targetId, index) => ({
    type: "context_edit", targetId,
    replacement: index === 0 && plan.summary !== null ? { content: [{ type: "text", text: plan.summary }] } : null,
  })));
}
