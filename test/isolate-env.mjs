import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (!process.env.PI_LIVE_COMPACT_LOG) {
  const dir = mkdtempSync(join(tmpdir(), "pi-lc-test-log-"));
  process.env.PI_LIVE_COMPACT_LOG = join(dir, "events.jsonl");
  process.env.PI_LIVE_COMPACT_SHADOW ??= join(dir, "shadow");
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
}
