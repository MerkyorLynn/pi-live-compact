// Adapted from the Penro Loop integration in DSH Live Compact.
// Apache-2.0 portions by Xiangjin Xie. See NOTICE and LICENSE-PENRO.
import { basename } from "node:path";
import { failedCalls, readTargets } from "./penro-read-targets.js";
import { compactionRoom, reserveTokens } from "./pi-compaction.js";
import { resolvePreset } from "./penro-presets.js";
import { verifyFold } from "./shadow.mjs";
import { inventoryContext, PolicyController, resolveModelConservatism, resolvePriceRates, resolvePricingCliff } from "./penro-policy.js";
import { archivePlans, foldDrafts, groupsOf, makeGrant, planFold, planUrgentWork, prefixKey, soloCall } from "./penro-fold.js";
import { estimateTokens, textOf } from "./plan.mjs";

export const PAUSED = "Stage fold paused after repeated rejections. Do not retry fold. Continue the task normally.";
const URGENT_GAP = 4;
const POST_FOLD_GAP = 8;
const MIN_URGENT_RELIEF = 256;

// Capture only immutable identifiers and restrictions. The live grant is
// revoked at turn_end, before any pending projection edits are applied.
function followUpScope({ user, revisionOnly, bypass, spans, blocks }) {
  return { user, revisionOnly, bypass, spans: new Map(spans), blocks: new Map(blocks) };
}

export class PenroSessionController {
  steps = 0;
  pending = new Map();
  resolved = new Map();
  recalledThisTurn = new Set();
  receipts = new Set();
  stats = { peak: 0, saved: 0, input: 0, cached: 0, cuts: 0, folds: 0, native: 0, offloads: 0, miss: 0, reread: 0 };
  lastRead = new Map();
  latest = 0;

  constructor(settings, log) {
    this.settings = { ...settings, preset: resolvePreset(settings.preset) };
    this.log = log;
    this.resetRejections();
  }

  setPreset(value) {
    const preset = resolvePreset(value);
    if (preset === this.settings.preset) return;
    this.settings.preset = preset;
    this.invalidate();
    this.policy = this.proposed = undefined;
    this.steps = 0;
    this.resetRejections();
    this.pending.clear();
    this.resolved.clear();
    this.receipts.clear();
    this.lastRead.clear();
    this.recalledThisTurn.clear();
  }

  configure(ctx, piSettings = ctx.settings) {
    const { id, provider, api, cost, contextWindow } = ctx.model ?? {};
    const usage = ctx.getContextUsage?.();
    const window = usage?.contextWindow || contextWindow || 200000;
    this.window = window;
    this.room = compactionRoom(ctx.model, piSettings, usage);
    const reserve = reserveTokens(ctx.model, piSettings);
    this.reserve = reserve;
    const route = JSON.stringify([provider, api, id, window, reserve]);
    if (route !== this.route) this.invalidate();
    this.route = route;
    if (Number.isSafeInteger(usage?.tokens) && usage.tokens >= 0) this.latest = usage.tokens;
    this.stats.peak = Math.max(this.stats.peak, this.latest);
    this.rates = resolvePriceRates(id, undefined, cost);
    const { preset, foldConservatism, activeWorkHysteresis } = this.settings;
    this.tier = { preset, ...resolveModelConservatism(id, foldConservatism, preset, activeWorkHysteresis) };
    const ratio = cost?.cacheWrite / cost?.input;
    this.cacheWriteMultiplier = Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
    const config = {
      ...this.tier, usableWindow: Math.max(1, window - reserve), rates: this.rates,
      cliff: resolvePricingCliff(id), cacheWriteMultiplier: this.cacheWriteMultiplier, planUrgentWork,
    };
    if (this.policy) this.policy.updateConfig(config);
    else this.policy = new PolicyController(config);
    return this;
  }

  invalidate() {
    this.followUp = this.lastRequest = undefined;
    this.invalidateProjection();
  }

  // An L2 edit revokes the current projection, but the next request must
  // still be restricted to the fingerprints of the original invitation.
  invalidateProjection() {
    this.grant = this.intent = undefined;
    this.noticeDelivered = false;
  }

  resetIgnores() {
    this.noticeDelivered = false;
    this.ignoreStreak = this.noticeCooldown = this.urgentCooldown = 0;
  }

  resetRejections() {
    this.resetIgnores();
    this.postFoldUntil = 0;
    this.exchangeTokens = 0;
    this.strikes = this.consecutive = this.cooldown = 0;
    this.paused = false;
    this.pauseNotified = false;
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
    this.stats.native++;
    this.receipts.clear();
    this.invalidate();
    this.proposed = undefined;
    this.latest = 0;
    this.resetRejections();
    this.policy?.resetStepBaseline();
    this.policy?.onCompacted({ kind: "native", removedTokens: 0, summaryTokens: 0, removedSummaryCount: 0 });
  }

  recordOffload(target, saved, path) {
    if (this.pending.has(target) || this.resolved.has(target)) return;
    this.stats.offloads++;
    this.stats.saved += saved;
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

  recordUsage(message) {
    const u = message?.usage;
    if (!u || ["aborted", "error"].includes(message.stopReason)) return;
    const cached = u.cacheRead ?? u.input_tokens_details?.cached_tokens ?? 0;
    const input = u.input_tokens ?? u.input + cached + (u.cacheWrite ?? 0);
    if (!Number.isSafeInteger(input) || input < cached) return;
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

  // A later extension can replace our drafts. Charge only edits Pi actually projected.
  reconcile(items) {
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
      if (applied.length) this.onLocalPrune(applied, items);
      return;
    }
    const visible = new Map(items.map(item => [item.sourceId, textOf(item.message.content)]));
    let appliedCount = 0, saved = 0;
    for (const plan of proposed.plans) {
      const [first, ...rest] = plan.ids;
      if (plan.summary === null ? visible.has(first) : visible.get(first) !== plan.summary) continue;
      if (rest.some(id => visible.has(id))) continue;
      const observation = plan.observation;
      this.policy.onSurfaceDelta(observation.summaryTokens - observation.removedTokens);
      this.resetRejections();
      this.postFoldUntil = this.steps + POST_FOLD_GAP;
      this.exchangeTokens = proposed.exchangeTokens ?? 0;
      if (plan.correction) {
        this.log({ event: "correction", target: plan.target });
        continue;
      }
      appliedCount++;
      this.stats.folds++;
      saved += observation.removedTokens - observation.summaryTokens;
      this.policy.onCompacted(observation);
      this.log({ event: "stage_fold", target: plan.target, ...observation });
    }
    this.stats.saved += Math.max(0, saved);
    if (saved > (proposed.exchangeTokens ?? 0) && appliedCount === proposed.plans.length) {
      this.receipts.clear();
      this.receipts.add(proposed.callId);
    }
  }

  onLocalPrune(cuts, items) {
    this.invalidateProjection();
    const inv = inventoryContext(groupsOf(items));
    const latestUser = items.findLastIndex(item => item.message.role === "user");
    const savings = { active: 0, done: 0 };
    for (const cut of cuts) {
      const index = items.findIndex(item => item.sourceId === cut.targetId);
      savings[index < latestUser ? "done" : "active"] += cut.tokens - cut.cardTokens;
    }
    const delta = -savings.done - savings.active;
    this.stats.cuts += cuts.length;
    this.stats.saved -= delta;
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
    const quiet = this.steps < Math.max(this.noticeCooldown, this.postFoldUntil);
    const allowUrgent = this.steps >= this.urgentCooldown;
    const minimumRelief = this.steps < this.postFoldUntil ? this.exchangeTokens + MIN_URGENT_RELIEF : 0;
    const decision = this.policy.decide(groups, Math.max(measured, this.latest), {
      quiet, allowUrgent, minimumRelief, deferNotice: true,
    });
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
    const grant = makeGrant(groups, decision, this.tier, prior, this.log, this.policy.est);
    if (!grant) return;
    // Only a meaningful reduction in the *visible* ranges may interrupt
    // post-fold pacing. Budget for both a checkpoint and the next exchange.
    const bypass = this.steps < this.postFoldUntil && (decision.urgent || prior?.bypass);
    if (bypass && grant.relief < minimumRelief) return;
    this.grant = { ...grant, key, bypass, retry: follow?.kind === "retry" };
    this.noticeDelivered = follow?.kind !== "search";
    if (this.noticeDelivered) {
      this.policy.onNoticeDelivered(decision);
      return grant.notice;
    }
  }

  queue(callId, changes, items, state) {
    if (this.foldPaused()) throw Error(PAUSED);
    const groups = groupsOf(items);
    try {
      const active = soloCall(groups, callId);
      if (this.intent || !this.grant || this.grant.key !== prefixKey(groups.slice(0, -1))) throw Error("No current fold notice");
      const plans = planFold(groups, this.grant, changes);
      const receipt = { queued: plans.map(plan => plan.target), boundary: "turn_end" };
      // Corrections append a fact while keeping the original checkpoint.
      const saved = plans.reduce((n, p) => n + (p.correction ? 0 : p.observation.removedTokens)
        - p.observation.summaryTokens, 0);
      const exchangeBudget = this.grant.bypass ? saved - MIN_URGENT_RELIEF : Infinity;
      if (active.tokens + estimateTokens(JSON.stringify(receipt)) > exchangeBudget) {
        throw Error("Insufficient net saving after maintenance exchange");
      }
      archivePlans(plans, state);
      this.intent = { callId, active: active.id, plans, key: this.grant.key, exchangeBudget };
      this.grant = undefined;
      return receipt;
    } catch (error) {
      this.rejectAttempt(error.message, error.message !== "Fold must be called alone" && groups.at(-1)?.id);
      throw error;
    }
  }

  commit(event, items, state) {
    const intent = this.intent;
    this.invalidate();
    const groups = groupsOf(items);
    const active = soloCall(groups, intent.callId, true);
    if (intent.active !== active.id || event.messageEntryId !== active.ids[0] ||
        event.toolResultEntryIds.length !== 1 || event.toolResultEntryIds[0] !== active.ids[1] ||
        event.outcome !== "completed" || intent.key !== prefixKey(groups.slice(0, -1)) ||
        event.entries.some(e => e.type === "compaction" || intent.plans.some(p => p.ids.includes(e.targetId)))) {
      throw Error("Stale stage boundary");
    }
    // Another extension may have expanded the tool result after queue().
    if (active.tokens > intent.exchangeBudget) {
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
    const drafts = foldDrafts(intent.plans, groups);
    this.proposed = { plans: intent.plans, callId: intent.callId, exchangeTokens: active.tokens };
    return { entries: [...event.entries, ...drafts] };
  }
}
