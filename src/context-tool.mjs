import { matchWindow, MAX_QUERY_CHARS, recallShadow } from "./recall.mjs";
import { groupsOf } from "./penro-fold.js";
import { textOf } from "./plan.mjs";

const kind = Symbol.for("TypeBox.Kind");
const string = maxLength => ({ [kind]: "String", type: "string", minLength: 1, maxLength });
const integer = { [kind]: "Integer", type: "integer", minimum: 1 };
const array = items => ({ [kind]: "Array", type: "array", items, minItems: 1, maxItems: 8 });
const object = (properties, required) => ({
  [kind]: "Object", type: "object", additionalProperties: false, properties, required,
});

function withHint(result, controller, explicitLimit) {
  return !explicitLimit && controller?.settings?.preset !== "paper-v1" && (result.matches ?? result.hits)?.length === 20
    ? { ...result, truncated: true, hint: "20 matches reached. Narrow the query or specify a target and line range." }
    : result;
}

function findGroups(items, controller, args) {
  const queries = args.queries ?? [args.query];
  if (!Array.isArray(queries) || !queries.length || queries.length > 8 ||
      queries.some(q => typeof q !== "string" || !q.trim() || q.length > MAX_QUERY_CHARS)) throw Error("Expected 1–8 literal queries");
  const paper = controller.settings.preset === "paper-v1";
  const groups = groupsOf(items);
  const latest = groups.findLastIndex(g => g.kind === "user");
  const matches = [];
  for (const [index, group] of groups.entries()) {
    if (!group.complete || (index >= latest && !controller.grant?.spans.has(group.id))) continue;
    const text = group.messages.map(m => textOf(m.content)).join("\n");
    const query = queries.find(q => text.includes(q));
    if (query !== undefined) {
      if (matches.length >= 20) {
        if (paper) throw Error("More than 20 matches; narrow queries.");
        return { matches, truncated: true, hint: "20 matches reached. Narrow the query or specify a target and line range." };
      }
      const at = text.indexOf(query);
      const start = at ? text.lastIndexOf("\n", at - 1) + 1 : 0;
      const end = text.indexOf("\n", at + query.length);
      const body = text.slice(start, end < 0 ? undefined : end);
      const column = at - start;
      const { preview, ...position } = matchWindow(body, column, query.length, body.includes(query, column + 1));
      matches.push({ id: group.id, tokens: group.tokens, line: text.slice(0, at).split("\n").length, ...position, cue: preview });
    }
  }
  return withHint({ matches }, controller, args.limit !== undefined);
}

export function contextTool(access) {
  return {
    name: "live_compact_context",
    label: "Live Compact Context",
    executionMode: "sequential",
    description: "Read archived output by ingress:id, cut:id, toolCallId, fold:index, fold:id:catalog or fold:id#L1-L20. Find literal query in a target or queries in completed groups. Only on a current notice, call fold (alias replace) alone with ordered changes. Use text:null to delete whole groups. For disjoint summary merges, delete earlier summaries and put the merged state on the later span.",
    parameters: object({
      action: { ...string(7), enum: ["read", "find", "fold", "replace"] },
      target: string(300), query: string(MAX_QUERY_CHARS), queries: array(string(MAX_QUERY_CHARS)),
      offset: integer, limit: integer, charOffset: integer,
      changes: array(object({
        start_id: { ...string(256), description: 'First group ID from the current notice. For A..B use {start_id: "A", end_id: "B"}. For one group use its ID and omit end_id.' },
        end_id: { ...string(256), description: 'Last group ID, inclusive ("B" in A..B). Omit for a single group. Stay inside one listed block. Its range includes every adjacent group between the endpoints.' },
        text: { [kind]: "Union", anyOf: [string(32000), { [kind]: "Null", type: "null" }] },
        correction: { [kind]: "Boolean", type: "boolean", description: "Experimental only. Append a factual correction for one summary at the tail." },
        override: { [kind]: "Boolean", type: "boolean", description: "Experimental only. Permit a non-shrinking rewrite of one summary in place." },
      }, ["start_id", "text"])),
    }, ["action"]),
    async execute(callId, args, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();
      const { state, controller, items, blocked, persisted } = access(ctx, args.action);
      const sessionId = persisted ? state.sessionId : undefined;
      const reply = details => ({ content: [{ type: "text", text: JSON.stringify(details) }], details });
      if (args.action === "read" || args.action === "find") {
        if (args.action === "find" && !args.target) {
          if (args.queries) return reply(findGroups(items, controller, args));
          return reply(withHint(recallShadow({ pattern: args.query, limit: args.limit }, sessionId, state.shadowPath), controller, args.limit !== undefined));
        }
        if (!args.target || (args.action === "find" && !args.query)) throw Error("Missing target or query");
        const result = recallShadow({ ...args, toolCallId: args.target }, sessionId, state.shadowPath, {
          onRead: blocked ? undefined : (target, source) => controller.recordRecall(target, source),
        });
        const { text, ...details } = withHint(result, controller, args.action !== "find" || args.limit !== undefined);
        return { content: [{ type: "text", text: JSON.stringify(details) + (text === undefined ? "" : "\n\n" + text) }], details };
      }
      if (!["fold", "replace"].includes(args.action) || !controller.settings.stageFold) throw Error("Stage fold disabled");
      if (blocked) throw Error(blocked);
      return reply(controller.queue(callId, args.changes, items, state));
    },
  };
}
