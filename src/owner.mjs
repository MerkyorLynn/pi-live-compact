// A process can inherit Billion's environment without loading its Pi extension.
function officialSource(info) {
  const path = info?.path?.replaceAll("\\", "/") ?? "";
  return /^npm:billion-context(?:@[^/]+)?$/.test(info?.source ?? "")
    || /(?:^|\/)billion-context\/dist\/agent\/(?:billion-context|pi-native|pi)\.js$/.test(path);
}

function hasBillionRuntime(pi) {
  // Inline mode can disable every slash command. The native adapter installs
  // these process-local markers before the session tool manifest is ready.
  return globalThis[Symbol.for("billion-context.native-fetch-intercept")] === true
    || globalThis[Symbol.for("billion-context.native-ws-intercept")] === true
    || pi.getAllTools?.()?.some(tool => officialSource(tool.sourceInfo))
    || pi.getCommands?.()?.some(({ name, source, sourceInfo }) =>
      source === "extension" && ["acp", "acp-cache", "acp-rule"].includes(name) && officialSource(sourceInfo));
}

export function peerOwner(pi, model, env = process.env) {
  if (pi.getAllTools?.()?.some(tool => tool.name === "penro_context") ||
      pi.getActiveTools?.()?.includes("penro_context") ||
      pi.getCommands?.()?.some(command => command.name === "penro" && command.source === "extension")) return "penro-loop";
  return billionOwner(pi, model, env);
}

export function billionOwner(pi, model, env = process.env) {
  if (env.PI_LIVE_COMPACT_OWNER === "billion") return "explicit";
  if (model?.baseUrl) {
    try {
      const url = new URL(model.baseUrl);
      if (["http:", "https:"].includes(url.protocol) && /^\/bili\/(?:responses\/)?https?:\/\//.test(url.pathname)) return "proxy_route";
    } catch { /* An unrecognized provider route carries no ownership signal. */ }
  }
  if (env.BILLION_CONTEXT_PLUGIN === "0" || env.BILI_NATIVE_PI === "0") return;
  if (env.BILLION_CONTEXT_NATIVE === "pi" && hasBillionRuntime(pi)) return "native_extension";
}
