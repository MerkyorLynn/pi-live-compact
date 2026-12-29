// Adapted from Penro Loop v1.2.0 integrations/pi.ts by Xiangjin Xie.
// Apache-2.0, see NOTICE and LICENSE-PENRO.
import { resolvePreset } from "./penro-presets.js";
import { isPersisted, savePreferences } from "./shadow.mjs";

const key = "live-compact";
const tokens = n => Math.abs(n) < 1000 ? String(n) : Number((n / 1000).toFixed(1)) + "K";
// Keep the environment default out of the saved session preferences.
const showStatusbar = state => state.statusbar ?? state.penro.settings.statusbar;

function lines(state, compact = false) {
  const { stats, settings, policy, window, latest, grant } = state.penro;
  const mode = !settings.ingressOffload && !settings.stageFold ? "classic" : settings.localCut ? "hybrid" : "penro";
  const badge = state.owner ? "standby" : state.enabled === false ? "disabled" : state.frozen ? "frozen" : state.appendOnly ? "append-only" : grant ? "notice" : mode;
  const title = "Live Compact [" + mode + "/" + settings.preset + "]" + (badge === mode ? "" : " " + badge) +
    (state.penro.foldPaused() ? " L3-paused" : state.penro.stalled() ? " no-progress" : "");
  const cache = stats.input ? Math.round(100 * stats.cached / stats.input) + "%" : "—";
  if (compact) return [
    title.replace("Live Compact ", "LC"),
    tokens(latest) + "/" + tokens(window) + " (peak " + tokens(stats.peak) + ")",
    "saved " + tokens(stats.saved), "cache " + cache, "L2 " + stats.cuts, "L3 " + stats.folds,
    "native " + stats.native, "offload " + stats.offloads, "τ=" + policy.getReuseTau().toFixed(1),
    "offload_q=" + policy.getOffloadPrior().toFixed(4), "miss=" + stats.miss, "reread=" + stats.reread,
  ].join(" ");
  return [
    title + " · active " + tokens(latest) + "/" + tokens(window) + " (peak " + tokens(stats.peak) +
      ") · saved " + tokens(stats.saved) + " · cache " + cache,
    "L2 cuts " + stats.cuts + " · L3 folds " + stats.folds + " (" + stats.foldCalls + (stats.foldCalls === 1 ? " call)" : " calls)") + " · native " + stats.native + " · L1 offload " + stats.offloads,
    "τ=" + policy.getReuseTau().toFixed(1) + " · offload_q=" + policy.getOffloadPrior().toFixed(4) +
      " · miss=" + stats.miss + " · reread=" + stats.reread,
  ];
}

export function clearUi(ui, state) {
  if (!state.penro || state.owner) return;
  if (showStatusbar(state)) ui?.setStatus?.(key, undefined);
  if (state.panel) ui?.setWidget?.(key, undefined);
}

export function refreshUi(ctx, state) {
  if (!ctx?.ui || !state.penro || state.owner) return;
  if (showStatusbar(state)) ctx.ui.setStatus?.(key, lines(state, true));
  if (state.panel) ctx.ui.setWidget?.(key, lines(state));
}

export function registerControls(pi, access) {
  const usage = "/live-compact status | help | statusbar on|off | status-bar on|off | panel on|off | widget on|off | preset latest|paper-v1|experimental | freeze | unfreeze | disable | enable";
  pi.registerCommand?.(key, {
    description: usage,
    async handler(args, ctx) {
      const state = access(ctx);
      const cmd = args.trim().replace(/\s+/g, " ");
      const value = cmd.split(" ")[1];
      const visible = !state.owner && showStatusbar(state);
      const visibility = "statusbar " + (visible ? "on" : "off");
      const controls = "session " + (state.enabled === false ? "disabled" : "enabled") +
        " · freeze " + (state.frozen ? "on" : "off");
      let message = [usage, controls, visibility].join("\n");
      let save = false;
      if (state.owner) message = "Live Compact standby (" + state.owner + ") · " + visibility + (cmd === "help" ? "\n" + usage : "");
      else if (!cmd || cmd === "status") message = [...lines(state), controls, visibility].join("\n");
      else if (/^status-?bar (on|off)$/.test(cmd)) {
        state.statusbar = value === "on";
        if (visible && !state.statusbar) ctx.ui?.setStatus?.(key, undefined);
        message = "Live Compact statusbar " + value;
        save = true;
      } else if (/^(panel|widget) (on|off)$/.test(cmd)) {
        state.panel = value === "on";
        if (!state.panel) ctx.ui?.setWidget?.(key, undefined);
        message = "Live Compact panel " + value;
        save = true;
      } else if (/^preset (latest|paper-v1|experimental|vnext)$/.test(cmd) || /^(freeze|unfreeze|disable|enable)$/.test(cmd)) {
        if (value) {
          state.preset = resolvePreset(value);
          state.penro.setPreset(state.preset);
          access(ctx);
          message = "Live Compact preset " + state.preset;
        } else {
          if (cmd === "disable" || cmd === "enable") {
            state.enabled = cmd === "enable";
            message = "Live Compact " + (state.enabled ? "enabled" : "disabled") +
              (state.frozen ? " (frozen)" : "");
          } else {
            state.frozen = cmd === "freeze";
            message = "Live Compact " + (state.frozen ? "frozen" : "unfrozen");
          }
          state.penro.invalidate();
          state.penro.resetProgress();
          state.penro.prepared = undefined;
          state.penro.lastRead.clear();
          state.pending = [];
        }
        save = true;
      }
      if (save && (!isPersisted(ctx.sessionManager) || !savePreferences(state.sessionId, state.shadowPath, state))) {
        message += " (memory only)";
      }
      refreshUi(ctx, state);
      ctx.ui?.notify?.(message, "info");
      return message;
    },
  });
}
