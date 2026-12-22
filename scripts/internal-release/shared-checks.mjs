import { posix, win32 } from "node:path";

export const checklist = [
  "installed", "openCode", "paired", "privateLists", "guessedIds", "secondDevice", "sharing", "ownerOnly",
  "concurrentSend", "stop", "takeover", "permission", "sender", "unshare", "approvedRepository", "offline",
  "restart", "untrustedAgent", "noProvider", "terminal", "resumed", "removal", "waitingRemoval", "author", "payer", "history", "lateActions",
];

export function resultFor(platform, observed, completed, cleaned) {
  const checks = Object.fromEntries(checklist.map(key => [key, observed?.[key] === true]));
  return { platform, ok: completed && cleaned && Object.values(checks).every(Boolean), checks, terminalOpened: observed?.terminalOpened === true, cleaned };
}

export function runFolder(platform, parent, id) {
  if (!/^[a-f0-9]{8}$/.test(id)) throw Error("Invalid run");
  const windows = platform === "win32";
  const paths = windows ? win32 : posix;
  if (!paths.isAbsolute(parent)) throw Error("Invalid root");
  if (windows && (!/^[a-z]:\\/i.test(parent) || parent.length > 100 || parent.slice(3).split("\\").some(part =>
    !part || /[. ]$|[<>:"/|?*\x00-\x1f]/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))))
    throw Error("Use a short local Windows path");
  return paths.join(parent, ".zb-" + id);
}

export function providerInTree(rows, root) {
  const descendants = new Set([root]);
  for (;;) {
    const before = descendants.size;
    for (const row of rows) if (descendants.has(row.parent)) {
      if (/(?:^|[\\/])opencode(?:\.exe)?$/i.test(row.name)) return true;
      descendants.add(row.pid);
    }
    if (descendants.size === before) return false;
  }
}
