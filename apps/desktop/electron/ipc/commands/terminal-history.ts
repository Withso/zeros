import { app, safeStorage } from "electron";
import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import {
  isTerminalHistoryKey,
  isTerminalHistoryOutput,
  type TerminalHistoryEntry,
  type TerminalHistoryKey,
  type TerminalHistoryRead,
} from "../../../shared/terminal-history";
import { holdQuitFor } from "../../quit-barrier";
import { terminalHistoryCodec } from "../../terminal-history-codec";
import { TerminalHistoryStore } from "../../terminal-history-store";
import { snapshotLocalTerminals } from "../../terminal-history-snapshot";
import { getMainWindow } from "../events";
import type { CommandHandler } from "../router";

let history: TerminalHistoryStore | undefined;

function store(): TerminalHistoryStore {
  if (!history) {
    history = new TerminalHistoryStore(join(app.getPath("userData"), "terminal-history"), terminalHistoryCodec(safeStorage));
    const expiry = setInterval(() => {
      void history?.expire().catch(() => {});
    }, 60 * 60 * 1000);
    expiry.unref();
    // A stalled disk must not prevent a quit or an update from completing.
    holdQuitFor(() => Promise.race([history!.flushRecency(), delay(3_000, undefined, { ref: false })]));
    app.once("will-quit", () => clearInterval(expiry));
  }
  return history;
}

function validKeys(value: unknown): value is TerminalHistoryKey[] {
  return Array.isArray(value) && value.length <= 20_000 && value.every(isTerminalHistoryKey);
}

function validEntries(value: unknown): value is TerminalHistoryEntry[] {
  return Array.isArray(value) && value.length <= 50 && value.every((record) =>
    isTerminalHistoryKey(record?.key) && isTerminalHistoryOutput(record?.output) &&
    (record.observedAt === undefined || (Number.isSafeInteger(record.observedAt) && record.observedAt >= 0)) &&
    (record.clearGeneration === undefined ||
      (Number.isSafeInteger(record.clearGeneration) && record.clearGeneration > 0)),
  );
}

export const terminalHistory: CommandHandler = async (args, event) => {
  const contents = getMainWindow()?.webContents;
  if (!contents || event.sender !== contents || event.senderFrame !== contents.mainFrame) {
    throw new Error("Terminal history requires the main renderer.");
  }
  switch (args.action) {
    case "clear":
      if (validKeys(args.keys)) return store().clear(args.keys);
      break;
    case "read":
      if (isTerminalHistoryKey(args.key)) {
        const history = store();
        return { output: await history.read(args.key), clearGeneration: history.clearedGeneration(args.key) } satisfies TerminalHistoryRead;
      }
      break;
    case "save":
      if (validEntries(args.entries)) return store().saveAll(args.entries);
      break;
    case "snapshot":
      if (validKeys(args.keys)) return snapshotLocalTerminals(args.keys);
      break;
    case "retain":
      if (validKeys(args.keys)) return store().retain(args.keys);
      break;
    case "remove":
      if (validKeys(args.keys)) return store().remove(args.keys);
      break;
  }
  throw new Error("Invalid terminal history request.");
};
