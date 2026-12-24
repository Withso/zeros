// What the machines of the Relay journey hand each other: private files in one
// folder, written whole and removed as they are read.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { z } from "zod";
import type { RelayInvitationSchema } from "@zeros/protocol/relay/pairing";
import type { RemoteCapability } from "@zeros/protocol/remote-host";

export const REPOSITORY = "web";
export const GRANT: RemoteCapability[] = ["read", "edit", "create-workspace", "terminal", "run-agent"];
/** Files the device writes in its own workspace: the owner's cue, carried by the product instead of by a person. */
export const CUES = { restart: "journey-restart", revoke: "journey-revoke" } as const;

/** Written by the host. `until`: when its window closes, by its own clock. */
export interface Invited { invitation: z.infer<typeof RelayInvitationSchema>; platform: NodeJS.Platform; until: number }
/** By clicks: the line `zeros host invite` printed, for a person to paste. */
export interface Pasted { text: string; platform: NodeJS.Platform; until: number }
/** By clicks these are typed in the workspace's own terminal. */
export const TYPED = { note: "in-terminal.txt", away: "journey-away", finish: "journey-finish" } as const;

/** By the app once Cursor's first installation was cancelled, then by the computer once it has looked at what is left. */
export const CANCELLED = "cursor-cancelled.json", CLEAN = "cursor-clean.json";

/** The messages that make the agent ask for a pull request, and its words. */
export const PULL = {
  ask: "Open a pull request.", again: "Put the new edit on GitHub as well.", empty: "Open one for this unchanged workspace.",
  title: "Zeros check: open a pull request", second: "Zeros check: a second commit", nothing: "Zeros check: nothing to open", body: "Made by a test of Zeros. It can be closed.",
} as const;
/** What the agent heard, once for each time it asked. */
export interface Answered { text: string }

/** Written by the app's machine once the app shows the comparison code. */
export interface Confirmed { code: string }

const windows = process.platform === "win32";
/** This account's own, with none of `others` allowed to anyone else. */
const isOwn = (stat: { uid: number; mode: number }, others: number) => windows || (stat.uid === process.getuid!() && (stat.mode & others) === 0);

/** One text's print, however a shell wrote it: PowerShell writes UTF-16. */
export const printOf = (text: string) => createHash("sha256").update(text.replace(/[^\x21-\x7e]/g, "")).digest("hex");

/** Waits, or fails with the signal's own reason once it ends. */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout>;
  return before(signal, new Promise<void>(resolve => { timer = setTimeout(resolve, ms); })).finally(() => clearTimeout(timer));
}

export function handover(folder: string) {
  const held = lstatSync(folder);
  if (!held.isDirectory() || !isOwn(held, 0o022)) throw new Error("The handover folder must be this account's, and writable by it alone.");
  return {
    write(name: string, value: unknown) {
      const temp = join(folder, `.${randomUUID()}.tmp`);
      writeFileSync(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
      renameSync(temp, join(folder, name));
    },
    /** Waits for the file, however it arrives: one still being copied, or not private yet, is left until it is. */
    async take<T>(name: string, signal: AbortSignal, say: (line: string) => void = () => {}): Promise<T> {
      const file = join(folder, name);
      let said = false;
      for (;; await pause(250, signal)) {
        signal.throwIfAborted();
        let fd: number;
        try { fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); } catch { continue; }
        let value: T;
        try {
          const stat = fstatSync(fd);
          if (!stat.isFile() || !isOwn(stat, 0o077)) {
            if (!said) say(`${name} must be a private file of this account (0600); waiting until it is.`);
            said = true;
            continue;
          }
          value = JSON.parse(readFileSync(fd, "utf8")) as T;
        } catch { continue; } finally { closeSync(fd); }
        unlinkSync(file);
        return value;
      }
    },
    discard(name: string) { try { unlinkSync(join(folder, name)); } catch { /* it was read */ } },
  };
}
export type Handover = ReturnType<typeof handover>;

/** Fails once `signal` ends, even if the work itself never settles. */
export function before<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  work.catch(() => {});
  return new Promise<T>((resolve, reject) => {
    const ended = () => reject(signal.reason as Error);
    if (signal.aborted) return ended();
    signal.addEventListener("abort", ended, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", ended));
  });
}
