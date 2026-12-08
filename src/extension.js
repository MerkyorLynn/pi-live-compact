import { applyShadowGate, estimateTokens, isCard, renderCut, resolveGuardUserSpans, resolvePressureTokens, resolveRequireBackup, resolveStartTokens, safeSliceStart, selectCuts, textOf } from "./plan.mjs";
import { billionOwner } from "./owner.mjs";
import { createRecallTool } from "./recall.mjs";
import { hasShadowSession, pinShadowSession, pruneShadow, rememberOriginal, shadowRoot } from "./shadow.mjs";
import { logEvent } from "./telemetry.mjs";

function itemsFromProjection(entries) {
  const items = [];
  for (const entry of entries) {
    const sourceId = entry.sourceEntry?.id || entry.sourceId;
    const messages = Array.isArray(entry.messages) ? entry.messages : [entry.message];
    for (const message of messages) {
      if (message) items.push({ index: items.length, sourceId, message });
    }
  }
  return items;
}

function projectionHasCompaction(entries, items) {
  return entries.some(({ sourceEntry }) => sourceEntry?.type === "compaction" || sourceEntry?.type === "branch_summary")
    || items.some(({ message }) => message.role === "compactionSummary" || message.role === "branchSummary");
}

function messageTokens(message) {
  const content = message?.content;
  if (typeof content === "string") return estimateTokens(content);
  if (!Array.isArray(content)) return 0;
  let total = 0;
  for (const block of content) {
    if (!block) continue;
    if (block.type === "text" && typeof block.text === "string") total += estimateTokens(block.text);
    else if (block.type === "thinking" && typeof block.thinking === "string") total += estimateTokens(block.thinking);
    else if (block.type === "toolCall") {
      total += estimateTokens(block.name);
      if (block.arguments !== undefined) {
        try {
          total += estimateTokens(JSON.stringify(block.arguments));
        } catch {
          // Non-serializable arguments stay excluded from telemetry estimates.
        }
      }
    }
  }
  return total;
}

function tailEstimates(items, accepted) {
  const cards = new Map(accepted.map((cut) => [cut.index, cut.cardText]));
  const tails = new Map();
  let tokens = 0;
  for (let index = items.length - 1; index >= accepted[0].index; index--) {
    if (cards.has(index)) tails.set(index, tokens);
    tokens += cards.has(index) ? estimateTokens(cards.get(index)) : messageTokens(items[index].message);
  }
  return tails;
}

function sessionState(sessionId) {
  return { sessionId, unsupported: false, skipAfterCompact: false, turnIndex: null, unread: [], pending: [], missed: new Map(), excluded: new Set() };
}

function evaluate(event, ctx, items, state, log, isTurn, recallEnabled) {
  if (event.entries.some((entry) => entry.type === "compaction")) return { reason: "proposed_compaction" };
  const usage = ctx.getContextUsage?.();
  if (!items.length) return { reason: "empty_projection" };
  if (!usage || !Number.isFinite(usage.tokens) || !Number.isFinite(usage.contextWindow)) return { reason: "usage_unknown" };
  const startTokens = resolveStartTokens(usage.contextWindow);
  if (usage.tokens < startTokens) return { reason: "below_start", usage, startTokens };
  const compacted = projectionHasCompaction(event.context.contextEntries, items);
  if (compacted && !items.some(({ message }) => message.role === "user")) {
    return { reason: "compacted_no_user", usage, startTokens };
  }
  if (isTurn && state.skipAfterCompact) {
    state.skipAfterCompact = false;
    return { reason: "after_compact", usage, startTokens };
  }
  const excluded = new Set([...state.excluded, ...state.unread]);
  for (const entry of event.entries) {
    if (entry.type === "context_edit") excluded.add(entry.targetId);
  }
  const pressureTokens = resolvePressureTokens(usage.contextWindow, startTokens);
  const guardUserSpans = resolveGuardUserSpans(process.env, {
    totalTokens: usage.tokens, contextWindow: usage.contextWindow, startTokens,
  });
  const candidates = selectCuts(items, {
    totalTokens: usage.tokens, contextWindow: usage.contextWindow, startTokens, guardUserSpans,
    bigGate: Infinity, compacted, excluded,
  });
  const persisted = ctx.sessionManager?.isPersisted?.() !== false;
  if (!state.releaseShadow && candidates.length) {
    log({ event: "shadow", result: "unavailable", reason: persisted ? "session_not_pinned" : "session_not_persisted" });
  }
  let wroteBackup = false;
  const requireBackup = resolveRequireBackup(persisted);
  const accepted = applyShadowGate(candidates, (cut) => {
    const backup = state.releaseShadow
      ? rememberOriginal(cut, state.sessionId, state.shadowPath, { turnIndex: state.turnIndex, deferPrune: true })
      : { status: "unavailable" };
    if (backup.status === "stored") wroteBackup = true;
    if (backup.status === "mismatch") state.excluded.add(cut.targetId);
    return backup;
  }, requireBackup).flatMap((cut) => {
    const finished = cut.backup.path ? renderCut(cut, cut.backup.path, { recallEnabled }) : cut;
    return finished ? [finished] : [];
  });
  if (wroteBackup) pruneShadow(state.shadowPath, state.sessionId, state.turnIndex);
  return { reason: "evaluated", usage, startTokens, pressureTokens, guardUserSpans, candidates: candidates.length, accepted };
}

export default function piLiveCompact(pi) {
  let state = sessionState();
  const recallEnabled = process.env.PI_LIVE_COMPACT_RECALL === "1";
  const log = (event) => logEvent({ turnIndex: state.turnIndex, ...event });

  function switchSession(sessionId) {
    state.releaseShadow?.();
    state = sessionState(sessionId);
  }

  function pinCurrentSession(ctx) {
    const path = shadowRoot();
    if (state.shadowPath !== path || ctx?.sessionManager?.isPersisted?.() === false) {
      state.releaseShadow?.();
      state.releaseShadow = undefined;
      state.shadowPath = path;
    }
    if (ctx?.sessionManager?.isPersisted?.() !== false) {
      state.releaseShadow ??= pinShadowSession(state.sessionId, path);
    }
  }

  function peerOwnsBoundary(ctx) {
    const owner = billionOwner(pi, ctx?.model);
    if (state.owner !== owner) {
      log({ event: "ownership", owner: owner ? "billion" : "live_compact", reason: owner ?? "peer_absent" });
      if (owner) {
        state.pending = [];
        state.awaitLocalTurn = true;
      }
      state.owner = owner;
    }
    return Boolean(owner);
  }

  pi.on("session_start", (_event, ctx) => {
    switchSession(ctx?.sessionManager?.getSessionId?.());
    if (!peerOwnsBoundary(ctx) || hasShadowSession(state.sessionId, shadowRoot())) pinCurrentSession(ctx);
  });
  pi.on("session_shutdown", () => switchSession());
  pi.on("session_compact", (event) => {
    state.skipAfterCompact = true;
    log({ event: "compact", reason: event?.reason || "unknown", willRetry: event?.willRetry === true });
  });
  pi.on("session_compact_failed", (event) => {
    log({ event: "compact_failed", reason: event?.reason || "unknown", aborted: event?.aborted === true,
      willRetry: event?.willRetry === true, error: safeSliceStart(String(event?.errorMessage || ""), 500) });
  });

  function boundary(event, ctx, kind) {
    try {
      const sessionId = ctx.sessionManager?.getSessionId?.();
      if (state.sessionId === undefined) state.sessionId = sessionId;
      else if (state.sessionId !== sessionId) switchSession(sessionId);
      if (peerOwnsBoundary(ctx)) return;
      if (state.awaitLocalTurn && kind !== "turn") return;
      if (state.unsupported) return;
      if (Number.isInteger(event?.turnIndex)) state.turnIndex = event.turnIndex;
      const isTurn = kind === "turn";
      const projection = event?.context?.contextEntries;
      if (!Array.isArray(event?.entries) || !Array.isArray(projection)
        || (isTurn && !Array.isArray(event.toolResultEntryIds))) {
        state.unsupported = true;
        log({ event: "unsupported_host", reason: "missing_boundary_fields", boundary: kind });
        return;
      }
      pinCurrentSession(ctx);

      const items = itemsFromProjection(projection);
      const byId = new Map();
      for (const item of items) {
        let list = byId.get(item.sourceId);
        if (!list) {
          list = [];
          byId.set(item.sourceId, list);
        }
        list.push(item.message);
      }
      if (isTurn && event.toolResultEntryIds.some((id) => !projection.some((entry) => (entry.sourceEntry?.id || entry.sourceId) === id))) {
        log({ event: "shape_mismatch", reason: "tool_result_not_projected", boundary: kind });
        return;
      }
      const turnSkipReason = isTurn
        ? (event.outcome && event.outcome !== "completed" ? `outcome_${event.outcome}`
          : event.message?.stopReason === "length" ? "stop_length" : undefined)
        : undefined;
      if (isTurn) {
        state.unread = turnSkipReason
          ? [...new Set([...state.unread.filter((id) => byId.has(id)), ...event.toolResultEntryIds])]
          : [...event.toolResultEntryIds];
        state.awaitLocalTurn = false;
      }
      for (const targetId of state.pending) {
        const messages = byId.get(targetId);
        if (messages?.some((message) => message?.role === "toolResult" && isCard(message.content))) {
          state.missed.delete(targetId);
          continue;
        }
        const attempts = (state.missed.get(targetId) ?? 0) + 1;
        state.missed.set(targetId, attempts);
        if (attempts >= 3) state.excluded.add(targetId);
        log({ event: "edit_not_applied", targetId, attempts, blacklisted: attempts >= 3 });
      }
      state.pending = [];

      if (isTurn) {
        if (turnSkipReason) {
          log({ event: "turn", result: "skip", reason: turnSkipReason });
          return;
        }
      } else if (event.outcome === "aborted") {
        return;
      }

      const started = performance.now();
      const { reason, usage, startTokens, pressureTokens, guardUserSpans, candidates = 0, accepted = [] } = evaluate(event, ctx, items, state, log, isTurn, recallEnabled);
      const tails = accepted.length ? tailEstimates(items, accepted) : new Map();
      log({
        event: kind, result: reason, reason, tokens: usage?.tokens ?? null, contextWindow: usage?.contextWindow ?? null,
        startTokens: startTokens ?? null, pressureTokens: Number.isFinite(pressureTokens) ? pressureTokens : null,
        guardUserSpans: guardUserSpans ?? null, candidates, accepted: accepted.length, tailTokens: tails.get(accepted[0]?.index),
        elapsedMs: performance.now() - started,
      });
      if (!accepted.length) return;

      for (const cut of accepted) {
        log({
          event: "cut", result: "proposed", boundary: kind, targetId: cut.targetId, toolName: cut.toolName,
          originalTokens: cut.tokens, cardTokens: cut.cardTokens, backup: cut.backup.status, tailTokens: tails.get(cut.index),
        });
      }
      state.pending = accepted.map((cut) => cut.targetId);
      return {
        entries: [...event.entries, ...accepted.map((cut) => ({
          type: "context_edit", targetId: cut.targetId, replacement: { content: cut.replacementContent },
        }))],
      };
    } catch (error) {
      log({ event: "error", boundary: kind, error: error?.code || error?.name || "unknown" });
    }
  }

  pi.on("turn_end", (event, ctx) => boundary(event, ctx, "turn"));
  if (process.env.PI_LIVE_COMPACT_SETTLE_SWEEP === "1") {
    pi.on("agent_before_settle", (event, ctx) => boundary(event, ctx, "settle"));
  }
  if (recallEnabled) pi.registerTool(createRecallTool());
}
