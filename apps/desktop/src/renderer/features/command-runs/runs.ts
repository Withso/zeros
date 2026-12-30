import { getActiveBridge } from "../../platform/bridge/active-bridge";
import { bridgePtyKill, bridgePtyStopCommand } from "../../platform/bridge/pty-bridge";
import type { RuntimeClient } from "../../platform/bridge/ws-client";
import { onPtyData, onPtyExit, ptyCommand } from "../../platform/pty";
import { onTerminalFoldersCleared } from "../../shell/terminal/terminal-store";
import { onChatsDeleted } from "../../state/deleted-chats";
import { CommandRuns, type SavedCommandRun } from "./command-runs";
import { HiddenSessions } from "./hidden-sessions";
import { followPlace, placeGone, placeOnline, terminalIn, wakePlace } from "./place";

const WINDOW_KEY = "zeros:command-window", RUNS_KEY = "zeros:command-runs", LOCK = "zeros:command-window:";
/** The page before a reload holds its lock until it is gone. */
const RELOAD_MS = 2_000;
/** Long enough for a window that reloads at this moment to have its lock again. */
const INHERIT_MS = 10_000;

const send = (act: (bridge: RuntimeClient) => void): boolean => {
  const bridge = getActiveBridge();
  if (!bridge) return false;
  try { act(bridge); return true; } catch { return false; }
};

const hidden = new HiddenSessions({
  get storage() { return window.localStorage; },
  online: placeOnline,
  follow: (cwd, listener) => followPlace(cwd, listener),
  kill: sessionId => send(bridge => bridgePtyKill(bridge, { sessionId })),
});
let owned = false;
export const commandRuns = new CommandRuns({
  command: ptyCommand,
  stop: sessionId => { send(bridge => bridgePtyStopCommand(bridge, { sessionId })); },
  session: terminalIn, online: placeOnline, gone: placeGone, follow: followPlace, wake: wakePlace, hidden,
  save: runs => {
    if (!owned) return;
    try { window.sessionStorage.setItem(RUNS_KEY, JSON.stringify(runs)); } catch { /* They are plain blocks after a reload. */ }
  },
});

const claim = (name: string, signal?: AbortSignal) => new Promise<boolean>(resolve => {
  // Held for as long as this page lives.
  navigator.locks.request(LOCK + name, { signal }, () => { resolve(true); return new Promise<never>(() => {}); }).catch(() => resolve(false));
});

function saved(): SavedCommandRun[] {
  try {
    const rows: unknown = JSON.parse(window.sessionStorage.getItem(RUNS_KEY) ?? "[]");
    return Array.isArray(rows) ? rows.filter((row: SavedCommandRun) => typeof row?.block?.text === "string" && typeof row.sessionId === "string" &&
      typeof row.cwd === "string" && typeof row.size?.cols === "number") : [];
  } catch { return []; }
}

/** A reload keeps this window's runs. A copy of the window has none of them, and whatever a window left that is gone ends here. */
async function own(): Promise<void> {
  const before = window.sessionStorage.getItem(WINDOW_KEY), reloaded = !!before && await claim(before, AbortSignal.timeout(RELOAD_MS));
  const name = reloaded ? before : crypto.randomUUID();
  if (!reloaded) await claim(name);
  window.sessionStorage.setItem(WINDOW_KEY, name);
  owned = true;
  hidden.own(name);
  if (reloaded) commandRuns.restore(saved());
  hidden.keep(commandRuns.sessions());
  commandRuns.save();
  setTimeout(() => void navigator.locks.query().then(({ held = [] }) => {
    for (const other of hidden.windows()) if (!held.some(lock => lock.name === LOCK + other)) hidden.inherit(other);
  }).catch(() => {}), INHERIT_MS);
}

let started = false;
/** Once, when the app starts. */
export function startCommandRuns(): void {
  if (started) return;
  started = true;
  void onPtyData(event => commandRuns.data(event));
  void onPtyExit(event => commandRuns.exit(event));
  onChatsDeleted(deleted => commandRuns.forget(({ block, folder }) => deleted(block.source, folder)));
  onTerminalFoldersCleared(cleared => commandRuns.forget(({ folder, cwd }) => cleared(folder) || cleared(cwd)));
  if (navigator.locks) void own().catch(() => {});
}
