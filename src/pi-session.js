// Adapted from Penro Loop v1.2.0 integrations/pi.ts by Xiangjin Xie.
// Apache-2.0, see NOTICE and LICENSE-PENRO.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

export function previousSession(path) {
  if (typeof path !== "string" || !path) return;
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    if (!fstatSync(fd).isFile()) return;
    const buffer = Buffer.alloc(65536);
    const first = buffer.toString("utf8", 0, readSync(fd, buffer)).split("\n", 1)[0];
    const header = JSON.parse(first);
    if (header.type === "session" && typeof header.id === "string" && header.id.trim()) return header.id;
  } catch { /* A missing parent has no effect on the child's own history. */ }
  finally { if (fd !== undefined) closeSync(fd); }
}

export const sessionIdOf = manager => manager?.getSessionId?.() ?? manager?.getHeader?.()?.id;

export function forkInfo(manager, event) {
  const header = manager?.getHeader?.();
  const forked = Boolean(header?.parentSession || header?.previousSession || event?.reason === "fork");
  if (!forked) return { forked: false };
  const sources = new Set([header?.parentSession, header?.previousSession, event?.previousSessionFile, event?.previousSession]);
  const id = sessionIdOf(manager);
  // Any readable parent with a reused ID makes both reads and writes unsafe.
  return { forked, isolated: !!id && ![...sources].some(path => previousSession(path) === id) };
}
