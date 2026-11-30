import type { Terminal } from "@xterm/xterm";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { isElectron, onNativeBeforeQuit } from "../../platform/runtime";

const PREFIX = "zeros:local-terminal-output:";
const MAX_ROWS = 200;
const MAX_CHARS = 24 * 1024;
const SAVE_INTERVAL_MS = 500;
const RESTORE_LINE = "── Restored from your last session ──";

interface SavedOutput {
  text: string;
  pid: number;
  restored?: string;
  hasInput?: true;
}

function keyFor(folder: string, sessionId: string): string {
  return PREFIX + JSON.stringify([folder, sessionId]);
}

function isLocalOutput(folder: string): boolean {
  return isElectron() && folder.startsWith("/") && !isCloudWorkspace(folder);
}

function readOutput(key: string): SavedOutput | undefined {
  try {
    const value = JSON.parse(window.localStorage.getItem(key) ?? "null") as Partial<SavedOutput> | null;
    if (
      typeof value?.pid === "number" &&
      typeof value.text === "string" &&
      value.text.length <= MAX_CHARS
    ) {
      return {
        pid: value.pid,
        text: value.text,
        ...(typeof value.restored === "string" && value.restored.length <= MAX_CHARS
          ? { restored: value.restored }
          : {}),
        ...(value.hasInput === true ? { hasInput: true } : {}),
      };
    }
  } catch {
    // An unavailable or invalid snapshot must never block shell startup.
  }
}

function plainText(line: string): string {
  return line.replace(/\p{Cc}/gu, "");
}

function captureOutput(term: Terminal, allowIdleDeduplication: boolean) {
  const buffer = term.buffer.normal;
  let last = buffer.length - 1;
  while (last >= 0 && !buffer.getLine(last)?.translateToString(true)) last--;
  const lines: string[] = [];
  let logicalLine = "";
  for (let index = Math.max(0, last - MAX_ROWS + 1); index <= last; index++) {
    const wrapped = index < last && buffer.getLine(index + 1)?.isWrapped;
    logicalLine += buffer.getLine(index)?.translateToString(!wrapped) ?? "";
    if (wrapped) continue;
    lines.push(plainText(logicalLine));
    logicalLine = "";
  }
  const restoreIndex = lines.lastIndexOf(RESTORE_LINE);
  // Shell prompts can span several logical lines. Match the entire idle
  // screen after the divider against the end of the restored history.
  if (allowIdleDeduplication && restoreIndex > 0 && last === buffer.baseY + buffer.cursorY) {
    const current = lines.slice(restoreIndex + 1);
    const offset = restoreIndex - current.length;
    if (offset >= 0 && current.every((line, index) => line === lines[offset + index])) {
      lines.length = restoreIndex + 1;
    }
  }
  const text = lines
    .filter((line) => line !== RESTORE_LINE)
    .join("\n")
    .slice(-MAX_CHARS)
    .replace(/^[\uDC00-\uDFFF]/u, "");
  return { text, hasRestoreLine: restoreIndex !== -1 };
}

function formatRestore(text: string): string {
  if (!text) return "";
  // A saved grid is text. Only these app-owned SGR sequences reach the parser.
  const rows = text.split("\n").map(plainText).join("\r\n");
  return `\x1b[2m${rows}\r\n${RESTORE_LINE}\x1b[0m\r\n`;
}

export function startLocalTerminalOutput(
  term: Terminal,
  folder: string,
  sessionId: string,
  isTracked: () => boolean,
) {
  if (!isLocalOutput(folder)) return;
  const key = keyFor(folder, sessionId);
  let pid: number | undefined;
  let restored = "";
  let lastSaved: string | undefined;
  let timer: number | undefined;
  let hasInput = false;

  function flush() {
    window.clearTimeout(timer);
    timer = undefined;
    if (pid === undefined || !isTracked()) return;
    const snapshot = captureOutput(term, !hasInput);
    // If clear or scrollback eviction removed the divider, a later attach
    // must not resurrect the older history.
    if (!snapshot.hasRestoreLine) restored = "";
    const record = snapshot.text
      ? JSON.stringify({
        text: snapshot.text,
        pid,
        ...(restored ? { restored } : {}),
        ...(hasInput ? { hasInput: true } : {}),
      })
      : "";
    if (lastSaved === record) return;
    try {
      if (record) window.localStorage.setItem(key, record);
      else window.localStorage.removeItem(key);
      lastSaved = record;
    } catch {
      // Profile storage can be full or unavailable while the terminal stays live.
    }
  }

  const input = term.onData(() => {
    hasInput = true;
  });
  const parsed = term.onWriteParsed(() => {
    if (pid !== undefined) timer ??= window.setTimeout(flush, SAVE_INTERVAL_MS);
  });
  const stopQuitPreparation = onNativeBeforeQuit(async () => {
    if (pid === undefined || !isTracked()) return;
    // xterm writes are queued. Drain bytes already received before saving at quit.
    await new Promise<void>((resolve) => term.write("", resolve));
    flush();
  });

  return {
    get attached() {
      return pid !== undefined;
    },
    attach(info: { pid: number; reattached?: boolean }) {
      const saved = readOutput(key);
      pid = info.pid;
      if (info.reattached) {
        // The live mirror supplies this shell's output. Keep only the history
        // that preceded it, so a remount never duplicates live scrollback.
        // A freshly launched native PTY reports 0 until the host assigns its PID.
        if (saved && (saved.pid === pid || saved.pid === 0)) {
          restored = saved.restored ?? "";
          // The new view has not seen input already sent to this live shell.
          hasInput ||= saved.hasInput === true;
        } else {
          restored = "";
        }
      } else {
        restored = saved?.text ?? "";
      }
      return formatRestore(restored);
    },
    dispose() {
      stopQuitPreparation();
      input.dispose();
      parsed.dispose();
      flush();
      pid = undefined;
    },
  };
}

export function removeLocalTerminalOutput(folder: string, sessionId: string): void {
  if (!isLocalOutput(folder)) return;
  try {
    window.localStorage.removeItem(keyFor(folder, sessionId));
  } catch {
    // The profile storage may be unavailable.
  }
}

export function clearLocalTerminalOutput(folderWasRemoved: (folder: string) => boolean): void {
  if (!isElectron()) return;
  try {
    const storage = window.localStorage;
    for (let index = storage.length - 1; index >= 0; index--) {
      const key = storage.key(index);
      if (!key?.startsWith(PREFIX)) continue;
      const identity: unknown = JSON.parse(key.slice(PREFIX.length));
      if (Array.isArray(identity) && typeof identity[0] === "string" && folderWasRemoved(identity[0])) {
        storage.removeItem(key);
      }
    }
  } catch {
    // The profile storage may be unavailable.
  }
}
