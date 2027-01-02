import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface LocalLifetime {
  independent: boolean;
  root: string;
  revoked?: string;
}

function macIdentity(): string {
  const output = execFileSync("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
    encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "ignore"],
  });
  const uuid = /"IOPlatformUUID"\s*=\s*"([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})"/i.exec(output)?.[1];
  if (!uuid) throw new Error("Missing computer identity");
  return uuid;
}

export function lifetimeStore(data: string, machine = macIdentity) {
  const file = path.join(data, "engine-lifetime.json");
  let uuid: string | undefined;
  const encode = ({ independent, root, revoked }: LocalLifetime) => {
    const directory = fs.realpathSync(data);
    const stat = fs.statSync(directory, { bigint: true });
    const binding = createHash("sha256").update(JSON.stringify([
      uuid ??= machine(), process.getuid?.(), directory, String(stat.ino), process.env.ZEROS_INSTANCE, root, independent, revoked,
    ])).digest("hex");
    return JSON.stringify({ version: 1, binding, independent, root, revoked });
  };
  const read = (): LocalLifetime | null => {
    try {
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.size > 8192 || st.nlink !== 1 || st.uid !== process.getuid?.() || st.mode & 0o077) return null;
        const raw = fs.readFileSync(fd, "utf8");
        const { independent, root, revoked } = JSON.parse(raw);
        if (revoked !== undefined && (independent || typeof revoked !== "string" || !/^[a-f0-9-]{36}$/.test(revoked))) return null;
        if (typeof independent !== "boolean" || typeof root !== "string" || !path.isAbsolute(root) ||
            raw !== encode({ independent, root, revoked })) return null;
        return { independent, root, revoked };
      } finally { fs.closeSync(fd); }
    } catch { return null; }
  };
  const commit = (choice: LocalLifetime): LocalLifetime | null => {
    const temporary = file + "." + randomUUID() + ".tmp";
    try {
      const bytes = encode(choice);
      const fd = fs.openSync(temporary, "wx", 0o600);
      try {
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.renameSync(temporary, file);
      const parent = fs.openSync(data, "r");
      try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
      return choice;
    } catch {
      try { fs.unlinkSync(temporary); } catch { /* absent after rename */ }
      // A directory sync failure can follow a successful rename.
      console.warn("[Zeros] Could not confirm the Local engine preference. Using the stored choice.");
      return read();
    }
  };
  return { read, commit };
}

/** Set by a window whose engine can outlive it: starting that engine again only attaches to it. */
export const localLifetime: { restart?: (root: string) => Promise<number> } = {};

type Child = import("node:child_process").ChildProcess;
type Outcome = "stopped" | "busy" | "failed" | "lost" | "timeout";

/** One private channel per generation. A normal detach or process exit
 * alone says nothing about a checkpoint, seal or owner release. */
export function lifetimeChannel(child: Child, sidecar = false) {
  let ready = false;
  let pending = false;
  let confirmed = false;
  let draining = false;
  let answer: Promise<Outcome> | undefined;
  let receive: ((outcome: Outcome) => void) | undefined;
  const opened = performance.now();
  return {
    child,
    get pending() { return pending; },
    /** The engine has said that it is idle and stops. */
    get draining() { return draining; },
    /** Resolves once the last question is answered or timed out. */
    get answer() { return answer; },
    vault: sidecar ? { receipt: undefined as string | undefined } : undefined,
    accept(line: string) {
      if (line === '{"type":"engine.lifetimeReady"}') ready = true;
      else if (line === '{"type":"engine.lifetimeBusy"}' || line === '{"type":"engine.lifetimeFailed"}') {
        pending = false;
        receive?.(line.includes("Busy") ? "busy" : "failed");
      } else if (line === '{"type":"engine.lifetimeDraining"}' && pending) draining = true;
      else if (line === '{"type":"engine.lifetimeStopped"}' && pending) confirmed = true;
      else return false;
      return true;
    },
    stop(waitOnly = false): Promise<Outcome> {
      if ((!pending && !child.stdin?.writable) || child.exitCode !== null || child.signalCode !== null)
        return Promise.resolve("lost");
      // The window's own engine can be in use a moment before it listens here.
      if (!ready) return Promise.resolve(sidecar && performance.now() - opened < 30_000 ? "busy" : "lost");
      answer = new Promise(resolve => {
        const closed = (code: number | null) => finish(confirmed && code === 0 ? "stopped" : draining ? "failed" : "lost");
        const finish = (result: Outcome) => {
          clearTimeout(timer);
          child.off("close", closed);
          receive = undefined;
          resolve(result);
        };
        const timer = setTimeout(() => {
          if (child.exitCode !== null || child.signalCode !== null) closed(child.exitCode);
          else finish("timeout");
        }, 30_000);
        receive = finish;
        child.once("close", closed);
        // Timing out releases the spawn queue, not the in-flight shutdown.
        pending = true;
        if (!waitOnly && !draining && !confirmed) child.stdin?.write('{"type":"host.changeLifetime"}\n');
      });
      return answer;
    },
  };
}
