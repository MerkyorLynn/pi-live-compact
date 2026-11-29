// A process can inherit Billion's environment without loading its Pi extension.
function hasBillionCommands(pi) {
  return pi.getCommands?.().some(({ name, source, sourceInfo }) => {
    if (source !== "extension" || !["acp", "acp-cache", "acp-rule"].includes(name)) return false;
    const path = sourceInfo?.path?.replaceAll("\\", "/") ?? "";
    return /^npm:billion-context(?:@[^/]+)?$/.test(sourceInfo?.source ?? "")
      || /(?:^|\/)billion-context\/dist\/agent\/(?:billion-context|pi-native|pi)\.js$/.test(path);
  }) ?? false;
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
  if (env.BILLION_CONTEXT_NATIVE === "pi" && hasBillionCommands(pi)) return "native_extension";
}
