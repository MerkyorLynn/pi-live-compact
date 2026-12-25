// Adapted from Penro Loop v1.2.0 integrations/pi.ts by Xiangjin Xie.
// Apache-2.0, see NOTICE and LICENSE-PENRO.
import { estimateTokens } from "./plan.mjs";

const validReserve = n => Number.isSafeInteger(n) && n >= 0;
export function reserveTokens(model, settings) {
  const config = settings?.compaction;
  const override = config?.modelOverrides?.[model?.provider + "/" + model?.id]?.reserveTokens;
  return validReserve(override) ? override : validReserve(config?.reserveTokens) ? config.reserveTokens : 16384;
}

// Pi checks the projected token count against window minus the active reserve.
// Never substitute a stale usage reading or the policy's fallback window.
export function compactionRoom(model, settings, usage) {
  const config = settings?.compaction;
  const override = config?.modelOverrides?.[model?.provider + "/" + model?.id];
  const window = usage?.contextWindow;
  if (!model?.id || (config?.enabled ?? true) !== true ||
      !Number.isSafeInteger(window) || window <= 0 ||
      (model.contextWindow != null && model.contextWindow !== window) ||
      !Number.isSafeInteger(usage.tokens) || usage.tokens < 0 ||
      [config?.reserveTokens, override?.reserveTokens].some(v => v !== undefined && !validReserve(v))) return 0;
  return Math.max(0, window - reserveTokens(model, settings) - usage.tokens);
}

const blocks = message => Array.isArray(message.content) ? message.content : [];

export function deferStaleThreshold(event, receipts) {
  if (event.reason !== "threshold") return false;
  for (let i = (event.branchEntries?.length ?? 0) - 1; i >= 0; i--) {
    const entry = event.branchEntries[i];
    if (entry.type === "compaction") return false;
    const m = entry.message;
    if (m?.role !== "assistant" || !m.usage || ["error", "aborted"].includes(m.stopReason)) continue;
    return blocks(m).some(b => b.type === "toolCall" && b.name === "live_compact_context" && receipts.has(b.id));
  }
  return false;
}

export function hasRoom(messages, window, estimate = estimateTokens) {
  let tokens = Math.min(8000, Math.round(0.08 * window));
  for (const m of messages) {
    tokens += estimate(JSON.stringify(m.content ?? m));
    if (tokens >= 0.85 * window) return false;
  }
  return tokens < 0.85 * window;
}

export function phantomLengthThreshold(messages, window, estimate) {
  const last = messages.findLast(m => m.role === "assistant");
  if (last?.stopReason !== "length") return false;
  const text = blocks(last).filter(b => b.type === "text").map(b => b.text).join("").trim();
  const thinking = blocks(last).filter(b => b.type === "thinking").map(b => b.thinking).join("");
  return thinking.length < 1000 && text.length < 64 && hasRoom(messages, window, estimate);
}
