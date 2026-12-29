import { appendOnlyReason, sessionPaused, settings } from "./penro-route.js";
import { PenroSessionController } from "./penro-session.js";
import { offload } from "./penro-ingress.js";
import { contextTool } from "./context-tool.mjs";
import { applyShadowGate, estimateTokens, isCard, isGenuineUserMessage, renderCut, resolveGuardUserSpans, resolveMaxRewriteRatio, resolvePressureTokens, resolveRequireBackup, resolveStartTokens, safeSliceStart, selectCuts, textOf } from "./plan.mjs";
import { clearUi, refreshUi, registerControls } from "./pi-ui.js";
import { forkInfo, sessionIdOf } from "./pi-session.js";
import { deferStaleThreshold, hasRoom, phantomLengthThreshold, reserveTokens } from "./pi-compaction.js";
import { peerOwner } from "./owner.mjs";
import { createRecallTool } from "./recall.mjs";
import { loadCounters, saveCounters, loadPreferences, vaultDirectory, hasShadowSession, isPersisted, pinShadowSession, pruneShadow, rememberOriginal, shadowRoot, shadowTarget } from "./shadow.mjs";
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

// Pi converts non-chat entries to user messages. Include their framing and
// charge the same 4,800 characters per retained image as Pi's estimator.
const IMAGE_TOKENS = 1200;
function messageTokens(message) {
  const text = value => typeof value === "string" ? estimateTokens(value) : Infinity;
  try {
    switch (message?.role) {
      case "bashExecution": {
        if (message.excludeFromContext) return 0;
        const { command, output, truncated, fullOutputPath, fullOutputError, exitCode } = message;
        const status = message.cancelled ? 6 : exitCode == null || exitCode === 0 ? 0 : 8 + text(String(exitCode));
        const note = truncated ? 16 + text(fullOutputPath || fullOutputError || "") : 0;
        return 5 + text(command) + text(output ?? "") + status + note;
      }
      case "branchSummary":
      case "compactionSummary":
        return 28 + text(message.summary);
      case "user": case "assistant": case "system": case "toolResult":
      case "custom": case "customMessage":
        break;
      default:
        return Infinity;
    }
    let total = 0;
    if (message.role === "system") {
      for (const section of Object.values(message.sections ?? {})) if (section) total += text(section);
      if (message.toolsAdded) total += text(JSON.stringify(message.toolsAdded));
    }
    const { content } = message;
    if (typeof content === "string") return total + text(content);
    if (!Array.isArray(content)) return Infinity;
    for (const block of content) {
      switch (block?.type) {
        case "text": total += text(block.text); break;
        case "thinking": total += text(block.thinking); break;
        case "image": total += IMAGE_TOKENS; break;
        case "toolCall": total += text(block.name) + text(JSON.stringify(block.arguments)); break;
        default: return Infinity;
      }
    }
    return total;
  } catch {
    // An unserializable or unrecognized suffix cannot justify a cache rewrite.
    return Infinity;
  }
}

// Count the post-edit suffix once, from the first card through the tail.
function batchCost(items, accepted, maxRewriteRatio) {
  // Images survive the cut, so they cost a rewrite but contribute no savings.
  const cards = new Map(accepted.map(cut => [cut.index, cut.cardTokens + cut.images.length * IMAGE_TOKENS]));
  const tails = new Map();
  let tokens = 0;
  for (let index = items.length - 1; index >= accepted[0].index; index--) {
    if (cards.has(index)) tails.set(index, tokens);
    tokens += cards.get(index) ?? messageTokens(items[index].message);
  }
  const netSaved = accepted.reduce((sum, cut) => sum + cut.tokens - cut.cardTokens, 0);
  const deferred = maxRewriteRatio > 0 && (!Number.isFinite(tokens) || tokens > maxRewriteRatio * netSaved);
  return { reason: deferred ? "cache_rewrite" : "evaluated", tails, tailTokens: tails.get(accepted[0].index),
    netSaved, rewriteTokens: tokens, maxRewriteRatio };
}

function sessionState(sessionId) {
  return { sessionId, unsupported: false, skipAfterCompact: false, appendOnly: undefined, turnIndex: null, unread: [], pending: [], missed: new Map(), excluded: new Set() };
}

function evaluate(event, ctx, items, state, log, isTurn, recallEnabled, deferL2) {
  if (event.entries.some((entry) => entry.type === "compaction")) return { reason: "proposed_compaction" };
  const reported = ctx.getContextUsage?.();
  if (!items.length) return { reason: "empty_projection" };
  if (!Number.isFinite(reported?.tokens) || !Number.isFinite(reported.contextWindow)) return { reason: "usage_unknown" };
  const penro = state.penro;
  const usage = penro.projectedUsage(reported);
  const { usableWindow, brakingMargin } = penro;
  const l3Active = penro.settings.stageFold && !penro.foldPaused() && !!state.releaseShadow;
  const braking = usableWindow - brakingMargin;
  const urgent = usage.tokens >= braking;
  const startTokens = penro.unmetered ? braking : resolveStartTokens(usableWindow, process.env, { brakingMargin, l3Active });
  if (usage.tokens >= usableWindow) return { reason: "window_limit", usage, startTokens };
  if (penro.unmetered && l3Active) return { reason: "local_l3", usage, startTokens };
  if (!urgent && deferL2) return { reason: "l3_cooldown", usage, startTokens };
  if (usage.tokens < startTokens) return { reason: "below_start", usage, startTokens };
  const compacted = projectionHasCompaction(event.context.contextEntries, items);
  if (compacted && !items.some(({ message }) => isGenuineUserMessage(message))) {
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
  const pressureTokens = Math.min(braking, resolvePressureTokens(usableWindow, startTokens));
  const guardUserSpans = resolveGuardUserSpans(process.env, { totalTokens: usage.tokens, usableWindow });
  const candidates = selectCuts(items, {
    totalTokens: usage.tokens, usableWindow, startTokens, guardUserSpans, compacted, excluded,
  });
  const persisted = isPersisted(ctx.sessionManager);
  if (!state.releaseShadow && candidates.length) {
    log({ event: "shadow", result: "unavailable", reason: persisted ? "session_not_pinned" : "session_not_persisted" });
  }
  let wroteBackup = false;
  const requireBackup = resolveRequireBackup(persisted);
  const result = { usage, startTokens, pressureTokens, guardUserSpans, candidates: candidates.length };
  const maxRewriteRatio = isTurn && usage.tokens < pressureTokens ? resolveMaxRewriteRatio() : 0;
  // Avoid writing and re-reading an entire deferred batch on every step.
  // A required backup has a deterministic path. Optional backups can fall
  // back to a different card, so price those after the storage check.
  const preflight = maxRewriteRatio > 0 && state.releaseShadow && requireBackup;
  const planned = preflight ? candidates.map(cut =>
    renderCut(cut, shadowTarget(state.sessionId, cut.targetId, state.shadowPath).path, { recallEnabled })).filter(Boolean) : candidates;
  if (!planned.length) return { ...result, reason: "evaluated" };
  const quote = preflight && batchCost(items, planned, maxRewriteRatio);
  if (quote?.reason === "cache_rewrite") return { ...result, ...quote };
  const accepted = applyShadowGate(planned, (cut) => {
    const backup = state.releaseShadow
      ? rememberOriginal(cut, state.sessionId, state.shadowPath, { turnIndex: state.turnIndex, deferPrune: true })
      : { status: "unavailable" };
    if (backup.status === "stored") wroteBackup = true;
    if (backup.status === "mismatch") state.excluded.add(cut.targetId);
    return backup;
  }, requireBackup).flatMap((cut) => {
    const finished = !preflight && cut.backup.path ? renderCut(cut, cut.backup.path, { recallEnabled }) : cut;
    return finished ? [finished] : [];
  });
  if (wroteBackup) pruneShadow(state.shadowPath, state.sessionId, state.turnIndex);
  if (!accepted.length) return { ...result, reason: "evaluated" };
  const cost = quote && accepted.length === planned.length ? quote : batchCost(items, accepted, maxRewriteRatio);
  return { ...result, ...cost, accepted: cost.reason === "cache_rewrite" ? [] : accepted };
}

export default function piLiveCompact(pi) {
  const config = settings();
  const hybrid = config.ingressOffload || config.stageFold;
  let state = sessionState();
  const recallEnabled = process.env.PI_LIVE_COMPACT_RECALL === "1";
  const log = (event) => logEvent({ turnIndex: state.turnIndex, ...event });

  function controller(ctx) {
    if (!state.penro) {
      state.penro = new PenroSessionController({ ...config, preset: state.preset ?? config.preset }, log);
      if (!state.unsafeFork && isPersisted(ctx.sessionManager)) {
        const { sessionId, shadowPath } = state;
        Object.assign(state.penro.stats, loadCounters(sessionId, shadowPath));
        state.penro.persistCounters = () => {
          if (state.releaseShadow && !state.owner && state.shadowPath === shadowPath && state.sessionId === sessionId) {
            saveCounters(sessionId, shadowPath, state.penro.stats);
          }
        };
      }
    }
    return state.penro.configure(ctx, pi);
  }

  function refresh(ctx) {
    refreshUi(ctx, state);
    const penro = state.penro;
    if (state.owner || sessionPaused(state) || !penro) return;
    const paused = penro.foldPaused();
    if (paused ? penro.pauseNotified : !penro.stalled() || penro.stallNotified) return;
    try {
      if (ctx?.hasUI === false || typeof ctx?.ui?.notify !== "function") return;
      // latest can retain an earlier measurement when Pi reports unknown usage.
      if (!penro.underPressure(ctx.getContextUsage?.())) return;
      const message = paused ? "L3 stage fold is temporarily paused under high context pressure."
        : "Live Compact has made no progress for " + penro.idleTurns + " turns under high context pressure.";
      ctx.ui.notify(message + " Run /compact manually if needed. Automatic compaction will take over if enabled.", "warning");
      if (paused) penro.pauseNotified = true;
      else penro.stallNotified = true;
    } catch (error) {
      log({ event: "pause_notice_failed", error: error?.code || error?.name || "unknown" });
    }
  }

  function switchSession(ctx, event) {
    clearUi(ctx?.ui, state);
    state.releaseShadow?.();
    const manager = ctx?.sessionManager;
    const id = sessionIdOf(manager);
    state = sessionState(id);
    if (!manager) return;
    const { forked, isolated } = forkInfo(manager, event);
    state.unsafeFork = forked && !isolated;
    state.shadowPath = shadowRoot();
    state.preset = config.preset;
    state.frozen = false;
    if (!state.unsafeFork && isPersisted(manager)) Object.assign(state, loadPreferences(id, state.shadowPath));
    if (forked) log({ event: "fork", isolated });
  }

  function pinCurrentSession(ctx) {
    const path = shadowRoot();
    if (state.shadowPath !== path || !isPersisted(ctx?.sessionManager)) {
      state.releaseShadow?.();
      state.releaseShadow = undefined;
      state.shadowPath = path;
    }
    if (isPersisted(ctx?.sessionManager)) {
      state.releaseShadow ??= pinShadowSession(state.sessionId, path);
    }
  }

  function peerOwnsBoundary(ctx) {
    const owner = state.unsafeFork ? "ambiguous_fork" : peerOwner(pi, ctx?.model);
    if (state.owner !== owner) {
      log({ event: "ownership", owner: owner === "penro-loop" || state.unsafeFork ? owner : owner ? "billion" : "live_compact", reason: owner ?? "peer_absent" });
      if (owner) {
        clearUi(ctx?.ui, state);
        if (state.penro) {
          state.penro.cancelPendingEdits();
          state.penro.resetProgress();
          state.penro.prepared = undefined;
        }
        state.pending = [];
        state.awaitLocalTurn = true;
      }
      state.owner = owner;
    }
    return Boolean(owner);
  }

  pi.on("session_start", (event, ctx) => {
    switchSession(ctx, event);
    const peer = peerOwnsBoundary(ctx);
    if (!state.unsafeFork && (!peer || hasShadowSession(state.sessionId, shadowRoot()))) pinCurrentSession(ctx);
    if (!peer) {
      controller(ctx);
      refreshUi(ctx, state);
    }
  });
  pi.on("session_shutdown", (_, ctx) => {
    clearUi(ctx?.ui, state);
    switchSession();
  });

  function syncSession(ctx) {
    if (state.sessionId !== sessionIdOf(ctx.sessionManager) || !state.shadowPath) switchSession(ctx);
  }

  function current(ctx) {
    syncSession(ctx);
    if (!peerOwnsBoundary(ctx)) controller(ctx);
    return state;
  }

  registerControls(pi, current);
  pi.on("model_select", (_, ctx) => {
    state.appendOnly = undefined;
    if (state.penro) {
      current(ctx);
      refresh(ctx);
    }
  });
  pi.on("session_before_compact", (event, ctx) => {
    if (event.reason !== "threshold" || !config.stageFold) return;
    try {
      if (current(ctx).owner || sessionPaused(state)) return;
      const projection = ctx.sessionManager.buildSessionProjection?.();
      if (!projection) return;
      const items = itemsFromProjection(projection.entries ?? []);
      const messages = projection.messages ?? items.map(item => item.message);
      const penro = state.penro;
      if (items.length) penro.reconcile(items);
      if (!messages.length || protectedReason(ctx, messages)) return;
      // Pi reports the last physical route, not necessarily the next destination.
      const { api, provider, contextWindow } = ctx.model ?? {};
      if (api === "pi-virtual" || provider === "virtual" ||
          !Number.isSafeInteger(contextWindow) || contextWindow <= 0) return;
      // configure() caps the selected window at the reported window when available.
      const { window } = penro;
      const compaction = event.preparation?.settings ?? event.compactionSettings ??
        event.settings ?? ctx.compactionSettings;
      const reserve = reserveTokens(ctx.model, compaction, penro.hostReserve);
      if (penro.latest > window - reserve) return;
      if ((deferStaleThreshold(event, penro.receipts) && hasRoom(messages, window, reserve)) ||
          phantomLengthThreshold(messages, window, reserve)) {
        log({ event: "defer_threshold" });
        return { cancel: true };
      }
    } catch (error) {
      log({ event: "threshold_check_failed", error: error.code || error.name });
    }
  });
  pi.on("session_compact", (event, ctx) => {
    if (ctx) current(ctx);
    // Native compaction ends the local pause even while a peer owns the UI.
    state.penro?.onNativeCompacted();
    if (state.owner) return;
    state.skipAfterCompact = true;
    state.appendOnly = undefined;
    refreshUi(ctx, state);
    log({ event: "compact", reason: event?.reason || "unknown", willRetry: event?.willRetry === true });
  });
  pi.on("session_compact_failed", (event) => {
    log({ event: "compact_failed", reason: event?.reason || "unknown", aborted: event?.aborted === true,
      willRetry: event?.willRetry === true, error: safeSliceStart(String(event?.errorMessage || ""), 500) });
  });

  function protectedReason(ctx, messages) {
    const penro = state.penro;
    if (penro.prepared?.route === penro.route && penro.prepared.guard) return penro.prepared.guard;
    return appendOnlyReason(config.appendOnlyGuard, ctx.model, messages);
  }

  function access(ctx, action) {
    syncSession(ctx);
    const peer = peerOwnsBoundary(ctx);
    const needsProjection = action === "find" || (action !== "read" && !sessionPaused(state) && !peer);
    const items = needsProjection ? itemsFromProjection(ctx.sessionManager.buildSessionProjection().entries) : [];
    const penro = controller(ctx);
    const paused = state.unsafeFork ? "Ambiguous session fork" :
      peer ? (state.owner === "penro-loop" ? "Penro Loop" : "Billion Context") + " owns this session" :
      state.enabled === false ? "Live Compact is disabled for this session" :
      state.frozen ? "Live Compact is frozen" : undefined;
    const guarded = protectedReason(ctx, items.map(item => item.message));
    if (paused || guarded) penro.invalidate();
    // Guarded routes may still recall and learn from archived content.
    const write = action === "fold" || action === "replace";
    const blocked = paused ?? (write && guarded ? "Append-only reasoning guard" : undefined);
    if (write && !blocked) pinCurrentSession(ctx);
    return { state, controller: penro, items, blocked, persisted: !state.unsafeFork && isPersisted(ctx.sessionManager) };
  }

  if (hybrid) {
    pi.on("before_agent_start", (_event, ctx) => {
      syncSession(ctx);
      if (peerOwnsBoundary(ctx) || sessionPaused(state)) return;
      const penro = controller(ctx);
      const wasPaused = penro.foldPaused();
      penro.onUserTurn();
      if (wasPaused) refresh(ctx);
    });
    pi.on("message_start", ({ message }, ctx) => {
      if (!isGenuineUserMessage(message)) return;
      const { penro, owner } = current(ctx);
      // The initial prompt was already handled by before_agent_start.
      if (owner || sessionPaused(state) || !penro.paused) return;
      penro.onUserTurn();
      refresh(ctx);
    });
    if (config.ingressOffload) pi.on("tool_result", (event, ctx) => {
      try {
        syncSession(ctx);
        if (peerOwnsBoundary(ctx) || sessionPaused(state)) return;
        pinCurrentSession(ctx);
        const penro = controller(ctx);
        const result = offload(event, ctx, state, penro, config, () => {
          if (penro.prepared && penro.prepared.route !== penro.route) return false;
          const entries = ctx.sessionManager.buildSessionProjection?.()?.entries ?? [];
          return protectedReason(ctx, itemsFromProjection(entries).map(item => item.message));
        });
        refresh(ctx);
        return result;
      } catch (error) {
        log({ event: "ingress_failed", error: error.code || error.name });
      }
    });
    pi.on("context", (event, ctx) => {
      try {
        syncSession(ctx);
        if (peerOwnsBoundary(ctx) || sessionPaused(state)) return;
        const penro = controller(ctx);
        const items = itemsFromProjection(ctx.sessionManager.buildSessionProjection().entries);
        penro.reconcile(items);
        // A prepared request can contain replay data absent from Pi's projection.
        // Retain only its route and the extra guard, never the prompt or signature.
        const projected = appendOnlyReason(config.appendOnlyGuard, ctx.model, items.map(item => item.message));
        const guard = projected ? undefined : appendOnlyReason(config.appendOnlyGuard, ctx.model, event.messages);
        penro.prepared = { route: penro.route, guard };
        state.appendOnly = projected || guard || undefined;
        if (!config.stageFold) return;
        pinCurrentSession(ctx);
        if (!state.releaseShadow || projected || guard) {
          penro.invalidate();
          refresh(ctx);
          return;
        }
        const notice = penro.notice(items);
        refresh(ctx);
        // Keep the reusable prefix intact. Joining adjacent checkpoints here
        // would rewrite the preceding message whenever a new one appears.
        // A separate request-only user message also preserves tool payloads.
        if (notice) return { messages: [...event.messages, { role: "user", content: notice, timestamp: Date.now() }] };
      } catch (error) {
        state.penro?.invalidate();
        log({ event: "notice_failed", error: error.code || error.name });
      }
    });
    pi.registerTool(contextTool(access));
  }

  function boundary(event, ctx, kind) {
    try {
      if (current(ctx).owner) return;
      const penro = state.penro;
      if (kind === "turn") penro.recordUsage(event.message, !event.outcome || event.outcome === "completed");
      if (sessionPaused(state)) {
        if (kind === "turn") state.unread = [...(event.toolResultEntryIds ?? [])];
        return;
      }
      if (state.awaitLocalTurn && kind !== "turn") return;
      if (state.unsupported) return;
      if (Number.isInteger(event?.turnIndex)) state.turnIndex = event.turnIndex;
      const isTurn = kind === "turn";
      const projection = event?.context?.contextEntries;
      if (!Array.isArray(event?.entries) || !Array.isArray(projection)
        || (isTurn && !Array.isArray(event.toolResultEntryIds))) {
        state.unsupported = true;
        penro.resetProgress();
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
        penro.resetProgress();
        penro.invalidate();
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
      // The projection confirms earlier edits even if this boundary stops early.
      penro.reconcile(items);

      if (isTurn) {
        if (turnSkipReason) {
          penro.invalidate();
          penro.resetProgress();
          log({ event: "turn", result: "skip", reason: turnSkipReason });
          return;
        }
      } else if (event.outcome === "aborted") {
        return;
      }

      const hadNotice = penro.noticeDelivered;
      // observe() revokes a grant at turn end, before L2 evaluates this projection.
      const { deferL2 } = penro;
      if (isTurn && hybrid) {
        const results = event.toolResults ?? event.toolResultEntryIds.flatMap(id => byId.get(id) ?? []);
        penro.observe(event.message, results, vaultDirectory(state.sessionId, state.shadowPath), event.messageEntryId);
      }
      const guard = protectedReason(ctx, [...items.map(item => item.message), event.message]);
      state.appendOnly = guard || undefined;
      if (guard) {
        penro.invalidate();
        if (isTurn && (config.localCut || config.stageFold)) penro.trackProgress(ctx.getContextUsage?.(), hadNotice);
        log({ event: "append_only", reason: guard });
        return;
      }
      if (isTurn && penro?.intent) return penro.commit(event, items, state);
      if (!config.localCut) {
        if (isTurn && config.stageFold) penro.trackProgress(ctx.getContextUsage?.(), hadNotice);
        return;
      }
      const started = performance.now();
      const { reason, usage, startTokens, pressureTokens, guardUserSpans, candidates = 0, accepted = [],
        tails, tailTokens, netSaved, rewriteTokens, maxRewriteRatio } = evaluate(event, ctx, items, state, log, isTurn, recallEnabled, deferL2);
      log({
        event: kind, result: reason, reason, tokens: usage?.tokens ?? null, contextWindow: usage?.contextWindow ?? null,
        startTokens: startTokens ?? null, pressureTokens: Number.isFinite(pressureTokens) ? pressureTokens : null,
        guardUserSpans: guardUserSpans ?? null, candidates, accepted: accepted.length, tailTokens, netSaved, rewriteTokens, maxRewriteRatio,
        elapsedMs: performance.now() - started,
      });
      if (!accepted.length) {
        if (isTurn) penro.trackProgress(usage, hadNotice);
        return;
      }

      for (const cut of accepted) {
        log({
          event: "cut", result: "proposed", boundary: kind, targetId: cut.targetId, toolName: cut.toolName,
          originalTokens: cut.tokens, cardTokens: cut.cardTokens, backup: cut.backup.status, tailTokens: tails.get(cut.index),
        });
      }
      if (penro) {
        penro.invalidateProjection();
        // Wait for Pi's projection before counting a proposed turn as idle.
        penro.proposed = {
          turnUsage: isTurn && !hadNotice ? usage : undefined,
          cuts: accepted.map(({ targetId, cardText, tokens, cardTokens }) =>
            ({ targetId, cardText, tokens, cardTokens })),
        };
      }
      state.pending = accepted.map((cut) => cut.targetId);
      return {
        entries: [...event.entries, ...accepted.map((cut) => ({
          type: "context_edit", targetId: cut.targetId, replacement: { content: cut.replacementContent },
        }))],
      };
    } catch (error) {
      log({ event: "error", boundary: kind, error: error?.code || error?.name || "unknown" });
    } finally {
      // Even unsupported or interrupted turn boundaries consume a queued fold.
      if (kind === "turn" && state.penro?.intent) state.penro.invalidate();
      refresh(ctx);
    }
  }

  pi.on("agent_settled", (_, ctx) => {
    if (current(ctx).owner || sessionPaused(state)) return;
    if (state.penro.proposed) {
      const entries = ctx.sessionManager.buildSessionProjection?.()?.entries;
      if (entries) state.penro.reconcile(itemsFromProjection(entries));
    }
    refresh(ctx);
  });

  pi.on("turn_end", (event, ctx) => boundary(event, ctx, "turn"));
  if (process.env.PI_LIVE_COMPACT_SETTLE_SWEEP === "1") {
    pi.on("agent_before_settle", (event, ctx) => boundary(event, ctx, "settle"));
  }
  if (recallEnabled) pi.registerTool(createRecallTool((target, ctx, source) => {
    if (!current(ctx).owner && !sessionPaused(state)) state.penro.recordRecall(target, source);
  }, ctx => {
    syncSession(ctx);
    return !state.unsafeFork;
  }));
}
