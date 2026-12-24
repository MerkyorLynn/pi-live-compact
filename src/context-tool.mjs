import { recallShadow } from "./recall.mjs";
import { groupsOf } from "./penro-fold.js";
import { safeSliceStart, textOf } from "./plan.mjs";

const kind = Symbol.for("TypeBox.Kind");
const string = maxLength => ({ [kind]: "String", type: "string", minLength: 1, maxLength });
const integer = { [kind]: "Integer", type: "integer", minimum: 1 };
const array = items => ({ [kind]: "Array", type: "array", items, minItems: 1, maxItems: 8 });
const object = (properties, required) => ({
  [kind]: "Object", type: "object", additionalProperties: false, properties, required,
});

function findGroups(items, controller, args) {
  const queries = args.queries ?? [args.query];
  if (!Array.isArray(queries) || !queries.length || queries.length > 8 ||
      queries.some(q => typeof q !== "string" || !q.trim() || q.length > 512)) throw Error("Expected 1–8 literal queries");
  const groups = groupsOf(items);
  const latest = groups.findLastIndex(g => g.kind === "user");
  const matches = [];
  for (const [index, group] of groups.entries()) {
    if (!group.complete || (index >= latest && !controller.grant?.spans.has(group.id))) continue;
    const text = group.messages.map(m => textOf(m.content)).join("\n");
    const at = queries.map(q => text.indexOf(q)).find(n => n >= 0);
    if (at !== undefined) matches.push({ id: group.id, tokens: group.tokens, cue: safeSliceStart(text.slice(Math.max(0, at - 35)), 160) });
    if (matches.length >= 20) break;
  }
  return { matches };
}

export function contextTool(access) {
  return {
    name: "live_compact_context",
    label: "Live Compact Context",
    description: "Read archived output by ingress:id, cut:id, toolCallId, fold:index, fold:id:catalog or fold:id#L1-L20. Find literal query in a target or queries in completed groups. Only on a current notice, call fold (alias replace) alone with ordered changes.",
    parameters: object({
      action: { ...string(7), enum: ["read", "find", "fold", "replace"] },
      target: string(300), query: string(512), queries: array(string(512)),
      offset: integer, limit: integer, charOffset: integer,
      changes: array(object({ start_id: string(256), end_id: string(256), text: string(32000) }, ["start_id", "text"])),
    }, ["action"]),
    async execute(callId, args, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();
      const { state, controller, items, blocked, persisted } = access(ctx, args.action);
      const sessionId = persisted ? state.sessionId : undefined;
      const reply = details => ({ content: [{ type: "text", text: JSON.stringify(details) }], details });
      if (args.action === "read" || args.action === "find") {
        if (args.action === "find" && controller.grant) controller.grant.retryStep = groupsOf(items).at(-1)?.id;
        if (args.action === "find" && !args.target) {
          if (args.queries) return reply(findGroups(items, controller, args));
          return reply(recallShadow({ pattern: args.query, limit: args.limit }, sessionId, state.shadowPath));
        }
        if (!args.target || (args.action === "find" && !args.query)) throw Error("Missing target or query");
        const { text, ...details } = recallShadow({ ...args, toolCallId: args.target }, sessionId, state.shadowPath);
        if (!details.error) controller.reread(details.toolCallId);
        return { content: [{ type: "text", text: JSON.stringify(details) + (text === undefined ? "" : "\n\n" + text) }], details };
      }
      if (!["fold", "replace"].includes(args.action) || !controller.settings.stageFold) throw Error("Stage fold disabled");
      if (blocked) throw Error(blocked);
      return reply(controller.queue(callId, args.changes, items, state));
    },
  };
}
