// Derived from Penro Loop v1.2.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for DSH Live Compact.
/**
 * Penro Loop paper-v1 Unified Expected-Value Context Policy Core (Low-Coupling 3-Layer Module)
 *
 * - Layer 1 (`inventoryContext`): pure objective topology partition, zero thresholds or estimators.
 * - Layer 2 (`PolicyController`): pure expected-value economics + physical safety valve, delegating
 *   all online adaptation and [min, max] bounds to `SessionEstimators` (`./penro-estimators.js`).
 * - Layer 3 (`renderDecisionNotice`, `validateDeletionBoundary`): pure obedient view & multi-span guard.
 */

import { POLICY_PRIORS, SessionEstimators } from "./penro-estimators.js";
export { POLICY_PRIORS, SessionEstimators } from "./penro-estimators.js";

import { resolveDefaultLambda, DEFAULT_ACTIVE_WORK_HYSTERESIS, policySettings } from "./penro-presets.js";
import { resolveBillingRegime, resolvePriceRates } from "./penro-rates.js";

// Public cost helpers can also receive a raw host tuple outside a Pi session.
function accountingRates(rates) {
  if (rates[1] > 0) return rates;
  const [input, cacheRead, output] = rates;
  return resolvePriceRates(undefined, undefined, { input, cacheRead, output });
}

/** [Exact Price Accounting] Cache-equivalent cost of 1 compaction turn + suffix KV cache rewrite. */
export function computeFixedCompactionCost(
  rates,
  cacheWriteMultiplier,
  inputAfter,
  compactOutputTokens,
  suffixRewriteTokens,
) {
  const [rIn, rC, rOut] = accountingRates(rates);
  const kOut = rOut / rC;
  const kRewrite = Math.max(0, (rIn * cacheWriteMultiplier - rC) / rC);
  return Math.max(
    1,
    Math.round(Math.max(0, inputAfter) + kOut * compactOutputTokens + kRewrite * suffixRewriteTokens),
  );
}

/** [Exact Price Accounting] Cache-equivalent cost of 1 re-read round trip (plus reloading itemTokens). */
export function computeReworkCost(rates, cacheWriteMultiplier, latestTokens, itemTokens = 0) {
  const [rIn, rC, rOut] = accountingRates(rates);
  const kOut = rOut / rC;
  const kIn = (rIn * cacheWriteMultiplier) / rC;
  const kRewrite = Math.max(0, kIn - 1);
  return Math.max(
    1,
    Math.round(
      Math.max(0, latestTokens) +
        kOut * POLICY_PRIORS.ROUNDTRIP_OUT_TOKENS +
        kRewrite * POLICY_PRIORS.ROUNDTRIP_IN_TOKENS +
        kIn * Math.max(0, itemTokens),
    ),
  );
}

export function measuredPreviewFloorBase(actualPreviewTokens, contentPreviewTokens) {
  return contentPreviewTokens !== undefined
    ? Math.max(actualPreviewTokens, contentPreviewTokens + POLICY_PRIORS.PREVIEW_METADATA_FLOOR_TOKENS)
    : actualPreviewTokens;
}

/** [Exact Price Accounting] Optimal bash ingress offload threshold with exact carryFactor = rIn*cw/rC + carryCalls. */
export function shouldOffloadMeasuredIngress(
  rates,
  cacheWriteMultiplier,
  latestTokens,
  carryCalls,
  totalTokens,
  actualPreviewTokens,
  qOffload,
  readHardCap,
  contentPreviewTokens,
) {
  const D = totalTokens - actualPreviewTokens;
  if (D <= 0) return false;
  const floorBase = measuredPreviewFloorBase(actualPreviewTokens, contentPreviewTokens);
  if (totalTokens < 2 * floorBase) return false;
  const kRt = computeReworkCost(rates, cacheWriteMultiplier, latestTokens, Math.min(totalTokens, readHardCap));
  const [rIn, rC] = accountingRates(rates);
  const carryFactor = (rIn * cacheWriteMultiplier) / rC + Math.max(0, carryCalls);
  return D * carryFactor > Math.max(0, Math.min(1, qOffload)) * kRt;
}

export function computeBashIngressThreshold(
  rates,
  cacheWriteMultiplier,
  latestTokens,
  carryCalls,
  previewTokens,
  qOffload = POLICY_PRIORS.INIT_OFFLOAD_ALPHA /
    (POLICY_PRIORS.INIT_OFFLOAD_ALPHA + POLICY_PRIORS.INIT_OFFLOAD_BETA),
  readHardCap = POLICY_PRIORS.DEFAULT_READ_HARD_CAP,
) {
  const [rIn, rC] = accountingRates(rates);
  const kRt = computeReworkCost(
    rates,
    cacheWriteMultiplier,
    latestTokens,
    POLICY_PRIORS.DEFAULT_RELOAD_SLICE_TOKENS,
  );
  const carryFactor = (rIn * cacheWriteMultiplier) / rC + Math.max(0, carryCalls);
  if (carryFactor <= 0) return readHardCap;
  const raw = previewTokens + (Math.max(0, Math.min(1, qOffload)) * kRt) / carryFactor;
  return Math.min(readHardCap, Math.max(2 * previewTokens, Math.round(raw)));
}

// ============================================================================
// LAYER 1: PURE OBJECTIVE INVENTORY (zero thresholds, zero tail cutoffs)
// ============================================================================

// Pi edits a whole source entry. A tool result can share its source with
// another projected group even when the two group IDs differ. Independently
// selectable groups must never claim the same source.
export function safeFoldGroups(groups, eligible) {
  const protectedSources = new Set(), seen = new Set(), candidates = [];
  for (const group of groups) {
    const allowed = group.complete && !group.maintenance && (group.kind === "work" || group.kind === "summary") &&
      group.archivable !== false && eligible(group);
    if (allowed) candidates.push(group);
    for (const id of group.ids ?? [group.id]) {
      if (!allowed || seen.has(id)) protectedSources.add(id);
      seen.add(id);
    }
  }
  return new Set(candidates.filter(g => !(g.ids ?? [g.id]).some(id => protectedSources.has(id))));
}

export function inventoryContext(nodes) {
  // groupsOf classifies only genuine requests as user nodes. Anchors stay in the suffix cost.
  const activeUserIdx = nodes.findLastIndex(n => n.kind === "user");

  const completedNodes = [];
  const activeWorkNodes = [];
  const summaryNodes = [];
  let firstSummaryIdx = -1;
  let firstCompletedIdx = -1;

  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (!n.complete) continue;
    if (n.kind === "summary") {
      if (n.archivable === false) continue;
      summaryNodes.push(n);
      if (firstSummaryIdx < 0) firstSummaryIdx = i;
    } else if (n.kind === "work" && !n.maintenance) {
      if (activeUserIdx >= 0 && i < activeUserIdx) {
        if (n.archivable === false) continue;
        completedNodes.push(n);
        if (firstCompletedIdx < 0) firstCompletedIdx = i;
      } else {
        // Even work too large to archive occupies a step in the active timeline.
        activeWorkNodes.push(n);
      }
    }
  }

  let postSummarySuffixTokens = 0;
  if (firstSummaryIdx >= 0) {
    for (let i = firstSummaryIdx + 1; i < nodes.length; i++) {
      if (nodes[i].kind !== "summary" || nodes[i].archivable === false) postSummarySuffixTokens += nodes[i].tokens;
    }
  }

  // Kept non-work tokens (prior/active users, receipts, summaries) sitting after completedNodes[0]
  let postDoneNonWorkTokens = 0;
  const startNonWork = firstCompletedIdx >= 0 ? firstCompletedIdx + 1 : Math.max(0, activeUserIdx);
  for (let i = startNonWork; i < nodes.length; i++) {
    // Active work, including oversized groups, is already in activeTotalTokens.
    if (nodes[i].kind !== "work" || nodes[i].maintenance ||
        (i < activeUserIdx && nodes[i].archivable === false)) postDoneNonWorkTokens += nodes[i].tokens;
  }

  return {
    completedNodes,
    activeWorkNodes,
    summaryNodes,
    completedTokens: completedNodes.reduce((s, n) => s + n.tokens, 0),
    activeTotalTokens: activeWorkNodes.reduce((s, n) => s + n.tokens, 0),
    summaryTokens: summaryNodes.reduce((s, n) => s + n.tokens, 0),
    summaryCount: summaryNodes.length,
    postDoneNonWorkTokens,
    postSummarySuffixTokens,
  };
}

// ============================================================================
// LAYER 2: UNIFIED EXPECTED-VALUE DECISION CORE
// ============================================================================

export function economicOccupancyFloor(usableWindow) {
  return Math.min(Math.floor(0.45 * usableWindow), Math.min(96000, 16000 + Math.floor(0.08 * usableWindow)));
}

export function minEconomicRelief(usableWindow) {
  return Math.min(Math.floor(0.20 * usableWindow), Math.max(12000, Math.min(32000, Math.floor(0.04 * usableWindow))));
}

export const MAX_ECON_FOLD_CHANGES = 4;

const unmetered = cfg => cfg.billingMode === "local" || cfg.billingMode === "flat";

export class PolicyController {
  cfg;
  est;
  settings;
  rentDone = 0;
  rentActive = 0;
  rentSummary = 0;
  rentMixed = 0;
  justCompacted = false;
  lastUrgentHeadroom;
  lastCliffHeadroom;
  activeSplitUnlocked = false;
  foldAuthorized = false;
  foldOnlyLatch = false;
  emergencyTailCount;

  constructor(cfg) {
    this.cfg = cfg;
    this.settings = policySettings(cfg);
    this.est = new SessionEstimators(this.settings.preset);
  }

  getCarrySteps() {
    return this.est.getCarrySteps();
  }
  registerOffload() {
    return this.est.registerOffload();
  }
  registerReread(registeredAt) {
    this.est.registerReread(registeredAt);
  }

  resetEconomics() {
    this.rentDone = this.rentActive = this.rentSummary = this.rentMixed = 0;
    this.activeSplitUnlocked = this.foldAuthorized = this.foldOnlyLatch = false;
    this.lastUrgentHeadroom = this.lastCliffHeadroom = this.emergencyTailCount = undefined;
  }

  updateConfig(cfg) {
    const settings = policySettings({ ...cfg, preset: cfg.preset ?? this.settings.preset });
    if (settings.preset !== this.settings.preset) throw Error("Create a new controller to switch presets");
    this.settings = settings;
    if (unmetered(cfg) && !unmetered(this.cfg)) this.resetEconomics();
    if (cfg.usableWindow !== this.cfg.usableWindow) this.lastUrgentHeadroom = undefined;
    if (cfg.cliff !== this.cfg.cliff) this.lastCliffHeadroom = undefined;
    this.cfg = cfg;
  }

  updateRates(rates) {
    this.cfg = { ...this.cfg, rates };
  }

  getCompactOut() {
    return this.est.getCompactOut();
  }
  getActiveRent() {
    return this.rentActive;
  }
  getReuseTau() {
    return this.est.getTau();
  }
  getOffloadPrior() {
    return this.est.getOffloadPrior();
  }
  getSummaryRatio() {
    return this.est.getSummaryRatio();
  }

  onUserTurn() {
    this.est.onUserTurn();
    this.foldOnlyLatch = false;
    this.rentActive = 0;
    this.activeSplitUnlocked = false;
    this.emergencyTailCount = undefined;
    this.lastCliffHeadroom = undefined;
  }

  onReuseObserved(distanceSteps, isArchiveMiss = false) {
    return this.est.observeReuse(distanceSteps, isArchiveMiss);
  }

  onOffloadOutcome(reread) {
    this.est.observeOffload(reread);
  }

  resetStepBaseline() {
    this.est.resetStepBaseline();
  }

  onSurfaceDelta(deltaTokens) {
    this.est.onSurfaceDelta(deltaTokens);
  }

  // A deterministic extract retires only the rent carried by the removed work.
  onLocalWorkPruned(pool, remainingTokens, removedTokens) {
    const priorTokens = remainingTokens + Math.max(0, removedTokens);
    const fraction = Math.min(1, Math.max(0, remainingTokens / Math.max(1, priorTokens)));
    if (pool === "done") this.rentDone *= fraction;
    else this.rentActive *= fraction;
  }

  onCompacted(ev) {
    this.justCompacted = true;
    const reset =
      ev.kind === "native" || (ev.kind === "append" && ev.removedTokens === 0 && ev.summaryTokens === 0);
    if (ev.kind !== "native") this.est.observeCompaction(ev);
    else this.est.observeCompaction({ kind: "append", removedTokens: 0, summaryTokens: 0 });
    if (reset || ev.removedSummaryCount > 0 || ev.kind === "fold" || ev.pool === "fold") {
      this.rentSummary = this.rentMixed = 0;
      this.foldAuthorized = false;
      this.foldOnlyLatch = false;
    }
    if (ev.pool !== "fold" && !(ev.kind === "fold" && !ev.pool)) {
      if (ev.pool === "done") {
        this.rentDone = 0;
      } else {
        this.rentDone = 0;
        this.rentActive = 0;
        this.activeSplitUnlocked = false;
        this.emergencyTailCount = undefined;
      }
    }
    this.lastUrgentHeadroom = undefined;
    this.lastCliffHeadroom = undefined;
  }

  onNoticeDelivered(decision, granted = decision) {
    if (!decision.urgent) return;
    this.lastUrgentHeadroom = decision.urgentHeadroom;
    // Backoff and the final relief check can narrow or discard an urgent offer.
    const work = new Set(granted.authorizedWorkIds);
    if (decision.inventory?.completedNodes.some(n => work.has(n.id))) this.rentDone = 0;
    if (decision.inventory?.activeWorkNodes.some(n => work.has(n.id))) this.rentActive = 0;
    if (granted.authorizedSummaryIds.length) this.rentSummary = this.rentMixed = 0;
  }

  decide(nodes, latestTokens, { quiet = false, postCompaction = false, allowUrgent = true, minimumRelief = 0,
    deferNotice = false, economicMemo } = {}) {
    // Ignored invitations still earn rent. A committed edit pauses the rent clock.
    postCompaction ||= this.justCompacted;
    this.justCompacted = false;
    const readHardCap = this.cfg.readHardCapTokens ?? POLICY_PRIORS.DEFAULT_READ_HARD_CAP;
    const cw = this.cfg.cacheWriteMultiplier ?? 1;
    this.est.observeStep(latestTokens, readHardCap);

    const inv = inventoryContext(nodes);
    const tau = this.est.getTau();
    const { gMean, gP90, gMax } = this.est.getStepStats();
    const brakingMargin = this.est.getBrakingMargin(this.cfg.usableWindow, readHardCap);

    const hardHeadroom = this.cfg.usableWindow - latestTokens;
    const hardUrgent =
      allowUrgent && hardHeadroom <= brakingMargin &&
      (this.lastUrgentHeadroom === undefined ||
        hardHeadroom <= this.lastUrgentHeadroom - Math.max(POLICY_PRIORS.USER_TURN_PADDING, Math.round(gP90)) ||
        hardHeadroom <= gMax + POLICY_PRIORS.USER_TURN_PADDING);

    const { preset, lambda, rentCost } = this.settings;
    const free = unmetered(this.cfg);
    const freezeRent = free || postCompaction;
    const routine = !free && !quiet && !postCompaction &&
      (preset === "paper-v1" || latestTokens >= economicOccupancyFloor(this.cfg.usableWindow));
    const minRelief = preset === "paper-v1" ? 0 : minEconomicRelief(this.cfg.usableWindow);

    // --- 1. Emergent Protection via Global Prefix Optimum k* = argmax(tau*D(k) - E_rework(k)) ---
    const [rInRate, rCachedRate, rOutRate] = accountingRates(this.cfg.rates);
    // All L3 barriers, including marginal summary folds, share one tariff.
    // Keep the original card for ingress and the paper preset.
    const clampBarrier = preset !== "paper-v1";
    const rCachedL3 = clampBarrier ? Math.min(rCachedRate, 0.10 * rInRate) : rCachedRate;
    const rOutL3 = clampBarrier ? Math.max(rOutRate, 50 * rCachedL3) : rOutRate;
    const barrierRates = [rInRate, rCachedL3, rOutL3];
    const kInReload = (rInRate * cw) / rCachedL3;
    const kRewriteRate = Math.max(0, kInReload - 1);

    const nAct = inv.activeWorkNodes.length;
    let bestK = 0;
    let bestVal = 0;
    let expectedReworkActive = 0;
    let cumD = 0;
    let cumQ = 0;
    let cumReload = 0;
    for (let k = 1; k <= nAct - 1; k++) {
      const node = inv.activeWorkNodes[k - 1];
      if (node.archivable === false) continue;
      const stepsAgo = nAct - k; // 1 for immediately preceding step
      const q = Math.exp(-stepsAgo / tau);
      const reloadTok = Math.min(node.tokens, readHardCap);
      cumD += node.tokens;
      cumQ += q;
      cumReload += q * reloadTok;
      const kRtBase = computeReworkCost(barrierRates, cw, Math.max(0, latestTokens - cumD), 0);
      const eRework = Math.min(1, cumQ) * kRtBase + (kInReload + tau) * cumReload;
      const netCumD = cumD * (1 - this.est.getSummaryRatio());
      const val = tau * netCumD - eRework;
      if (val > bestVal) {
        bestVal = val;
        bestK = k;
        expectedReworkActive = eRework;
      }
    }
    const activeOlderNodes = inv.activeWorkNodes.slice(0, bestK).filter(n => n.archivable !== false);
    const protectedNodes = inv.activeWorkNodes.slice(bestK);
    const activeOlderTokens = activeOlderNodes.reduce((s, n) => s + n.tokens, 0);
    const protectedTokens = inv.activeTotalTokens - activeOlderTokens;

    // --- 2. Pure Expected-Value Economic Triggers ---
    const netWork = tokens => Math.max(0, tokens - this.est.expectedSummaryOut(tokens));
    const netDone = netWork(inv.completedTokens);
    const netActiveOnly = netWork(activeOlderTokens);
    const doneAndOlderTokens = inv.completedTokens + activeOlderTokens;
    const netDoneAndOlder = netWork(doneAndOlderTokens);
    const foldOut = this.est.expectedFoldOut(inv.summaryTokens);
    const netFold = inv.summaryTokens - foldOut;
    // Rent accrues on the whole pool. Only relief available in one executable
    // notice can authorize a routine fold. Bare policy nodes each cost one change.
    const enoughRelief = (work, summaries = []) => {
      if (!minRelief) return true;
      if (this.cfg.economicRelief && nodes.every(n => n.messages)) {
        return this.cfg.economicRelief(nodes, work, summaries, this.est, this.cfg, economicMemo) >= minRelief;
      }
      const savings = [...work.map(n => netWork(n.tokens)),
        ...summaries.map(n => Math.max(0, n.tokens - this.est.expectedFoldOut(n.tokens)))];
      return savings.sort((a, b) => b - a).slice(0, MAX_ECON_FOLD_CHANGES)
        .reduce((sum, n) => sum + n, 0) >= minRelief;
    };
    const incrementalOut =
      preset !== "paper-v1"
        ? this.est.expectedFoldOut(inv.summaryTokens, true)
        : Math.max(0, foldOut - this.est.getCompactOut());
    const mixedNet = preset !== "paper-v1" ? inv.summaryTokens - incrementalOut : netFold;
    const rent = (pool, savedTokens) => {
      if (freezeRent || savedTokens <= 0) return 0;
      if (!rentCost) return savedTokens;
      const value = rentCost({
        pool,
        inputTokens: latestTokens,
        savedTokens,
        usableWindow: this.cfg.usableWindow,
      });
      if (!Number.isFinite(value) || value < 0) throw Error("Invalid rentCost result");
      return value;
    };
    const doneRent = rent("done", netDone);
    const activeRent = rent("active", netActiveOnly);
    const foldRent = rent("fold", netFold);
    const mixedRent = mixedNet === netFold ? foldRent : rent("fold", mixedNet);

    this.rentDone += doneRent;
    this.rentActive += activeRent;
    if (inv.summaryCount >= 2) {
      this.rentSummary += foldRent;
      this.rentMixed += mixedRent;
    } else {
      if (!postCompaction) this.rentSummary = this.rentMixed = 0;
      this.foldAuthorized = false;
      this.foldOnlyLatch = false;
    }

    const compactOut = this.est.getCompactOut();
    const suffixDone = POLICY_PRIORS.SUFFIX_TEXT_TOKENS + inv.postDoneNonWorkTokens + inv.activeTotalTokens;
    const suffixActive = POLICY_PRIORS.SUFFIX_TEXT_TOKENS + protectedTokens;
    const cFixDone = computeFixedCompactionCost(barrierRates, cw, latestTokens, compactOut, suffixDone);
    const cFixActiveAll = computeFixedCompactionCost(barrierRates, cw, latestTokens, compactOut, suffixActive);
    const cFixFold =
      lambda *
      computeFixedCompactionCost(
        barrierRates,
        cw,
        latestTokens,
        foldOut,
        POLICY_PRIORS.SUFFIX_TEXT_TOKENS + inv.postSummarySuffixTokens,
      );

    const maxPaybackCalls = Math.max(
      POLICY_PRIORS.MIN_PAYBACK_CALLS,
      Math.round(POLICY_PRIORS.PAYBACK_TAU_MULT * tau),
    );
    const activeTotalCost = lambda * (cFixActiveAll + Math.round(expectedReworkActive));
    const doneMissRate = this.est.getDoneMissRate();
    const expectedReworkDone =
      doneMissRate > 0
        ? Math.round(
            doneMissRate *
              computeReworkCost(
                barrierRates,
                cw,
                Math.max(0, latestTokens - inv.completedTokens),
                POLICY_PRIORS.DEFAULT_RELOAD_SLICE_TOKENS,
              ),
          )
        : 0;
    const doneTotalCost = lambda * (cFixDone + expectedReworkDone);
    const donePaybackCalls = Math.max(
      POLICY_PRIORS.MIN_PAYBACK_CALLS,
      Math.round(POLICY_PRIORS.PAYBACK_TAU_MULT * this.est.getDonePaybackTau()),
    );
    const combinedRent = freezeRent || rentCost ? activeRent + doneRent : netDoneAndOlder;
    const doneDue =
      routine &&
      netDone > 0 &&
      this.rentDone >= doneTotalCost &&
      doneRent * donePaybackCalls >= doneTotalCost;
    const hysteresis = this.settings.activeWorkHysteresis;
    const activeDue =
      routine &&
      activeOlderTokens > 0 &&
      netDoneAndOlder > 0 &&
      this.rentActive >= (this.activeSplitUnlocked ? Math.min(1, hysteresis) : hysteresis) * activeTotalCost &&
      combinedRent * maxPaybackCalls >= activeTotalCost;
    const foldDue =
      routine &&
      inv.summaryCount >= 2 &&
      netFold > 0 &&
      this.rentSummary >= cFixFold &&
      foldRent * maxPaybackCalls >= cFixFold;

    const canPiggyback = (deletedWorkTokens, workSuffixWithText) => {
      if (inv.summaryCount < 2 || mixedRent <= 0) return false;
      const workNodeSuffix = Math.max(0, workSuffixWithText - POLICY_PRIORS.SUFFIX_TEXT_TOKENS);
      const extraRewrite = Math.max(0, inv.postSummarySuffixTokens - deletedWorkTokens - workNodeSuffix);
      const deltaCost = Math.round((rOutL3 / rCachedL3) * incrementalOut + kRewriteRate * extraRewrite);
      return this.rentMixed >= lambda * Math.max(1, deltaCost);
    };

    // --- 3. Physical Hard-Window Valve vs Economic Pricing-Cliff Valve ---
    const cliff = free ? undefined : this.cfg.cliff;
    const cliffMult = this.cfg.cliffMultiplier ?? POLICY_PRIORS.DEFAULT_CLIFF_MULT;
    const cliffHeadroom = cliff !== undefined ? cliff - latestTokens : Infinity;
    const cliffEligible =
      !quiet && !postCompaction && cliff !== undefined &&
      cliff < this.cfg.usableWindow &&
      cliffMult > 1 &&
      cliffHeadroom <= brakingMargin &&
      (this.lastCliffHeadroom === undefined ||
        cliffHeadroom <= this.lastCliffHeadroom - Math.max(POLICY_PRIORS.USER_TURN_PADDING, Math.round(gP90)));

    let mode = "none";
    let selected = [];
    let piggybackFold = false;
    let emergencyTailRelaxed = false;
    let urgentSummaries;
    if (hardUrgent) {
      const neededRelief = Math.max(
        minimumRelief, gP90,
        latestTokens - (this.cfg.usableWindow - brakingMargin) + POLICY_PRIORS.USER_TURN_PADDING,
      );
      // Keep the inventory intact for rent and recency. Pi prices each
      // alternative as one executable grant, including mixed checkpoints.
      // The projection, estimator and active timeline are fixed for this
      // decision only. Each successive offer can expose more of the tail.
      const memo = { runs: new Map(), views: new Map() };
      const offer = (work, summaries = []) => {
        if (this.cfg.planUrgentWork) return this.cfg.planUrgentWork(nodes, work, this.est, summaries, this.cfg, memo);
        const workNet = netWork(work.reduce((sum, n) => sum + n.tokens, 0));
        return { work, summaries, relief: workNet + (summaries.length ? (work.length ? mixedNet : netFold) : 0) };
      };
      let choice = offer(inv.completedNodes);
      const pool = [...inv.completedNodes, ...activeOlderNodes];
      if (choice.relief < neededRelief && activeOlderNodes.length) {
        const combined = offer(pool);
        if (combined.relief > choice.relief) choice = combined;
      }
      if (choice.relief < neededRelief) {
        const fold = inv.summaryCount >= 2 ? offer([], inv.summaryNodes) : { relief: 0 };
        const withSummaries = candidate => {
          if (!candidate.relief || candidate.relief >= neededRelief || !fold.relief) return candidate;
          // Standalone winners can crowd out a better mixed window. Give
          // the planner the full eligible pool, up to this tail boundary.
          const mixed = offer(pool, inv.summaryNodes);
          return mixed.work.length && mixed.relief > candidate.relief ? mixed : candidate;
        };
        // Try sharing the grant before exposing any protected work.
        choice = withSummaries(choice);
        if (choice.relief < neededRelief) {
          let emergency = choice;
          for (let i = 0; i < protectedNodes.length - 1 && emergency.relief < neededRelief; i++) {
            const node = protectedNodes[i];
            if (node.archivable === false) continue;
            pool.push(node);
            // A new group can join a previously unprofitable run, or be
            // separated from the current best offer by an archive barrier.
            const work = offer(pool);
            const next = fold.relief >= neededRelief ? work : withSummaries(work);
            if (next.relief > emergency.relief) emergency = next;
          }
          if (fold.relief > emergency.relief && (fold.relief >= neededRelief || !emergency.relief)) {
            choice = fold;
          } else if (emergency.relief > choice.relief) {
            emergencyTailRelaxed = true;
            choice = emergency;
          }
        }
      }
      if (choice.relief > 0 && choice.relief >= minimumRelief) {
        urgentSummaries = choice.summaries;
        if (choice.work.length) {
          mode = "urgent";
          selected = choice.work;
          if (inv.activeWorkNodes.includes(selected.at(-1))) this.activeSplitUnlocked = true;
          piggybackFold = urgentSummaries.length > 0;
        } else {
          mode = "fold";
          selected = urgentSummaries;
        }
        if (urgentSummaries.length) this.foldAuthorized = true;
      }
    }

    if (mode === "none" && cliffEligible && cliff !== undefined) {
      const cliffDeltaPerTurn = latestTokens * (cliffMult - 1);
      const tryCliff = (net, cost) => {
        if (net <= 0) return false;
        const subCliffSaved = Math.max(0, Math.min(net, cliff - (latestTokens - net)));
        return subCliffSaved > 0 && (subCliffSaved / Math.max(1, gMean)) * cliffDeltaPerTurn >= cost;
      };
      if (tryCliff(netDone, lambda * cFixDone)) {
        mode = "cliff";
        selected = inv.completedNodes;
        this.rentDone = 0;
      } else if (tryCliff(netDoneAndOlder, activeTotalCost)) {
        mode = "cliff";
        this.activeSplitUnlocked = true;
        selected = [...inv.completedNodes, ...activeOlderNodes];
        this.rentDone = 0;
        this.rentActive = 0;
      } else if (inv.summaryCount >= 2 && tryCliff(netFold, cFixFold)) {
        mode = "fold";
        selected = inv.summaryNodes;
        this.foldAuthorized = true;
        this.rentSummary = this.rentMixed = 0;
      }
      if (mode !== "none") this.lastCliffHeadroom = cliffHeadroom;
    }

    const cliffTriggered = mode !== "none" && !hardUrgent;
    if (mode === "none") {
      const doneMixed = doneDue && canPiggyback(inv.completedTokens, suffixDone);
      const activeMixed = activeDue && canPiggyback(doneAndOlderTokens, suffixActive);
      const includeSummaries = mixed => (mixed || this.foldAuthorized) ? inv.summaryNodes : [];
      if (doneDue && enoughRelief(inv.completedNodes, includeSummaries(doneMixed))) {
        mode = "done";
        selected = inv.completedNodes;
        this.rentDone = 0;
        if (doneMixed) {
          piggybackFold = true;
          this.foldAuthorized = true;
          this.rentSummary = this.rentMixed = 0;
        }
      } else if (activeDue && enoughRelief([...inv.completedNodes, ...activeOlderNodes], includeSummaries(activeMixed))) {
        mode = "active";
        this.activeSplitUnlocked = true;
        selected = [...inv.completedNodes, ...activeOlderNodes];
        this.rentDone = 0;
        this.rentActive = 0;
        if (activeMixed) {
          piggybackFold = true;
          this.foldAuthorized = true;
          this.rentSummary = this.rentMixed = 0;
        }
      } else if (foldDue && enoughRelief([], inv.summaryNodes)) {
        mode = "fold";
        selected = inv.summaryNodes;
        this.foldAuthorized = true;
        this.rentSummary = this.rentMixed = 0;
      }
    }

    if (mode === "fold") this.foldOnlyLatch = true;
    else if (mode !== "none") this.foldOnlyLatch = false;

    // A fresh decision supersedes earlier emergency unlocks. Only a silent
    // decision (e.g. a retry) needs the previously unlocked prefix.
    let work = selected;
    if (this.foldOnlyLatch) work = [];
    else if (mode === "none") {
      // A solo maintenance call leaves the active work timeline unchanged.
      // Its protected suffix may start with an ID also used in the prefix.
      const boundary = nAct - (this.emergencyTailCount ?? nAct);
      const count = this.activeSplitUnlocked ? Math.max(bestK, boundary) : 0;
      work = [...inv.completedNodes, ...inv.activeWorkNodes.slice(0, count).filter(n => n.archivable !== false)];
    }
    const summaries = urgentSummaries ?? (this.foldAuthorized && inv.summaryCount >= 2 ? inv.summaryNodes : []);
    const candidates = new Set([...work, ...summaries]);
    const safe = safeFoldGroups(nodes, g => candidates.has(g));
    work = work.filter(g => safe.has(g));
    // The number of removable groups is not an index into the full timeline.
    const activeCount = inv.activeWorkNodes.lastIndexOf(work.at(-1)) + 1;
    const effectiveTail = inv.activeWorkNodes.slice(activeCount);
    if (mode !== "none") this.emergencyTailCount = emergencyTailRelaxed ? effectiveTail.length : undefined;
    const tailStart = effectiveTail[0] ?? nodes.slice(nodes.findLastIndex(n => n.kind === "user") + 1)
      .find(n => n.maintenance);
    selected = selected.filter(g => safe.has(g));
    const removableTokens = selected.reduce((s, n) => s + n.tokens, 0);
    const shouldNotify = mode !== "none" && removableTokens > 0;
    const candidateIds = shouldNotify ? selected.map(n => n.id) : [];
    const authorizedWorkIds = work.map(g => g.id);
    const authorizedSummaryIds = summaries.filter(g => safe.has(g)).map(g => g.id);
    const authorizedIds =
      mode === "fold" || this.foldOnlyLatch
        ? authorizedSummaryIds
        : [...authorizedSummaryIds, ...authorizedWorkIds];
    const allowedUpToId = shouldNotify
      ? candidateIds[candidateIds.length - 1]
      : authorizedIds[authorizedIds.length - 1];

    const decision = {
      shouldNotify,
      mode: shouldNotify ? mode : "none",
      minimumSaving: shouldNotify && !hardUrgent && !cliffTriggered ? minRelief : 0,
      urgent: shouldNotify && hardUrgent,
      cliffTriggered,
      urgentHeadroom: shouldNotify && hardUrgent ? hardHeadroom : undefined,
      piggybackFold: shouldNotify && piggybackFold,
      emergencyTailRelaxed,
      tauSteps: +tau.toFixed(2),
      brakingMargin,
      protectedCount: effectiveTail.length,
      protectedTokens: effectiveTail.reduce((sum, n) => sum + n.tokens, 0),
      activeOlderTokens: inv.activeWorkNodes.slice(0, activeCount)
        .reduce((sum, n) => sum + (n.archivable === false ? 0 : n.tokens), 0),
      inventory: inv,
      removableTokens: shouldNotify ? removableTokens : 0,
      candidateIds,
      authorizedIds,
      authorizedWorkIds,
      authorizedSummaryIds,
      foldOnlyAuthorized: mode === "fold" || this.foldOnlyLatch,
      allowedUpToId,
      protectedTailStartId: tailStart?.id,
      notice: "",
    };
    decision.notice = renderDecisionNotice(decision);
    // Standalone callers receive this notice directly. Pi first checks the
    // rendered grant, retry scope and post-fold minimum in the session.
    if (!deferNotice) this.onNoticeDelivered(decision);
    return decision;
  }
}

// ============================================================================
// LAYER 3: PURE OBEDIENT VIEW & MULTI-SPAN CONTIGUOUS GUARD
// ============================================================================

export function renderDecisionNotice(decision) {
  if (!decision.shouldNotify) return "";
  const k = (decision.removableTokens / 1000).toFixed(1);
  if (decision.mode === "fold") {
    return `[Penro Loop] ${decision.inventory.summaryCount} summaries (${k}K) eligible to fold.`;
  }
  const extra = decision.piggybackFold ? ` (+ piggyback fold ${decision.inventory.summaryCount} summaries)` : "";
  return `[Penro Loop] ${decision.mode}: ${decision.candidateIds.length} nodes (${k}K) eligible up to ${decision.allowedUpToId}${extra}.`;
}

function sequenceError(allowed, requested, kind) {
  if (requested.length < 2) return null;
  const order = new Map(allowed.map((id, i) => [id, i]));
  const indices = requested.map((id) => order.get(id)).sort((a, b) => a - b);
  for (let i = 1; i < indices.length; i++) {
    const prev = indices[i - 1];
    if (indices[i] === prev) return `Duplicate ${kind} group: ${allowed[prev]}`;
    if (indices[i] !== prev + 1)
      return `Invalid non-contiguous fold boundary: ${kind} skips ${allowed[prev + 1]} after ${allowed[prev]}`;
  }
  return null;
}

/** Work and summary IDs each follow surface order, not their numeric suffixes. */
export function deletionBoundaryError(decision, requestedIds) {
  if (!requestedIds.length || !decision.authorizedIds.length) return "No authorized fold range";
  const summaries = decision.authorizedSummaryIds;
  const work = decision.mode === "fold" || decision.foldOnlyAuthorized ? [] : decision.authorizedWorkIds;
  const summarySet = new Set(summaries), workSet = new Set(work);
  const reqSum = [], reqWork = [];
  for (const id of requestedIds) {
    if (summarySet.has(id)) reqSum.push(id);
    else if (workSet.has(id)) reqWork.push(id);
    else return "Protected fold range";
  }
  return sequenceError(decision.order?.summary ?? summaries, reqSum, "summary") ??
    sequenceError(decision.order?.work ?? work, reqWork, "work");
}

export function validateDeletionBoundary(decision, requestedIds) {
  return deletionBoundaryError(decision, requestedIds) === null;
}
export * from "./penro-rates.js";
export * from "./penro-presets.js";

export function resolveModelConservatism(model, override = "auto", preset = "latest", hysteresis, regime = resolveBillingRegime({ model }), uncachedObserved = false) {
  if (preset === "paper-v1") return { lambda: 1, activeWorkHysteresis: DEFAULT_ACTIVE_WORK_HYSTERESIS, fidelityContract: false };
  if (override === "auto" && regime === "unlisted_cloud") {
    return { lambda: uncachedObserved ? 3 : 2, activeWorkHysteresis: hysteresis ?? 2, fidelityContract: true };
  }
  const light =
    override === "light" ||
    (override === "auto" && resolveDefaultLambda(model) === 2) ||
    (override === "auto" && /\b(?:flash|lite|mini|haiku|nano|small)\b/i.test(model ?? ""));
  const lambda = Number.isFinite(override) && override > 0 ? override : light ? 2 : 1;
  return {
    lambda,
    activeWorkHysteresis: hysteresis ?? DEFAULT_ACTIVE_WORK_HYSTERESIS,
    fidelityContract: light || lambda >= 2,
  };
}
