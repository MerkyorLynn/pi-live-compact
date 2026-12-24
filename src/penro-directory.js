// Derived from Penro Loop by Xiangjin Xie. Apache-2.0, see NOTICE and LICENSE-PENRO.
import { estimateTokens, isCard, safeSliceStart, textOf } from "./plan.mjs";
import { readable } from "./penro-structure-view.js";
import { validArchiveId } from "./penro-ids.js";

export function checkpointId(message) {
  if (message.role !== "assistant") return;
  return /\n\[shadow:fold:([a-f0-9-]+)\]\n<penro_directory>\n/.exec(textOf(message.content))?.[1];
}

// Compute the same line map at write and read from the verified Pi messages.
// Keep only direct edges to older directories, never flatten their descendants.
export function directory(messages, target, structured = true) {
  const links = new Set();
  const spans = [];
  const lines = [];
  let first = 1;
  let tokens = 0;
  let label;
  function flush() {
    if (!tokens) return;
    spans.push(`- ${label} [~${tokens} tok] → ${target}#L${first}-L${lines.length}`);
    first = lines.length + 1;
    tokens = 0;
  }
  for (const message of messages) {
    const child = checkpointId(message);
    if (child) links.add(`- Earlier stage → fold:${child}:catalog`);
    const id = message.toolCallId;
    if (message.role === "toolResult" && validArchiveId("ingress", id)) {
      const pointer = `[shadow:ingress:${id}]`;
      if (textOf(message.content).includes(pointer)) links.add("- " + pointer);
      if (isCard(message.content)) links.add(`- [shadow:cut:${id}]`);
    }
    const body = structured ? readable(message.content) : message.content.map(b => b.type === "text" ? b.text : JSON.stringify(b)).join("\n");
    for (let line of [message.role + (id ? " " + id : ""), ...body.split("\n")]) {
      do {
        let part = safeSliceStart(line, 6000);
        while (estimateTokens(part) > 1950) part = safeSliceStart(part, Math.ceil(part.length / 2));
        const cost = estimateTokens(part) + 1;
        if (tokens + cost > 2000) flush();
        if (!tokens) label = message.role + (validArchiveId("ingress", id) ? " " + id : "");
        tokens += cost;
        lines.push(part);
        line = line.slice(part.length);
      } while (line);
    }
  }
  flush();
  const entries = [...links, ...spans];
  const inline = [`- ${target}:catalog`];
  for (const entry of entries) {
    if (estimateTokens([...inline, entry].join("\n")) > 760) break;
    inline.push(entry);
  }
  return {
    transcript: lines.join("\n"),
    catalog: entries.join("\n"),
    text: "<penro_directory>\n" + inline.join("\n") + "\n</penro_directory>",
  };
}
