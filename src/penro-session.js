// Adapted from the Penro Loop integration in DSH Live Compact.
// Apache-2.0 portions by Xiangjin Xie. See NOTICE and LICENSE-PENRO.
import { basename } from "node:path";
import { failedCalls, readTargets } from "./penro-read-targets.js";
import { compactionRoom, piCompactionSettings, reserveTokens, resolvePiReserveTokens } from "./pi-compaction.js";
import { resolveBillingRegime } from "./penro-rates.js";
import { resolveUsableWindow } from "./penro-route.js";
import { resolvePreset } from "./penro-presets.js";
import { sha256, verifyFold } from "./shadow.mjs";
import { inventoryContext, POLICY_PRIORS, PolicyController, resolveModelConservatism, resolvePriceRates, resolvePricingCliff } from "./penro-policy.js";
import { archivePlans, economicRelief, foldDrafts, foldMessageTokens, groupFingerprint, groupsOf, makeGrant, planFold, planUrgentWork, prefixKey, soloCall } from "./penro-fold.js";
import { estimateTokens, lastUserIndex, resolvePressureTokens, resolveStartTokens, textOf } from "./plan.mjs";

export const PAUSED = "Stage fold paused after repeated rejections. Do not retry fold. Continue the task normally.";
const URGENT_GAP = 4;
const POST_FOLD_GAP = 8;
const LOCAL_GAP = 4;
const zeroRent = () => 0;
const MIN_URGENT_RELIEF = 256;
const STALL_STEPS = 32;
const BACKOFF_STEPS = 32;
const MAX_FAILED_RANGES = 32;

// The live prefix includes each new maintenance exchange. Key a failure to
// the actual work and capacity instead, independent of that growing suffix.
function rangeKey(budget, fingerprints) {
  return sha256(JSON.stringify([budget, fingerprints]));
}

function attemptedRange({ budget, spans }, ids) {
  return { first: ids[0], count: ids.length, key: rangeKey(budget, ids.map(id => spans.get(id))) };
}

// A partial or rewritten exchange still occupies space. Only a complete
// pair from the original call can earn credit or defer native compaction.
function projectedExchange(items, { exchangeIds, callId }) {
  const pair = items.filter(item => exchangeIds.includes(item.sourceId));
  if (pair.length === 2 && pair.every((item, i) => item.sourceId === exchangeIds[i])) {
    const [group] = groupsOf(pair);
    if (group.complete && group.maintenance && group.ids.length === 2 &&
        group.messages[1].toolCallId === callId && !group.messages[1].isError) {
      return { tokens: group.tokens, valid: true };
    }
  }
  return { tokens: pair.reduce((sum, item) => sum + foldMessageTokens(item.message), 0), valid: false };
}

// Capture only immutable identifiers and restrictions. The live grant is
// revoked at turn_end, before any pending projection edits are applied.
function followUpScope({ user, revisionOnly, bypass, maxChanges, minimumSaving, spans, blocks }) {
  return { user, revisionOnly, bypass, maxChanges, minimumSaving, spans: new Map(spans), blocks: new Map(blocks) };
}

export class PenroSessionController {
  steps = 0;
  failedRanges = new Map();
  pending = new Map();
  resolved = new Map();
  recalledThisTurn = new Set();
  receipts = new Map();
  stats = { peak: 0, saved: 0, input: 0, cached: 0, cuts: 0, folds: 0, foldCalls: 0, native: 0, offloads: 0, miss: 0, reread: 0 };
  lastRead = new Map();
  usage;

  get latest() {
    return this.usage ? Math.max(0, this.usage.tokens - this.usage.pendingSavings) : 0;
  }

  observeHostUsage(tokens, sampleId = this.usage?.sampleId) {
    // Pi can re-estimate the edited projection before we confirm our drafts.
    // A new sample includes earlier edits, even if their counters are still pending.
    this.usage = { tokens, sampleId, pendingSavings: 0 };
    if (this.proposed) this.proposed.usageReflected = true;
  }

  constructor(settings, log) {
    this.settings = { ...settings, preset: resolvePreset(settings.preset) };
    this.log = log;
    this.resetRejections();
  }

  setPreset(value) {
    const preset = resolvePreset(value);
    if (preset === this.settings.preset) return;
    // The preset is part of the budget key. Keep the session step clock
    // running so switching back cannot erase or extend a failed range.
    this.cancelPendingEdits();
    this.settings.preset = preset;
    this.policy = undefined;
    this.resetRejections();
    this.pending.clear();
    this.resolved.clear();
    this.lastRead.clear();
    this.recalledThisTurn.clear();
  }

  configure(ctx, piSettings = ctx.settings) {
    const { id, provider, api, cost, contextWindow, baseUrl, baseURL } = ctx.model ?? {};
    const usage = ctx.getContextUsage?.();
    // A virtual selection may route to a smaller physical model. After a
    // switch the selected model may instead be smaller than the last reading.
    const limits = [usage?.contextWindow, contextWindow].filter(n => Number.isSafeInteger(n) && n > 0);
    const window = limits.length ? Math.min(...limits) : 200000;
    const { billingMode, priceRates, agentDir } = this.settings;
    const pi = typeof piSettings?.getSettings === "function" ? piSettings : { getSettings: () => piSettings };
    const effective = piCompactionSettings(pi, ctx, agentDir);
    this.window = window;
    this.room = compactionRoom(ctx.model, effective, usage);
    this.hostReserve = reserveTokens(ctx.model, effective);
    const policyReserve = resolvePiReserveTokens(window, { ...this.settings, piSettings: effective }, pi, ctx);
    // Pi compacts above window - hostReserve. Respect any positive native
    // budget even if Penro clamps the reserve. With no such budget Pi is
    // already eligible at one token, so only the bounded policy window remains.
    this.reserve = effective.compaction?.enabled !== false && this.hostReserve < window
      ? Math.max(this.hostReserve, policyReserve) : policyReserve;
    this.usableWindow = resolveUsableWindow(window, this.reserve, this.settings.usableWindow);
    this.regime = resolveBillingRegime({
      provider, model: id, baseUrl: baseUrl ?? baseURL, cost, explicitRates: priceRates, billingMode,
    });
    this.unmetered = this.regime === "local" || this.regime === "flat";
    const route = JSON.stringify([provider, api, id, window, this.reserve, this.usableWindow, this.regime,
      sha256(baseUrl ?? baseURL ?? "")]);
    if (route !== this.route) {
      this.invalidate();
      this.resetProgress();
      this.policy?.resetEconomics();
      this.observedRequests = this.observedCacheReads = this.consecutiveUncachedRequests = 0;
      this.usage = undefined;
    }
    this.route = route;
    if (Number.isSafeInteger(usage?.tokens) && usage.tokens >= 0) {
      // A context_edit advances Pi's leaf and invalidates the last bill, even
      // when the new projection totals exactly the same number of tokens.
      // Without a leaf, a new wrapper can still carry the same stale bill.
      // recordUsage handles completed responses with identical counters.
      const sampleId = ctx.sessionManager?.getLeafId?.() ??
        JSON.stringify([usage.tokens, usage.input, usage.cacheRead, usage.output]);
      if (sampleId !== this.usage?.sampleId || usage.tokens !== this.usage?.tokens) {
        this.observeHostUsage(usage.tokens, sampleId);
      }
    }
    this.stats.peak = Math.max(this.stats.peak, this.latest);
    this.rates = resolvePriceRates(id, priceRates, cost, this.regime);
    const ratio = cost?.cacheWrite / cost?.input;
    this.cacheWriteMultiplier = Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
    this.modelId = id;
    this.updatePolicy();
    return this;
  }

  updatePolicy() {
    const { preset, foldConservatism, activeWorkHysteresis } = this.settings;
    const uncachedObserved = this.consecutiveUncachedRequests >= 3;
    this.tier = { preset, ...resolveModelConservatism(this.modelId, foldConservatism, preset,
      activeWorkHysteresis, this.regime, uncachedObserved) };
    const config = {
      ...this.tier, usableWindow: this.usableWindow, rates: this.rates, billingMode: this.regime,
      rentCost: this.unmetered ? zeroRent : undefined,
      cliff: this.unmetered ? undefined : resolvePricingCliff(this.modelId),
      cacheWriteMultiplier: this.cacheWriteMultiplier, planUrgentWork, economicRelief,
    };
    if (this.policy) this.policy.updateConfig(config);
    else this.policy = new PolicyController(config);
  }

  get brakingMargin() {
    return this.policy.est.getBrakingMargin(this.usableWindow, POLICY_PRIORS.DEFAULT_READ_HARD_CAP);
  }

  invalidate(reason) {
    this.invalidateProjection(reason);
    this.followUp = this.lastRequest = undefined;
  }

  cancelPendingEdits() {
    this.invalidate();
    if (this.proposed?.plans) this.backoff(this.proposed.plans.map(p => p.range), "stale_boundary");
    this.proposed = undefined;
    this.receipts.clear();
  }

  // An L2 edit revokes the current projection, but the next request must
  // still be restricted to the fingerprints of the original invitation.
  invalidateProjection(reason = "stale_boundary") {
    // A queued intent already owns durable archives. Only a successful
    // handoff to reconciliation may release it without charging the range.
    if (this.intent) this.backoff(this.intent.plans.map(p => p.range), reason);
    this.grant = this.intent = undefined;
    this.noticeDelivered = false;
  }

  resetIgnores() {
    this.noticeDelivered = false;
    this.ignoreStreak = this.noticeCooldown = this.urgentCooldown = 0;
  }

  resetProgress() {
    this.idleTurns = 0;
    this.stallNotified = false;
  }

  projectedUsage(usage) {
    // A confirmed edit may reach the projection before Pi refreshes its usage snapshot.
    if (!this.usage?.pendingSavings || usage?.tokens !== this.usage.tokens) return usage;
    const projected = { ...usage, tokens: this.latest };
    if (usage.contextWindow > 0 && "percent" in usage) projected.percent = 100 * projected.tokens / usage.contextWindow;
    return projected;
  }

  underPressure(reported) {
    const usage = this.projectedUsage(reported);
    const window = this.usableWindow ?? usage?.contextWindow;
    return Number.isFinite(usage?.tokens) && usage.tokens >= resolvePressureTokens(window, resolveStartTokens(window));
  }

  trackProgress(usage, hadNotice) {
    if (hadNotice || !this.underPressure(usage)) this.resetProgress();
    else this.idleTurns = Math.min(STALL_STEPS, this.idleTurns + 1);
  }

  stalled() {
    return this.idleTurns === STALL_STEPS;
  }

  resetRejections() {
    this.resetProgress();
    this.resetIgnores();
    this.lastL3Step = this.lastL2Step = -POST_FOLD_GAP;
    this.exchangeTokens = 0;
    this.strikes = this.consecutive = this.cooldown = 0;
    this.paused = false;
    this.pauseNotified = false;
  }

  get postFoldUntil() {
    return Math.max(this.lastL3Step + POST_FOLD_GAP, this.lastL2Step + LOCAL_GAP);
  }

  get deferL2() {
    return !!this.grant || !!this.intent || this.steps < this.lastL3Step + LOCAL_GAP;
  }

  foldPaused() {
    return this.paused || this.steps < this.cooldown;
  }

  reject(reason) {
    this.strikes++;
    this.consecutive++;
    if (/shadow backup is full|unavailable session archive/i.test(reason)) {
      this.paused = true;
      this.cooldown = this.steps + 12;
    } else if (this.strikes >= 2 || this.consecutive >= 3) {
      this.paused = true;
      this.cooldown = this.steps + Math.min(32, 8 * (this.consecutive - 1));
    }
    if (this.paused) this.invalidate();
    this.log({ event: "fold_rejected", strikes: this.strikes, paused: this.paused, cooldown: this.cooldown });
  }

  onUserTurn() {
    this.userSource = undefined;
    this.prepared = undefined;
    this.invalidate();
    this.resetIgnores();
    this.strikes = 0;
    this.paused = false;
    // A cooldown spanning user turns is still the same pause.
    if (!this.foldPaused()) this.pauseNotified = false;
    this.lastRead.clear();
    this.recalledThisTurn.clear();
    this.reviewSummary = true;
    this.expireOffloads(true);
    this.policy?.onUserTurn();
  }

  onNativeCompacted() {
    this.prepared = undefined;
    this.userSource = undefined;
    this.stats.native++;
    this.persistCounters?.();
    this.failedRanges.clear();
    this.cancelPendingEdits();
    this.usage = undefined;
    this.resetRejections();
    this.policy?.resetStepBaseline();
    this.policy?.onCompacted({ kind: "native", removedTokens: 0, summaryTokens: 0, removedSummaryCount: 0 });
  }

  recordOffload(target, saved, path) {
    if (this.pending.has(target) || this.resolved.has(target)) return;
    this.stats.offloads++;
    this.stats.saved += saved;
    this.persistCounters?.();
    this.pending.set(target, { step: this.steps, file: path && basename(path), registeredAt: this.policy.registerOffload() });
    if (this.pending.size > 256) this.pending.delete(this.pending.keys().next().value);
  }

  resolveOffload(target) {
    this.resolved.set(target, this.pending.get(target));
    this.pending.delete(target);
    if (this.resolved.size > 256) this.resolved.delete(this.resolved.keys().next().value);
  }

  expireOffloads(force = false) {
    if (this.settings.preset === "experimental") return;
    for (const [key, { step }] of this.pending) {
      if (!force && this.steps - step < Math.round(this.policy.getReuseTau())) continue;
      this.resolveOffload(key);
      this.policy.onOffloadOutcome(false);
    }
  }

  recordRecall(target, source) {
    // The research presets retain their original per-read / per-turn semantics.
    this.reread(this.settings.preset === "latest" ? source : target);
  }

  reread(target) {
    if (!this.policy || !target || target === "fold:index" || this.resolved.has(target)) return;
    const trial = this.pending.get(target);
    if (trial) {
      this.resolveOffload(target);
      this.stats.reread++;
      if (this.settings.preset === "experimental") this.policy.registerReread(trial.registeredAt);
      else this.policy.onOffloadOutcome(true);
      return;
    }
    if (target.startsWith("ingress:")) return;
    if (this.settings.preset === "latest") {
      if (target === "catalog" || target.startsWith("catalog/")) return;
      // Saturate instead of evicting a source that a later page could count again.
      if (this.recalledThisTurn.has(target) || this.recalledThisTurn.size >= 256) return;
      this.recalledThisTurn.add(target);
    }
    if (this.policy.onReuseObserved(this.policy.getReuseTau(), true) !== false) this.stats.miss++;
  }

  recordUsage(message, completed = true) {
    const u = message?.usage;
    if (!u || ["aborted", "error"].includes(message.stopReason)) return;
    const cached = u.cacheRead ?? u.input_tokens_details?.cached_tokens ?? 0;
    const input = u.input_tokens ?? u.input + cached + (u.cacheWrite ?? 0);
    // A subsequent response can have exactly the same count as the last one.
    // Retain Pi's total (including trailing messages), not just the input count.
    if (completed && this.usage && (this.proposed || this.usage.pendingSavings) &&
        (u.totalTokens > 0 || (Number.isSafeInteger(input) && input > 0))) {
      this.observeHostUsage(this.usage.tokens);
    }
    if (!Number.isSafeInteger(input) || !Number.isSafeInteger(cached) || cached < 0 || input < cached) return;
    if (input >= 4096) {
      this.observedRequests++;
      this.observedCacheReads += cached;
      this.consecutiveUncachedRequests = cached > 0 ? 0 : this.consecutiveUncachedRequests + 1;
      if (this.regime === "unlisted_cloud") this.updatePolicy();
    }
    this.stats.input += input;
    this.stats.cached += cached;
    this.stats.peak = Math.max(this.stats.peak, input);
  }

  rejectAttempt(reason, anchor) {
    // queue() runs before observe(). Remove the live grant immediately so
    // a matching error result cannot be charged a second time.
    const scope = this.grant;
    this.invalidate();
    this.reject(reason);
    if (anchor && scope && !scope.retry && !this.foldPaused()) {
      this.followUp = { kind: "retry", scope: followUpScope(scope), anchor, step: this.steps + 1 };
    }
  }

  observe(message, results = [], root, entryId) {
    const failed = failedCalls(results);
    const calls = Array.isArray(message?.content) ? message.content.filter(b => b.type === "toolCall") : [];
    const contextCalls = calls.filter(c => c.name === "live_compact_context");
    const rejected = contextCalls.some(c => failed.has(c.id) && ["fold", "replace"].includes(c.arguments?.action));
    const anchor = entryId && "r" + entryId;
    // Pi can return a schema error before invoking the tool at all.
    if (this.grant && rejected) this.rejectAttempt("Invalid fold arguments", calls.length === 1 && anchor);

    this.steps++;
    if (!this.foldPaused()) this.pauseNotified = false;
    if (this.noticeDelivered && !this.intent) {
      const scope = this.grant;
      this.ignoreStreak++;
      this.noticeCooldown = this.steps + Math.min(32, 8 * 2 ** (this.ignoreStreak - 1));
      this.urgentCooldown = this.steps + URGENT_GAP;
      this.invalidate();
      // A successful solitary search may use the original invitation on
      // the next step. It never reissues the notice or renews a retry.
      const search = contextCalls[0];
      if (anchor && calls.length === 1 && search?.arguments?.action === "find" &&
          !failed.has(search.id) && scope && !scope.retry) {
        this.followUp = { kind: "search", scope: followUpScope(scope), anchor, step: this.steps };
      }
    }
    this.grant = undefined;
    this.noticeDelivered = false;
    this.expireOffloads();
    if (!Array.isArray(message?.content)) return;
    const files = new Set();
    const targets = new Set();
    for (const call of message.content) {
      if (call.type !== "toolCall" || failed.has(call.id)) continue;
      const raw = typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments);
      for (const target of readTargets(call.name, raw, root, files)) targets.add(target);
    }
    for (const target of targets) {
      // A filesystem read and the recall tool may refer to the same trial.
      const trial = [...this.pending, ...this.resolved].find(([, info]) => info.file === target);
      this.reread(trial?.[0] ?? target);
    }
    for (const path of files) {
      if (path.length > 4096) continue;
      const previous = this.lastRead.get(path);
      if (previous && previous !== this.steps) this.policy.onReuseObserved(this.steps - previous, false);
      if (this.lastRead.size >= 1024) this.lastRead.delete(this.lastRead.keys().next().value);
      this.lastRead.set(path, this.steps);
    }
  }

  backoff(ranges, reason) {
    if (!ranges?.length) return;
    for (const { key, first, count } of ranges) {
      this.failedRanges.delete(key);
      this.failedRanges.set(key, { first, count, until: this.steps + BACKOFF_STEPS });
      if (this.failedRanges.size > MAX_FAILED_RANGES) this.failedRanges.delete(this.failedRanges.keys().next().value);
    }
    this.log({ event: "fold_backoff", reason, ranges: ranges.length, until: this.steps + BACKOFF_STEPS });
  }

  blockedIds(groups, budget) {
    const blocked = new Set();
    // Check the projection before choosing the best offer. Otherwise removing
    // one failed block can bring another, previously hidden one back into view.
    const work = groups.filter(g => g.kind !== "anchor");
    for (const [key, { first, count, until }] of this.failedRanges) {
      if (this.steps >= until) {
        this.failedRanges.delete(key);
        continue;
      }
      const at = work.findIndex(g => g.id === first);
      if (at < 0 || at + count > work.length) continue;
      const range = work.slice(at, at + count);
      if (rangeKey(budget, range.map(groupFingerprint)) === key) {
        for (const g of range) blocked.add(g.id);
      }
    }
    return blocked;
  }

  // A later extension can replace our drafts. Charge only edits Pi actually projected.
  reconcile(items) {
    // A streamed steer can enter the projection without before_agent_start.
    // The first projection after a regular start only establishes the baseline.
    const user = items[lastUserIndex(items)]?.sourceId;
    if (user && this.userSource !== undefined && user !== this.userSource) this.onUserTurn();
    this.userSource = user ?? null;
    const proposed = this.proposed;
    if (!proposed) return;
    this.proposed = undefined;
    if (proposed.cuts) {
      // One source can project multiple messages. A trailing note must not hide a committed card.
      const expected = new Map(proposed.cuts.map(cut => [cut.targetId, cut.cardText]));
      const confirmed = new Set();
      for (const { sourceId, message } of items) {
        if (message.role === "toolResult" && expected.has(sourceId) &&
            textOf(message.content) === expected.get(sourceId)) confirmed.add(sourceId);
      }
      const applied = proposed.cuts.filter(cut => confirmed.has(cut.targetId));
      if (applied.length) this.onLocalPrune(applied, items, proposed.usageReflected);
      else if (proposed.turnUsage) this.trackProgress(proposed.turnUsage);
      return;
    }
    const visible = new Map(items.map(item => [item.sourceId, item.message]));
    const applied = [], missed = [];
    for (const plan of proposed.plans) {
      const [first, ...rest] = plan.ids;
      const checkpoint = visible.get(first);
      if ((plan.summary === null ? visible.has(first) : textOf(checkpoint?.content) !== plan.summary) ||
          rest.some(id => visible.has(id))) {
        if (plan.range) missed.push(plan.range);
        continue;
      }
      applied.push(plan);
      const { observation } = plan;
      // Matching text confirms the edit, but later handlers can add non-text blocks.
      observation.summaryTokens = checkpoint ? foldMessageTokens(checkpoint) : 0;
      this.policy.onSurfaceDelta(observation.summaryTokens - observation.removedTokens);
    }
    this.backoff(missed, "edit_not_applied");
    if (!applied.length) return;

    // A correction replaces the exchange itself, leaving no receipt to price.
    const correction = applied[0].correction;
    const exchange = correction ? { tokens: 0, valid: true } : projectedExchange(items, proposed);
    const gross = applied.reduce((sum, { observation }) =>
      sum + observation.removedTokens - observation.summaryTokens, 0);
    // The projection has already changed, even when the final exchange
    // invalidates the economic offer. Rebase exactly once before scoring it.
    const savedTokens = gross - exchange.tokens;
    if (this.usage && !proposed.usageReflected) this.usage.pendingSavings += savedTokens;
    this.resetRejections();
    this.lastL3Step = this.steps;
    this.exchangeTokens = exchange.tokens;
    if (!exchange.valid || (!correction && savedTokens < proposed.minimumSaving)) {
      this.backoff(applied.map(p => p.range).filter(Boolean), exchange.valid ? "exchange_cost" : "stale_boundary");
      return;
    }
    if (correction) {
      this.log({ event: "correction", target: applied[0].target });
      return;
    }
    for (const plan of applied) {
      const { observation } = plan;
      this.stats.folds++;
      this.policy.onCompacted(observation);
      this.log({ event: "stage_fold", target: plan.target, ...observation });
    }
    this.stats.foldCalls++;
    this.stats.saved += savedTokens;
    this.persistCounters?.();
    if (applied.length === proposed.plans.length) {
      this.receipts.set(proposed.exchangeIds[0], proposed.callId);
    }
  }

  onLocalPrune(cuts, items, usageReflected = false) {
    this.resetProgress();
    this.invalidateProjection();
    const inv = inventoryContext(groupsOf(items));
    const latestUser = lastUserIndex(items);
    const savings = { active: 0, done: 0 };
    for (const cut of cuts) {
      const index = items.findIndex(item => item.sourceId === cut.targetId);
      savings[index < latestUser ? "done" : "active"] += cut.tokens - cut.cardTokens;
    }
    const savedTokens = savings.done + savings.active;
    const delta = -savedTokens;
    if (this.usage && !usageReflected) this.usage.pendingSavings += savedTokens;
    this.lastL2Step = this.steps;
    this.stats.cuts += cuts.length;
    this.stats.saved += savedTokens;
    this.persistCounters?.();
    this.policy.onSurfaceDelta(delta);
    if (savings.done) this.policy.onLocalWorkPruned("done", inv.completedTokens, savings.done);
    if (savings.active) this.policy.onLocalWorkPruned("active", inv.activeTotalTokens, savings.active);
    this.log({ event: "local_prune", delta, ...savings });
  }

  notice(items) {
    if (!this.settings.stageFold || this.foldPaused()) return;
    if (this.intent || this.followUp?.step > this.steps) return;
    const groups = groupsOf(items, this.log);
    const key = prefixKey(groups);
    // configure() refreshes pressure and peak usage independently. A second
    // callback cannot create another economic step or replace a scoped offer.
    if (this.lastRequest?.step === this.steps) {
      if (this.lastRequest.key !== key) {
        this.grant = undefined;
        this.noticeDelivered = false;
      }
      return this.noticeDelivered ? this.grant?.notice : undefined;
    }
    const follow = this.followUp;
    this.invalidate();
    this.lastRequest = { step: this.steps, key };
    const measured = groups.reduce((sum, g) => sum + g.tokens, 0);
    const quiet = this.steps < this.noticeCooldown;
    const postCompaction = this.steps < this.postFoldUntil;
    const allowUrgent = this.steps >= this.urgentCooldown;
    const afterFold = this.steps < this.lastL3Step + POST_FOLD_GAP;
    const minimumRelief = afterFold ? this.exchangeTokens + MIN_URGENT_RELIEF : 0;
    // Reuse range costs only within this projection. The final grant can still
    // shrink after failed ranges or the prior invitation restrict its scope.
    const economicMemo = { runs: new Map(), views: new Map() };
    const decision = this.policy.decide(groups, Math.max(measured, this.latest), {
      quiet, postCompaction, allowUrgent, minimumRelief, deferNotice: true, economicMemo,
    });
    if (postCompaction && !decision.urgent) return;
    if (this.unmetered && !decision.urgent && !follow) return;
    const anchor = groups.at(-1);
    if (follow && (follow.step !== this.steps || follow.anchor !== anchor?.id || !anchor.complete || !anchor.maintenance)) return;
    if (!follow && (!allowUrgent || (quiet && !decision.urgent))) return;

    const prior = follow?.scope;
    const revision = prior ? prior.revisionOnly :
      (decision.shouldNotify || this.reviewSummary) && !decision.authorizedSummaryIds.length && !decision.urgent;
    if (this.settings.preset === "experimental" && revision) {
      const ids = decision.inventory.summaryNodes.slice(-8).map(g => g.id);
      if (ids.length) {
        decision.revisionOnly = true;
        decision.authorizedSummaryIds = ids;
        decision.authorizedIds = [...ids, ...(decision.shouldNotify || prior ? decision.authorizedWorkIds : [])];
        decision.shouldNotify = true;
      }
    }
    this.reviewSummary = false;
    if (!follow && !decision.shouldNotify) return;
    const budget = [this.route, this.settings.preset];
    let scope = decision;
    if (this.failedRanges.size) {
      const blocked = this.blockedIds(groups, budget);
      scope = { ...decision, authorizedIds: decision.authorizedIds.filter(id => !blocked.has(id)) };
    }
    const grant = makeGrant(groups, scope, this.tier, prior, this.log, this.policy.est,
      economicMemo.runs.size ? economicMemo : undefined);
    if (!grant) return;
    // Only a meaningful reduction in the *visible* ranges may interrupt
    // post-fold pacing. Budget for both a checkpoint and the next exchange.
    const bypass = afterFold && (decision.urgent || prior?.bypass);
    if (bypass && grant.relief < minimumRelief) return;
    this.grant = { ...grant, key, budget, bypass, retry: follow?.kind === "retry" };
    this.noticeDelivered = follow?.kind !== "search";
    if (this.noticeDelivered) {
      this.resetProgress();
      this.policy.onNoticeDelivered(decision, grant.decision);
      return grant.notice;
    }
  }

  queue(callId, changes, items, state) {
    // A new fold attempt supersedes the previous receipt even if it fails.
    this.receipts.clear();
    if (this.foldPaused()) throw Error(PAUSED);
    const groups = groupsOf(items);
    let validating = false;
    try {
      const active = soloCall(groups, callId);
      if (this.intent || !this.grant || this.grant.key !== prefixKey(groups.slice(0, -1))) {
        throw Error("No current fold notice (grant expired, already used, or paused for this turn; wait for a new <live_compact_notice> and continue the task normally).");
      }
      const { bypass } = this.grant;
      validating = true;
      const plans = planFold(groups, this.grant, changes);
      for (const plan of plans) plan.range = attemptedRange(this.grant, plan.groupIds);
      const receipt = { queued: plans.map(plan => plan.target), boundary: "turn_end" };
      // Corrections append a fact while keeping the original checkpoint.
      const saved = plans.reduce((n, p) => n + (p.correction ? 0 : p.observation.removedTokens)
        - p.observation.summaryTokens, 0);
      // Explicit experimental revisions may grow a checkpoint. They cannot
      // waive the urgent bypass minimum or subsidize an ordinary fold.
      const revision = !bypass && plans.every(p => p.correction || p.override);
      const minimumSaving = bypass ? MIN_URGENT_RELIEF : Math.max(1, this.grant.minimumSaving ?? 0);
      const exchangeBudget = revision ? undefined : saved - minimumSaving;
      const exchangeTokens = active.tokens + estimateTokens(JSON.stringify(receipt));
      const netAfterExchange = saved - exchangeTokens;
      if (!revision && netAfterExchange < minimumSaving) {
        const deficit = minimumSaving - netAfterExchange;
        this.backoff(plans.map(p => p.range), "exchange_cost");
        throw Error(`Insufficient net saving after maintenance exchange: gross saving ${saved} tok - call+receipt ${exchangeTokens} tok = ` +
          `${netAfterExchange} tok < required ${minimumSaving} tok; shorten summary text by >= ${deficit} tok (or fold a larger listed entry).`);
      }
      validating = false;
      archivePlans(plans, state);
      this.intent = { callId, active: active.id, plans, key: this.grant.key, exchangeBudget, minimumSaving };
      this.grant = undefined;
      return receipt;
    } catch (error) {
      if (error.unprofitable) this.backoff([attemptedRange(this.grant, error.unprofitable)], "summary_cost");
      this.rejectAttempt(error.message, error.message !== "Fold must be called alone" && groups.at(-1)?.id);
      if (!validating || error.message === "No current fold notice") throw error;
      let trailer;
      if (this.foldPaused()) {
        trailer = " (0 retries left; stage fold is now paused for this turn—continue the task normally.)";
      } else if (this.followUp?.kind !== "retry") {
        trailer = " (0 retries left for this notice; wait for the next notice and continue the task normally.)";
      } else if (error.unprofitable || /maintenance exchange/i.test(error.message)) {
        trailer = ` (1 retry left on other listed entries; this range is backed off for ${BACKOFF_STEPS} steps.)`;
      } else {
        trailer = " (1 retry left on next step; a second rejection pauses stage fold for this turn.)";
      }
      // Keep the copyable legal block hint last.
      error.message = error.message.replace(/( Largest legal block: .*)?$/, trailer + "$1");
      throw error;
    }
  }

  commit(event, items, state) {
    try {
      return this.commitIntent(this.intent, event, items, state);
    } finally {
      this.invalidate();
    }
  }

  commitIntent(intent, event, items, state) {
    const groups = groupsOf(items);
    const active = soloCall(groups, intent.callId, true);
    if (intent.active !== active.id || event.messageEntryId !== active.ids[0] ||
        event.toolResultEntryIds.length !== 1 || event.toolResultEntryIds[0] !== active.ids[1] ||
        event.outcome !== "completed" || intent.key !== prefixKey(groups.slice(0, -1)) ||
        event.entries.some(e => e.type === "compaction" || e.type === "custom_message" || intent.plans.some(p => p.ids.includes(e.targetId)))) {
      throw Error("Stale stage boundary");
    }
    // Another extension may have expanded the tool result after queue().
    if (intent.exchangeBudget !== undefined && active.tokens > intent.exchangeBudget) {
      this.invalidate("exchange_cost");
      this.reject("Insufficient net saving after maintenance exchange");
      return;
    }
    try {
      if (!state.releaseShadow || !intent.plans.every(p => verifyFold(p.target, p.checksum, state.sessionId, state.shadowPath))) {
        throw Error("Unavailable session archive");
      }
    } catch {
      this.reject("Unavailable session archive");
      return;
    }
    // The completed, solitary tool exchange anchors the correction at the tail.
    // Never change its source summary or leave an orphaned result on the wire.
    const correction = intent.plans[0];
    if (correction.correction) {
      if (event.entries.some(e => active.ids.includes(e.targetId))) throw Error("Stale correction anchor");
      correction.ids = active.ids;
      correction.groupIds = [active.id];
      Object.assign(correction.observation, {
        kind: "append", pool: "active", removedTokens: active.tokens, removedSummaryTokens: 0, removedSummaryCount: 0,
      });
    }
    const output = event.message?.usage?.output;
    if (output > 0) {
      const total = intent.plans.reduce((sum, p) => sum + p.observation.summaryTokens, 0);
      for (const { observation } of intent.plans) {
        if (!observation.summaryTokens) continue;
        observation.compactionOutputTokens = Math.max(1, Math.round(output * observation.summaryTokens / total));
      }
    }
    const entries = [...event.entries, ...foldDrafts(intent.plans, groups)];
    this.proposed = { plans: intent.plans, callId: intent.callId, exchangeIds: active.ids, minimumSaving: intent.minimumSaving };
    this.intent = undefined;
    return { entries };
  }
}
