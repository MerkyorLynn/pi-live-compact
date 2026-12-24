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
    if (tokens >= minimumSaving(tokens) + 90) {
      shown.push(...run);
      run = [];
      tokens = 0;
    }
  }
  const render = () => [
    "<live_compact_notice>",
    decision.urgent ? "Low headroom. Fold completed work now." : "Fold obsolete work if useful. Skip if finishing soon.",
    "Call live_compact_context alone with action=fold, changes=[{start_id,end_id?,text}].",
    "Use listed IDs in order. Only join adjacent groups of the same type within one user turn.",
    tier.fidelityContract ? fidelityContract : "Keep constraints, decisions, evidence, failures and next actions.",
    ...shown.map(g => `${g.id} (${g.tokens} tokens, ${g.kind}) ${cue(calls(g.messages[0])[0]?.name ?? textOf(g.messages[0].content))}`),
    "</live_compact_notice>",
  ].join("\n");
  while (shown.length && estimateTokens(render()) > 800) shown.pop();
  if (!shown.length) return;
  const spans = new Map(shown.map(g => [g.id, fingerprint(g)]));
  const visible = id => spans.has(id);
  return {
    user, spans, notice: render(), retry: Boolean(prior),
    decision: {
      mode: decision.mode, foldOnlyAuthorized: decision.foldOnlyAuthorized,
      authorizedIds: decision.authorizedIds.filter(visible),
      authorizedWorkIds: decision.authorizedWorkIds.filter(visible),
      authorizedSummaryIds: decision.authorizedSummaryIds.filter(visible),
    },
  };
}

export function planFold(groups, grant, changes) {
  if (!grant || grant.user !== activeUser(groups)) throw Error("No current fold notice");
  if (!Array.isArray(changes) || !changes.length || changes.length > 8) throw Error("Expected 1–8 changes");
  const used = [];
  let previous = -1;
  const plans = changes.map(({ start_id, end_id = start_id, text }) => {
    const start = groups.findIndex(g => g.id === start_id);
    const end = groups.findIndex(g => g.id === end_id);
    if (start <= previous || end < start || end >= groups.length - 1 ||
        typeof text !== "string" || !text.trim() || text.length > 32000) throw Error("Invalid fold range or summary");
    previous = end;
    const span = groups.slice(start, end + 1);
    for (const g of span) {
      if (!g.complete || g.kind !== span[0].kind || grant.spans.get(g.id) !== fingerprint(g)) {
        throw Error("Protected or stale range");
      }
      used.push(g.id);
    }
    const target = "fold:" + randomUUID();
    const messages = span.flatMap(g => g.messages);
    const summary = `${text.trim()}\n[shadow:${target}]\n${directory(messages, target).text}`;
    const removedTokens = span.reduce((n, g) => n + g.tokens, 0);
    const summaryTokens = estimateTokens(summary);
    if (removedTokens - summaryTokens < minimumSaving(removedTokens)) throw Error("Insufficient net saving");
    const fold = span[0].kind === "summary";
    return {
      target, messages, summary, ids: span.flatMap(g => g.ids),
      observation: {
        kind: fold ? "fold" : "append", removedTokens, summaryTokens,
        removedSummaryCount: fold ? span.length : 0, removedSummaryTokens: fold ? removedTokens : 0,
        pool: fold ? "fold" : start > groups.findLastIndex(g => g.kind === "user") ? "active" : "done",
      },
    };
  });
  const error = deletionBoundaryError(grant.decision, used);
  if (error) throw Error(error);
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
    replacement: index === 0 ? { content: [{ type: "text", text: plan.summary }] } : null,
  })));
}
