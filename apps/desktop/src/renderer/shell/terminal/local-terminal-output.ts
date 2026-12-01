import type { IMarker, Terminal } from "@xterm/xterm";
import {
  isTerminalHistoryKey,
  joinTerminalHistory,
  readTerminalHistoryCells,
  stripTerminalControls,
  terminalHistoryKey,
  type TerminalHistoryEntry,
  type TerminalHistoryKey,
  type TerminalHistoryOutput,
  type TerminalHistorySnapshot,
} from "../../../../shared/terminal-history";
import { isElectron, nativeInvoke, onNativeBeforeQuit } from "../../platform/runtime";

const LEGACY_PREFIX = "zeros:local-terminal-output:";
const SAVE_INTERVAL_MS = 10_000;
const RESTORE_LINE = "── Restored from your last session ──";
type RowRange = { start?: IMarker; end?: IMarker };
const quitFlushes = new Set<() => Promise<void>>();

async function readOutput(key: TerminalHistoryKey): Promise<TerminalHistoryOutput | undefined> {
  return nativeInvoke<TerminalHistoryOutput>("terminal_history", { action: "read", key })
    .catch(() => undefined);
}

async function save(entries: TerminalHistoryEntry[]): Promise<boolean> {
  if (entries.length === 0) return true;
  return nativeInvoke("terminal_history", { action: "save", entries }).then(() => true, () => false);
}

function purgeLegacyOutput() {
  try {
    const storage = window.localStorage;
    for (let index = storage.length - 1; index >= 0; index--) {
      try {
        const key = storage.key(index);
        if (key?.startsWith(LEGACY_PREFIX)) storage.removeItem(key);
      } catch { /* Continue with other keys. */ }
    }
  } catch { /* Profile storage unavailable. */ }
}

export function initializeLocalTerminalOutput(sessions: () => TerminalHistoryKey[]) {
  if (!isElectron()) return () => {};
  purgeLegacyOutput();
  retainLocalTerminalOutputs(sessions());
  return onNativeBeforeQuit(async () => {
    await Promise.all([...quitFlushes].map((flush) => flush()));
    const keys = sessions();
    if (keys.length === 0) return;
    const mirrors = await nativeInvoke<TerminalHistorySnapshot[]>("terminal_history", {
      action: "snapshot", keys,
    }).catch(() => []);
    const entries = await Promise.all(mirrors.map(async ({ folder, id, pid, text, observedAt }) => {
      const key = { folder, id };
      const saved = await readOutput(key);
      const sameShell = saved && (saved.pid === pid || saved.pid === 0);
      const prefix = !saved ? "" : sameShell ? saved.text.slice(0, saved.prefixLength) : saved.text;
      return { key, output: joinTerminalHistory(prefix, text, sameShell ? saved.hasInput : false, pid), observedAt };
    }));
    const tracked = new Set(sessions().map(terminalHistoryKey));
    for (let index = 0; index < entries.length; index += 50) {
      await save(entries.slice(index, index + 50).filter(({ key }) => tracked.has(terminalHistoryKey(key))));
    }
  });
}

function captureOutput(term: Terminal, currentStart: IMarker | undefined, divider: RowRange | undefined, status: RowRange[]) {
  const boundary = currentStart?.line ?? -1;
  const dividerEnd = divider?.end?.line ?? -1;
  const dividerStart = divider?.start?.line ?? -1;
  return readTerminalHistoryCells(term.buffer.normal, (index) => {
    if ((index >= dividerStart && index < dividerEnd) ||
        status.some(({ start, end }) => start && end && index >= start.line && index < end.line)) return;
    return index < boundary ? "prefix" : "current";
  });
}

export function startLocalTerminalOutput(
  term: Terminal,
  folder: string,
  id: string,
  isTracked: () => boolean,
  isVisible: () => boolean,
) {
  const key = { folder, id };
  if (!isElectron() || !isTerminalHistoryKey(key)) return;
  let pid: number | undefined;
  let lastSaved: TerminalHistoryOutput | undefined;
  let timer: number | undefined;
  let hasInput = false;
  let disposed = false;
  let quitPrepared = false;
  let readyForCapture = false;
  let attaching: Promise<void> | undefined;
  let observedAt: number | undefined;
  let currentStart: IMarker | undefined;
  let divider: RowRange | undefined;
  let status: RowRange[] = [];

  const drain = () => new Promise<void>((resolve) => term.write("", resolve));
  function capture() {
    if (pid === undefined || observedAt === undefined || !readyForCapture || !isTracked()) return;
    const { prefix, current } = captureOutput(term, currentStart, divider, status);
    return joinTerminalHistory(prefix, current, hasInput, pid);
  }
  async function remember(output?: TerminalHistoryOutput, timestamp = observedAt) {
    if (!output || (lastSaved?.text === output.text && lastSaved.pid === output.pid &&
        lastSaved.prefixLength === output.prefixLength && lastSaved.hasInput === output.hasInput)) return;
    lastSaved = output;
    if (!await save([{ key, output, observedAt: timestamp }]) && lastSaved === output) lastSaved = undefined;
  }
  function flush() {
    window.clearTimeout(timer);
    timer = undefined;
    return remember(capture());
  }
  const prepareQuit = async () => {
    quitPrepared = true;
    await attaching;
    if (pid === undefined) return;
    await drain();
    if (!disposed) await flush();
  };
  quitFlushes.add(prepareQuit);
  const parsed = term.onWriteParsed(() => {
    if (quitPrepared || pid === undefined || observedAt === undefined || !isVisible()) return;
    timer ??= window.setTimeout(() => {
      timer = undefined;
      if (!quitPrepared && isVisible()) void flush();
    }, SAVE_INTERVAL_MS);
  });
  function writeAppRow(text: string): RowRange {
    const range: RowRange = {};
    term.write("", () => { range.start = term.registerMarker(0); });
    term.write(`${text}\r\n`, () => { range.end = term.registerMarker(0); });
    return range;
  }

  async function attach(info: { pid: number; reattached?: boolean; replay?: string; replayObservedAt?: number }) {
    const keepScrollback = pid !== undefined && !info.reattached;
    if (pid !== undefined) await drain();
    if (disposed) return;
    if (keepScrollback && term.buffer.active.type === "alternate") {
      // A full-screen process can exit without releasing its alternate buffer.
      term.write("\x1b[?1047l\x1b[0m\r\n");
      await drain();
      if (disposed) return;
    }
    const captured = capture();
    const saved = captured ?? await readOutput(key);
    if (disposed) return;
    if (!captured) lastSaved = saved;
    const sameShell = saved && (saved.pid === info.pid || saved.pid === 0);
    const previousObservation = observedAt;
    const replayObservedAt = info.reattached && info.replay ? info.replayObservedAt : undefined;
    observedAt = typeof replayObservedAt === "number" && Number.isSafeInteger(replayObservedAt) &&
      replayObservedAt >= 0 ? replayObservedAt : undefined;
    const history = !saved ? "" : !info.reattached ? saved.text.replace(/\n+$/u, "")
      : sameShell ? saved.text.slice(0, saved.prefixLength) : "";
    pid = info.pid;
    hasInput = info.reattached === true && (sameShell ? saved.hasInput : false);
    readyForCapture = false;
    if (keepScrollback) {
      currentStart = term.registerMarker(0);
    } else {
      term.reset();
      divider = undefined;
      status = [];
      currentStart = undefined;
      if (history) {
        const rows = stripTerminalControls(history).replaceAll("\n", "\r\n");
        term.write(`\x1b[2m${rows}\r\n`);
        divider = writeAppRow(`${RESTORE_LINE}\x1b[0m`);
      }
    }
    if (info.reattached && info.replay) {
      if (divider) {
        await drain();
        if (disposed) return;
        // The mirror uses positions relative to the viewport. Move the dimmed
        // rows into scrollback before replaying into an empty viewport.
        term.write(`${"\r\n".repeat(term.rows - 1)}\x1b[H`);
      }
      term.write(info.replay);
    }
    if (isTracked()) {
      // Record the new generation before unmount can race the queued screen writes.
      const initial = info.reattached && sameShell
        ? { ...saved, pid }
        : joinTerminalHistory(history, "", hasInput, pid);
      void remember(initial, previousObservation);
    }
    term.write("", () => {
      if (!keepScrollback) currentStart = divider?.end;
      readyForCapture = true;
    });
  }

  return {
    noteOutput() {
      observedAt = Date.now();
    },
    noteInput() {
      hasInput = true;
    },
    writeStatus(text: string) {
      status = status.filter(({ end }) => !end?.isDisposed);
      status.push(writeAppRow(text));
    },
    attach(info: Parameters<typeof attach>[0]) {
      attaching = attach(info);
      return attaching;
    },
    dispose() {
      disposed = true;
      quitFlushes.delete(prepareQuit);
      parsed.dispose();
      if (quitPrepared) window.clearTimeout(timer);
      else void flush();
    },
  };
}

export function retainLocalTerminalOutputs(keys: TerminalHistoryKey[]): void {
  if (!isElectron()) return;
  void nativeInvoke("terminal_history", { action: "retain", keys }).catch(() => {});
}

export async function clearLocalTerminalOutputs(keys: TerminalHistoryKey[]): Promise<void> {
  if (await nativeInvoke<boolean>("terminal_history", { action: "clear", keys }) !== true) {
    throw new Error("Could not clear terminal history.");
  }
  purgeLegacyOutput();
}

export function removeLocalTerminalOutput(folder: string, id: string): void {
  const key = { folder, id };
  if (!isElectron() || !isTerminalHistoryKey(key)) return;
  void nativeInvoke("terminal_history", { action: "remove", keys: [key] }).catch(() => {});
}
