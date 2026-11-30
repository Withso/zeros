import { realpath } from "node:fs/promises";
import {
  isTerminalHistoryKey,
  TERMINAL_HISTORY_CHARS,
  TERMINAL_HISTORY_SNAPSHOT_PATH,
  type TerminalHistoryKey,
  type TerminalHistorySnapshot,
} from "../shared/terminal-history";
import { currentLocalToken, currentPort } from "./sidecar";

export async function snapshotLocalTerminals(keys: TerminalHistoryKey[]): Promise<TerminalHistorySnapshot[]> {
  const port = currentPort();
  if (port === null || keys.length === 0) return [];
  const token = currentLocalToken();
  const signal = AbortSignal.timeout(2_500);
  const result: TerminalHistorySnapshot[] = [];
  for (let index = 0; index < keys.length && !signal.aborted; index += 16) {
    const group = await Promise.all(keys.slice(index, index + 16).map(async ({ folder, id }) => {
      try {
        const url = new URL(TERMINAL_HISTORY_SNAPSHOT_PATH, `http://127.0.0.1:${port}`);
        url.searchParams.set("id", id);
        const res = await fetch(url, {
          headers: { "x-zeros-engine-token": token },
          redirect: "error",
          signal,
        });
        if (!res.ok) return;
        const value: unknown = await res.json();
        if (!isTerminalHistoryKey(value) || value.id !== id) return;
        const { pid, text, observedAt } = value as TerminalHistorySnapshot;
        if (!Number.isSafeInteger(pid) || pid < 0 || typeof text !== "string" || text.length > TERMINAL_HISTORY_CHARS) return;
        if (!Number.isSafeInteger(observedAt) || observedAt < 0) return;
        if (folder !== value.folder && await realpath(folder) !== value.folder) return;
        return { folder, id, pid, text, observedAt };
      } catch {
        // A closing or replaced engine can lose an individual snapshot.
      }
    }));
    for (const item of group) {
      if (item) result.push(item);
    }
  }
  return result;
}
