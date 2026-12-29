import { DEFAULT_ACTIVE_WORK_HYSTERESIS, resolvePreset } from "./penro-presets.js";

export function parseUsableWindow(value, window) {
  const match = /^(\d+(?:\.\d+)?|\.\d+)\s*([km%]?)$/i.exec(String(value ?? "").trim());
  if (!match) return;
  const unit = match[2].toLowerCase();
  const n = Number(match[1]);
  if (!(n > 0) || (unit === "%" && n > 100)) return;
  const tokens = Math.floor(unit === "%" ? window * n / 100 : n * (unit === "m" ? 1e6 : unit === "k" ? 1e3 : 1));
  if (Number.isSafeInteger(tokens)) return Math.max(1, tokens);
}

export function resolveUsableWindow(window, reserve, setting) {
  const hostLimit = Math.max(1, window - reserve);
  const userUsableWindow = parseUsableWindow(setting, window);
  return Math.min(hostLimit, userUsableWindow ?? Infinity);
}

// Adapted from DSH Live Compact for Pi's projected AssistantMessage blocks.
export function settings(env = process.env) {
  const enabled = key => !/^(0|false|off)$/i.test(env["PI_LIVE_COMPACT_" + key]?.trim());
  const billing = env.PI_LIVE_COMPACT_BILLING_MODE?.trim().toLowerCase();
  const level = env.PI_LIVE_COMPACT_FOLD_CONSERVATISM?.trim().toLowerCase();
  const mode = env.PI_LIVE_COMPACT_APPEND_ONLY_GUARD?.trim().toLowerCase();
  const floor = Number(env.PI_LIVE_COMPACT_INGRESS_MIN_TOKENS);
  const hysteresis = Number(env.PI_LIVE_COMPACT_HYSTERESIS);
  const preset = resolvePreset(env.PI_LIVE_COMPACT_PRESET?.trim() || env.PENRO_PRESET?.trim() || "latest");
  return {
    preset,
    billingMode: ["local", "flat", "metered"].includes(billing) ? billing : "auto",
    usableWindow: env.PI_LIVE_COMPACT_USABLE_WINDOW?.trim(),
    statusbar: enabled("STATUS"),
    activeWorkHysteresis: Number.isFinite(hysteresis) && hysteresis > 0 ? hysteresis : DEFAULT_ACTIVE_WORK_HYSTERESIS,
    localCut: enabled("LOCAL_CUT"),
    ingressOffload: enabled("INGRESS_OFFLOAD"),
    ingressMinTokens: Number.isSafeInteger(floor) && floor > 0 ? floor : 0,
    stageFold: enabled("STAGE_FOLD"),
    foldConservatism: ["light", "standard"].includes(level) ? level
      : Number.isFinite(+level) && +level > 0 ? +level : "auto",
    appendOnlyGuard: ["on", "off"].includes(mode) ? mode : "auto",
  };
}

export const sessionPaused = state => state.enabled === false || state.frozen;

const present = value => typeof value === "string" && value.trim().length > 0;
const responsesApi = api => /(?:^|-)responses$/i.test(api ?? "");
// @earendil-works/pi-ai stores plain OpenAI-completions reasoning field names
// in thinkingSignature so replay re-emits the same plain text field.
const plainReasoningFields = new Set(["reasoning_content", "reasoning", "reasoning_text"]);

function protectedDetails(value) {
  const details = value.reasoning_details ?? value.reasoningDetails;
  return present(value.reasoning_opaque) || (Array.isArray(details) && details.some(item => item &&
    [item.data, item.signature, item.encrypted_content, item.encryptedContent,
      item.thinkingSignature, item.thoughtSignature].some(present)));
}

function signedThinkingSignature(value, api) {
  if (!present(value)) return false;
  if (api !== "openai-completions") return true;
  const trimmed = value.trim();
  if (plainReasoningFields.has(trimmed)) return false;
  // pi-ai encodes OpenRouter reasoning_details as a JSON array and Copilot
  // reasoning_opaque as a JSON object inside thinkingSignature.
  if (trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return protectedDetails({ reasoning_details: parsed });
      }
    } catch {
      return true;
    }
    return true;
  }
  return true;
}

function signedBlock(block, api) {
  if (!block) return false;
  if (block.type === "redacted_thinking") return true;
  // Pi can bind a thought signature to the subsequent tool call or text block.
  if (present(block.thoughtSignature) || protectedDetails(block)) return true;
  return ["thinking", "reasoning", "reasoning.encrypted"].includes(block.type) && (block.redacted === true ||
    signedThinkingSignature(block.thinkingSignature, api) ||
    [block.signature, block.encrypted_content, block.encryptedContent, block.data].some(present));
}

// Some adapters carry pi-ai v2 replay metadata outside the visible blocks.
// Trust it only when the recorded model and every block match the envelope.
function protectedReplay({ source, content }) {
  const replay = source?.replayState, response = replay?.response;
  return source?.kind === "model" && response?.kind === "pi-ai" && response.version === 2 &&
    (response.api === "anthropic-messages" || responsesApi(response.api)) &&
    present(source.provider) && present(source.model) && response.provider === source.provider &&
    response.model === source.model && Array.isArray(replay.blocks) && replay.blocks.length === content.length &&
    replay.blocks.every((b, i) => b && b.type === content[i]?.type) &&
    replay.blocks.some(b => b.type === "reasoning" && signedBlock(b, response.api));
}

function protectedMessage(message) {
  if (message?.role !== "assistant") return false;
  if (protectedDetails(message)) return true;
  if (!Array.isArray(message.content)) return false;
  // Google stores a thought signature here. Other APIs use textSignature for ordinary IDs.
  const google = message.api === "google-generative-ai" || message.api === "google-vertex";
  return message.content.some(block => signedBlock(block, message.api) ||
    (google && block?.type === "text" && present(block.textSignature))) || protectedReplay(message);
}

export function appendOnlyReason(mode, model, messages) {
  if (mode === "on") return "forced";
  if (mode === "off") return;
  if (messages.some(protectedMessage)) return "protected-replay";
  const name = String(model?.id ?? "").split("/").at(-1);
  const match = /^gpt-(\d+)(?:\.(\d+))?/i.exec(name);
  if (/^(?:o3|o4)\b/i.test(name) || (match && (+match[1] > 6 || (+match[1] === 6 && +match[2] >= 2)))) {
    if (responsesApi(model?.api)) return "responses";
  }
}
