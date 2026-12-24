// Adapted from the Penro Loop integration in DSH Live Compact.
// Apache-2.0 portions by Xiangjin Xie. See NOTICE and LICENSE-PENRO.
import { verifyFold } from "./shadow.mjs";
import { inventoryContext, PolicyController, resolveModelConservatism, resolvePriceRates, resolvePricingCliff } from "./penro-policy.js";
import { activeUser, archivePlans, foldDrafts, groupsOf, makeGrant, planFold, prefixKey, soloCall } from "./penro-fold.js";
import { textOf } from "./plan.mjs";

export const PAUSED = "Stage fold paused after repeated rejections; do not retry fold—continue the task normally (automatic compaction remains active)";

export class PenroSessionController {
  steps = 0;
  pending = new Map();
  lastRead = new Map();
  latest = 0;

  constructor(settings, log) {
    this.settings = settings;
    this.log = log;
    this.resetRejections();
  }

  configure(ctx) {
    const { id, provider, api, cost, maxTokens, contextWindow } = ctx.model ?? {};
    const usage = ctx.getContextUsage?.();
    const window = usage?.contextWindow || contextWindow || 200000;
    const route = JSON.stringify([provider, api, id, window]);
    if (route !== this.route) this.invalidate();
    this.route = route;
    if (Number.isFinite(usage?.tokens)) this.latest = usage.tokens;
    const reserve = maxTokens > 0 && maxTokens < window / 2 ? maxTokens : Math.min(16384, Math.floor(window * 0.15));
    this.rates = resolvePriceRates(id, undefined, cost);
    this.tier = resolveModelConservatism(id, this.settings.foldConservatism);
    const ratio = cost?.cacheWrite / cost?.input;
    this.cacheWriteMultiplier = Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
    const config = {
      ...this.tier, preset: "latest", usableWindow: window - reserve, rates: this.rates,
      cliff: resolvePricingCliff(id), cacheWriteMultiplier: this.cacheWriteMultiplier,
    };
    if (this.policy) this.policy.updateConfig(config);
    else this.policy = new PolicyController(config);
    return this;
  }

  invalidate() {
    this.grant = this.intent = this.lastRequest = undefined;
  }

  resetRejections() {
    this.strikes = this.consecutive = this.cooldown = 0;
    this.paused = false;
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
      if (this.consecutive >= 3) this.cooldown = this.steps + Math.min(32, 8 * (this.consecutive - 1));
    }
    if (this.paused) this.invalidate();
    this.log({ event: "fold_rejected", strikes: this.strikes, paused: this.paused, cooldown: this.cooldown });
  }

  onUserTurn() {
    this.invalidate();
    this.strikes = 0;
    this.paused = false;
    this.lastRead.clear();
    this.expireOffloads(true);
    this.policy?.onUserTurn();
  }

  onNativeCompacted() {
    this.invalidate();
    this.proposed = undefined;
    this.latest = 0;
    this.resetRejections();
    this.policy?.resetStepBaseline();
    this.policy?.onCompacted({ kind: "native", removedTokens: 0, summaryTokens: 0, removedSummaryCount: 0 });
  }

  expireOffloads(force = false) {
    for (const [key, step] of this.pending) {
      if (!force && this.steps - step < this.policy.getReuseTau()) continue;
      this.pending.delete(key);
      this.policy.onOffloadOutcome(false);
    }
  }

  reread(target) {
    if (!this.policy || target === "fold:index") return;
    if (this.pending.delete(target)) this.policy.onOffloadOutcome(true);
    else this.policy.onReuseObserved(this.policy.getReuseTau(), true);
  }

  observe(message) {
    this.steps++;
    this.expireOffloads();
    if (!Array.isArray(message?.content)) return;
    for (const call of message.content) {
      const path = call.type === "toolCall" && (call.arguments?.path ?? call.arguments?.file_path);
      if (typeof path !== "string" || path.length > 4096) continue;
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
    const visible = new Map(items.map(item => [item.sourceId, textOf(item.message.content)]));
    if (proposed.cuts) {
      const applied = proposed.cuts.filter(cut => visible.get(cut.targetId) === cut.cardText);
      if (applied.length) this.onLocalPrune(applied, items);
      return;
    }
    for (const plan of proposed.plans) {
      if (visible.get(plan.ids[0]) !== plan.summary || plan.ids.slice(1).some(id => visible.has(id))) continue;
      const observation = plan.observation;
      this.policy.onCompacted(observation);
      this.policy.onSurfaceDelta(observation.summaryTokens - observation.removedTokens);
      this.resetRejections();
      this.log({ event: "stage_fold", target: plan.target, ...observation });
    }
  }

  onLocalPrune(cuts, items) {
    this.invalidate();
    const inv = inventoryContext(groupsOf(items));
    const latestUser = items.findLastIndex(item => item.message.role === "user");
    const savings = { active: 0, done: 0 };
    for (const cut of cuts) {
      const index = items.findIndex(item => item.sourceId === cut.targetId);
      savings[index < latestUser ? "done" : "active"] += cut.tokens - cut.cardTokens;
    }
    const delta = -savings.done - savings.active;
    this.policy.onSurfaceDelta(delta);
    if (savings.done) this.policy.onLocalWorkPruned("done", inv.completedTokens, savings.done);
    if (savings.active) this.policy.onLocalWorkPruned("active", inv.activeTotalTokens, savings.active);
    this.log({ event: "local_prune", delta, ...savings });
  }

  notice(items) {
    if (!this.settings.stageFold || this.foldPaused()) return;
    const groups = groupsOf(items);
    const prior = this.grant;
    const request = [this.steps, this.latest, groups.length, groups.at(-1)?.id, activeUser(groups)].join(":");
    if (this.lastRequest === request) {
      if (!prior || prior.key === prefixKey(groups)) return prior?.notice;
      this.invalidate();
      return;
    }
    this.invalidate();
    this.lastRequest = request;
    const measured = groups.reduce((sum, g) => sum + g.tokens, 0);
    const decision = this.policy.decide(groups, Math.max(measured, this.latest));
    const retry = prior?.retryStep && prior.retryStep === groups.at(-1)?.id;
    if (retry ? prior.retry : !decision.shouldNotify) return;
    const grant = makeGrant(groups, decision, this.tier, retry ? prior : undefined);
    if (!grant) return;
    this.grant = { ...grant, key: prefixKey(groups) };
    return grant.notice;
  }

  queue(callId, changes, items, state) {
    if (this.foldPaused()) throw Error(PAUSED);
    const groups = groupsOf(items);
    try {
      const active = soloCall(groups, callId);
      if (this.intent || !this.grant || this.grant.key !== prefixKey(groups.slice(0, -1))) throw Error("No current fold notice");
      const plans = planFold(groups, this.grant, changes);
      archivePlans(plans, state);
      this.intent = { callId, active: active.id, plans, key: this.grant.key };
      this.grant = undefined;
      return { queued: plans.map(plan => plan.target), boundary: "turn_end" };
    } catch (error) {
      if (error.message === "Fold must be called alone") this.invalidate();
      else if (this.grant) this.grant.retryStep = groups.at(-1)?.id;
      this.reject(error.message);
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
    try {
      if (!state.releaseShadow || !intent.plans.every(p => verifyFold(p.target, p.checksum, state.sessionId, state.shadowPath))) {
        throw Error("Unavailable session archive");
      }
    } catch {
      this.reject("Unavailable session archive");
      return;
    }
    const output = event.message?.usage?.output;
    if (output > 0) {
      const total = intent.plans.reduce((sum, p) => sum + p.observation.summaryTokens, 0);
      for (const { observation } of intent.plans) {
        observation.compactionOutputTokens = Math.max(1, Math.round(output * observation.summaryTokens / total));
      }
    }
    this.proposed = { plans: intent.plans };
    return { entries: [...event.entries, ...foldDrafts(intent.plans)] };
  }
}
