// Adapted from Penro Loop v1.2.0 integrations/pi.ts by Xiangjin Xie.
// Apache-2.0, see NOTICE and LICENSE-PENRO.
import { estimateTokens } from "./plan.mjs";

const validReserve = n => Number.isSafeInteger(n) && n >= 0;
const DEFAULT_RESERVE = 16384;
export function reserveTokens(model, settings, fallback = DEFAULT_RESERVE) {
  const config = settings?.compaction ?? settings;
  const override = config?.modelOverrides?.[model?.provider + "/" + model?.id]?.reserveTokens;
  return validReserve(override) ? override : validReserve(config?.reserveTokens) ? config.reserveTokens : fallback;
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
    // Providers can reuse a call ID. Only its confirmed Pi entry can defer.
    const callId = receipts.get(entry.id);
    return !!callId && blocks(m).some(b => b.type === "toolCall" && b.name === "live_compact_context" && b.id === callId);
  }
  return false;
}

// Pi 1.5.2–1.12.0 charges 4800 characters per image regardless of base64
// length, adds system updates where applicable, then rounds once per message.
function projectedTokens(message, estimate) {
  const system = message.role === "system";
  if (!system && !(["user", "custom", "toolResult"].includes(message.role) &&
      blocks(message).some(b => b.type === "image"))) {
    return estimate(JSON.stringify(message.content ?? message));
  }
  let chars = typeof message.content === "string" ? message.content.length : 0;
  for (const block of blocks(message)) {
    if (block.type === "text") chars += block.text?.length ?? 0;
    if (block.type === "image") chars += 4800;
  }
  if (system) {
    for (const section of Object.values(message.sections ?? {})) chars += section?.length ?? 0;
    if (message.toolsAdded) chars += JSON.stringify(message.toolsAdded).length;
  }
  return Math.ceil(chars / 4);
}

export function hasRoom(messages, window, reserve = DEFAULT_RESERVE, estimate = estimateTokens) {
  if (!Number.isSafeInteger(window) || window <= 0 || !validReserve(reserve)) return false;
  const limit = Math.min(Math.floor(0.85 * window), window - reserve);
  let tokens = Math.min(8000, Math.round(0.08 * window));
  for (const m of messages) {
    tokens += projectedTokens(m, estimate);
    if (tokens >= limit) return false;
  }
  return tokens < limit;
}

export function phantomLengthThreshold(messages, window, reserve, estimate) {
  const last = messages.findLast(m => m.role === "assistant");
  if (last?.stopReason !== "length") return false;
  const text = blocks(last).filter(b => b.type === "text").map(b => b.text).join("").trim();
  const thinking = blocks(last).filter(b => b.type === "thinking").map(b => b.thinking).join("");
  return thinking.length < 1000 && text.length < 64 && hasRoom(messages, window, reserve, estimate);
}
