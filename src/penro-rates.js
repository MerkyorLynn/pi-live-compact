// Derived from Penro Loop v1.2.1 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for DSH Live Compact.

import { BlockList, isIP } from "node:net";

// Relative compute weights for L1 and a conservative fallback for unknown tariffs.
export const LOCAL_COMPUTE_RATES = Object.freeze([10, 1, 25]);
export const UNLISTED_CLOUD_RATES = Object.freeze([1, 0.05, 5]);

/** Built-in reference cards: standard USD per million text tokens [input, cache read, output].
 * Host-supplied priceRates or cost always take precedence.
 * DeepSeek uses off-peak rates. Pass actual host prices for unlisted models or other tiers.
 * https://developers.openai.com/api/docs/pricing
 * https://platform.claude.com/docs/en/about-claude/pricing
 * https://ai.google.dev/gemini-api/docs/pricing
 * https://api-docs.deepseek.com/quick_start/pricing
 */
const MODEL_CATALOG = {
  "gpt-6.3-astra": { rates: [8, 0.4, 40] },
  "gpt-5.4": { rates: [2.5, 0.25, 15], pricingCliffTokens: 272000 },
  // DSH bundled pi-ai reference cards (zai, opencode-go, openrouter).
  "glm-5.3": { rates: [1.4, 0.26, 4.4] },
  "glm-5.3-flash": { rates: [0.15, 0.03, 0.5] },
  "qwen3.8-flash": { rates: [0.15, 0.016, 0.47] },
  hy3: { rates: [0.14, 0.035, 0.58] },
  hy4: { rates: [0.417, 0.021, 1.2505] },
  "hy4-preview": { rates: [0.834, 0.042, 2.501] },
  "step-3.7-flash": { rates: [0.2, 0.04, 1.15] },
  "claude-haiku-4-5": { rates: [1, 0.1, 5] },
  "claude-haiku-5-5": { rates: [0.1, 0.01, 0.5] },
  "claude-opus-4-5": { rates: [5, 0.5, 25] },
  "claude-opus-4-8": { rates: [5, 0.5, 25] },
  "claude-opus-5": { rates: [5, 0.5, 25] },
  "claude-opus-5-5": { rates: [4, 0.2, 20] },
  "claude-opus-5-6": { rates: [4, 0.2, 20] },
  "claude-sonnet-5": { rates: [2, 0.2, 10] },
  "claude-sonnet-5-5": { rates: [2, 0.1, 10] },
  "claude-sonnet-5-6": { rates: [2, 0.1, 10] },
  "claude-opus-4-6": { rates: [5, 0.5, 25] },
  "claude-opus-4-7": { rates: [5, 0.5, 25] },
  "gpt-5.4-mini": { rates: [0.75, 0.075, 4.5] },
  "gpt-4.1-mini": { rates: [0.4, 0.1, 1.6] },
  "gpt-4o": { rates: [2.5, 1.25, 10] },
  "claude-sonnet-4-5": { rates: [3, 0.3, 15] },
  "claude-sonnet-4-6": { rates: [3, 0.3, 15] },
  "gemini-4-argon": { rates: [4, 0.2, 20] },
  "gemini-4-carbon": { rates: [4, 0.2, 20] },
  "gemini-4-hydrogen": { rates: [1.5, 0.075, 7.5] },
  "gemini-4-neon": { rates: [3, 0.15, 15] },
  "gemini-helium": { rates: [1.5, 0.075, 7.5] },
  "gemini-2.5-flash-lite": { rates: [0.1, 0.01, 0.4] },
  "gemini-2.5-flash": { rates: [0.3, 0.03, 2.5] },
  "gemini-2.5-pro": { rates: [1.25, 0.125, 10], pricingCliffTokens: 200000 },
  "deepseek-flash": { rates: [0.15, 0.003, 0.6] },
  "deepseek-v4-flash": { rates: [0.15, 0.003, 0.6] },
  "deepseek-v4.1-flash": { rates: [0.15, 0.003, 0.6] },
  "deepseek-v4-pro": { rates: [0.66, 0.022, 1.98] },
};

// Strict calendar/preview snapshot suffixes: YYYY-MM-DD, YYYYMMDD, preview/exp-MM-DD, or MMDD.
const SNAPSHOT_SUFFIX =
  /-(?:20\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])|(?:preview|exp)-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))$/;

export function normalizeModelId(model) {
  const bare = String(model ?? "").trim().toLowerCase().split("/").at(-1)
    .replace(/\[\d+[km]\]$/, "").replace(/^claude-(opus|sonnet|haiku)-(\d+)\./, "claude-$1-$2-");
  if (Object.hasOwn(MODEL_CATALOG, bare)) return bare;
  return bare.replace(SNAPSHOT_SUFFIX, "");
}

function catalogCard(model) {
  const id = normalizeModelId(model);
  if (Object.hasOwn(MODEL_CATALOG, id)) return MODEL_CATALOG[id];
  if (/^(?:tencent-)?hy4\b/.test(id)) return MODEL_CATALOG[id.endsWith("hy4") ? "hy4" : "hy4-preview"];
  if (/^deepseek-v4\b/.test(id)) return MODEL_CATALOG[/\bflash\b/.test(id) ? "deepseek-v4-flash" : "deepseek-v4-pro"];
  if (/^(?:gemini-(?:4-)?)?neon\b/.test(id)) return MODEL_CATALOG["gemini-4-neon"];
  if (/^(?:gemini-(?:4-)?)?helium\b/.test(id)) return MODEL_CATALOG["gemini-helium"];
  if (/^gemini-4-/.test(id)) return MODEL_CATALOG["gemini-4-argon"];
}

export function resolvePricingCliff(model) {
  return catalogCard(model)?.pricingCliffTokens;
}

export function isZeroCostCard(cost) {
  return cost?.input === 0 && cost.output === 0 && (cost.cacheRead ?? 0) === 0 && (cost.cacheWrite ?? 0) === 0;
}

const localProviders = new Set([
  "ollama", "lmstudio", "lm-studio", "vllm", "llama.cpp", "llamacpp", "mlx", "sglang",
  "localai", "jan", "koboldcpp", "exo", "tabby", "strata", "local",
]);

export function isLocalProviderId(provider) {
  return localProviders.has(String(provider ?? "").trim().toLowerCase());
}

const localAddresses = new BlockList();
for (const [address, prefix] of [
  ["127.0.0.0", 8], ["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16],
  ["100.64.0.0", 10], ["169.254.0.0", 16], ["0.0.0.0", 32],
]) localAddresses.addSubnet(address, prefix);
localAddresses.addAddress("::1", "ipv6");
localAddresses.addSubnet("fc00::", 7, "ipv6");
localAddresses.addSubnet("fe80::", 10, "ipv6");

function endpointHost(baseUrl) {
  const raw = typeof baseUrl === "string" ? baseUrl.trim() : "";
  if (!raw) return "";
  const url = URL.parse(raw.includes("://") ? raw : "http://" + raw);
  return url?.hostname.toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "") ?? "";
}

function isLocalEngineEndpoint(baseUrl, host = endpointHost(baseUrl)) {
  return /^\s*(unix|socket):/i.test(baseUrl) || isLocalProviderId(host);
}

export function isLocalEndpointUrl(baseUrl) {
  const host = endpointHost(baseUrl);
  if (isLocalEngineEndpoint(baseUrl, host) || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  const family = isIP(host);
  return family !== 0 && localAddresses.check(host, family === 6 ? "ipv6" : "ipv4");
}

function hasExplicitPositivePrice(cost, explicitRates) {
  const positive = n => Number.isFinite(n) && n > 0;
  return [cost?.input, cost?.output, cost?.cacheRead, cost?.cacheWrite].some(positive) || explicitRates?.some(positive);
}

export function resolveBillingRegime({ provider, model, baseUrl, cost, explicitRates, billingMode = "auto" }) {
  if (billingMode === "local" || billingMode === "flat") return billingMode;
  if (billingMode !== "metered") {
    if (isZeroCostCard(cost) || isLocalProviderId(provider)) return "local";
    if (isLocalEndpointUrl(baseUrl)) {
      return hasExplicitPositivePrice(cost, explicitRates) && !isLocalEngineEndpoint(baseUrl) ? "known_cloud" : "local";
    }
  }
  return explicitRates || catalogCard(model) ? "known_cloud" : "unlisted_cloud";
}

export function resolvePriceRates(model, explicit, cost, regime = resolveBillingRegime({ model, cost, explicitRates: explicit })) {
  if (regime === "local" || regime === "flat") return LOCAL_COMPUTE_RATES;
  if (explicit) {
    const valid = Array.isArray(explicit) && explicit.length === 3 && explicit.every(n => Number.isFinite(n) && n >= 0)
      && explicit[1] > 0 && explicit[0] >= explicit[1];
    if (!valid) throw Error("Invalid priceRates");
    return [...explicit];
  }
  const card = catalogCard(model)?.rates;
  if (Number.isFinite(cost?.input) && cost.input > 0 && Number.isFinite(cost.output) && cost.output >= 0) {
    const cacheRead = cost.cacheRead === 0 ? (card ? card[1] / card[0] : 0.05) * cost.input : cost.cacheRead;
    if (Number.isFinite(cacheRead) && cacheRead > 0 && cacheRead <= cost.input) return [cost.input, cacheRead, cost.output];
  }
  return card ? [...card] : UNLISTED_CLOUD_RATES;
}
