// `zeros host bubblewrap`: a Linux host owner's own Bubblewrap for isolated
// terminals instead of /usr/bin/bwrap. Only this owner command writes the
// setting; no controller operation reaches it.
import { lstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { linuxTerminalReadiness } from "./linux-workspace-shell";
import { hostExecutable, verifiedExecutable } from "./pinned-executable";
import { readPrivateFile, removePrivateFile, writePrivateFile } from "./private-file";
import { hostProfileLayout } from "./profile";
import { acquireHostProfileLock, HostProfileBusyError } from "./profile-lock";
import { trustedExecutable } from "./trusted-executable";
import { checkedProfileRoot } from "./unlock-cli";

export const BUBBLEWRAP_FILE = "bubblewrap.json";
export const DEFAULT_BUBBLEWRAP = "/usr/bin/bwrap";
export const BUBBLEWRAP_USAGE = "Expected host bubblewrap set --profile <folder> --executable <path> --sha256 <digest>, " +
  "or host bubblewrap status|clear --profile <folder>.";

const Setting = hostExecutable.extend({ version: z.literal(1) });
type Setting = z.infer<typeof Setting>;

const UNTIL_FIXED = "Isolated terminals stay unavailable until you run zeros host bubblewrap set with its current digest, " +
  `or zeros host bubblewrap clear to use ${DEFAULT_BUBBLEWRAP}.`;
const DAMAGED = `This profile's Bubblewrap setting can't be read. ${UNTIL_FIXED}`;
const KEEPS_WORKING = "Files, Git and chats keep working.";
const CHANGED = "This profile's Bubblewrap setting changed while the host was starting. Isolated terminals stay unavailable " +
  `until the host restarts. ${KEEPS_WORKING}`;
const SETTING_BYTES = 4096;

/** Why an executable can't be used: `now` describes one that was set earlier and has since changed. */
class Refused extends Error {
  constructor(readonly set: string, readonly now: string) { super(set); }
}

function readSetting(root: string): Setting | null {
  let text: string | null;
  try { text = readPrivateFile(root, BUBBLEWRAP_FILE, SETTING_BYTES); } catch { throw new Refused(DAMAGED, DAMAGED); }
  if (text === null) return null;
  let parsed;
  try { parsed = Setting.safeParse(JSON.parse(text)); } catch { throw new Refused(DAMAGED, DAMAGED); }
  if (!parsed.success) throw new Refused(DAMAGED, DAMAGED);
  return parsed.data;
}

/** The executable and every folder above it are this account's or root's and no one else can change them,
 * and it has the owner's digest. The result rechecks the file's identity before each use. */
export async function verifiedBubblewrap({ executable, sha256 }: Omit<Setting, "version">): Promise<() => string> {
  const stale = (reason: string) => `The Bubblewrap set for this profile at ${executable} ${reason}. ${UNTIL_FIXED}`;
  if (!lstatSync(executable, { throwIfNoEntry: false })) throw new Refused(`There is no file at ${executable}.`, stale("is no longer there"));
  if (!await trustedExecutable(executable, "bwrap")) {
    throw new Refused(`${executable} can be changed by an account other than yours or root. It and every folder above it must belong to you ` +
      "or root, with no write access for others, and no links on the way.", stale("can now be changed by an account other than yours or root"));
  }
  try { return verifiedExecutable({ executable, sha256 }); } catch {
    throw new Refused(`${executable} doesn't match the SHA-256 you gave. Check it against the build you installed.`,
      stale("no longer matches its SHA-256"));
  }
}

const unavailable = (): never => { throw new Error("terminal-unavailable"); };

export interface LinuxBubblewrap {
  /** Called with the profile lock held, so no set or clear can follow; gives what terminals run. */
  confirm(): () => string;
  /** What they would run, without the lock and without the check. Throws when the setting can't be used. */
  executable(): string;
}

/** Starts the one isolation check, whose failure only the owner reads. */
export function checkedBubblewrap(binary: () => string, report: (line: string) => void): () => string {
  void linuxTerminalReadiness(binary).then(message => { if (message) report(message); });
  return binary;
}

/**
 * What a Linux host's terminals run: the profile's verified Bubblewrap, else `fallback`. Resolved before the
 * host holds its profile, so `confirm` fails closed if the setting changed meanwhile. A setting that no longer
 * verifies leaves terminals unavailable rather than falling back.
 */
export async function linuxBubblewrap(root: string, report: (line: string) => void, fallback = DEFAULT_BUBBLEWRAP): Promise<LinuxBubblewrap> {
  let setting: Setting | null, binary: () => string;
  try {
    setting = readSetting(root);
    binary = setting ? await verifiedBubblewrap(setting) : () => fallback;
  } catch (error) {
    const reason = `${error instanceof Refused ? error.now : DAMAGED} ${KEEPS_WORKING}`;
    return {
      confirm() {
        report(reason);
        return unavailable;
      },
      executable() {
        report(reason);
        return unavailable();
      },
    };
  }
  return {
    executable: binary,
    confirm() {
      let held: Setting | null;
      try { held = readSetting(root); } catch {
        report(`${DAMAGED} ${KEEPS_WORKING}`);
        return unavailable;
      }
      if (held?.executable !== setting?.executable || held?.sha256 !== setting?.sha256) {
        report(CHANGED);
        return unavailable;
      }
      return checkedBubblewrap(binary, report);
    },
  };
}

type Command = { verb: "set"; root: string; executable: string; sha256: string } | { verb: "status"; root: string } | { verb: "clear"; root: string };

function parse(args: readonly string[]): Command | null {
  const [verb, ...rest] = args;
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    const [flag, value] = [rest[i]!, rest[i + 1]];
    if (value === undefined || flags.has(flag) || !["--profile", "--executable", "--sha256"].includes(flag)) return null;
    flags.set(flag, value);
  }
  const root = flags.get("--profile");
  if (!root || !isAbsolute(root)) return null;
  if (verb === "set" && flags.size === 3) return { verb, root, executable: flags.get("--executable")!, sha256: flags.get("--sha256")! };
  if ((verb === "status" || verb === "clear") && flags.size === 1) return { verb, root };
  return null;
}

/** With the profile held, so no host of this profile starts meanwhile. */
function whileStopped(root: string, work: () => void) {
  const held = acquireHostProfileLock(hostProfileLayout(root));
  try { work(); } finally { held.release(); }
}

export async function manageBubblewrap(args: readonly string[], deps: { io?: { out(line: string): void; err(line: string): void } } = {}): Promise<number> {
  const out = deps.io?.out ?? console.log, err = deps.io?.err ?? console.error;
  const command = parse(args);
  if (!command) {
    err(BUBBLEWRAP_USAGE);
    return 2;
  }
  if (process.platform !== "linux") {
    err("Only Linux hosts run terminals with Bubblewrap.");
    return 1;
  }
  const { root } = command;
  try { checkedProfileRoot(root); } catch {
    err("Bubblewrap settings unavailable. Run host init first, and check the profile.");
    return 1;
  }
  try {
    if (command.verb === "status") {
      const setting = readSetting(root);
      if (!setting) {
        out(`Linux terminals use ${DEFAULT_BUBBLEWRAP}.`);
        return 0;
      }
      await verifiedBubblewrap(setting);
      out(`Linux terminals use ${setting.executable} (SHA-256 ${setting.sha256}), verified now.`);
      return 0;
    }
    if (command.verb === "clear") {
      let removed = false;
      whileStopped(root, () => { removed = removePrivateFile(root, BUBBLEWRAP_FILE); });
      out(removed ? `Linux terminals on this profile use ${DEFAULT_BUBBLEWRAP} again from the host's next start.`
        : `No Bubblewrap is set for this profile. Linux terminals use ${DEFAULT_BUBBLEWRAP}.`);
      return 0;
    }
    const { executable } = command;
    const sha256 = command.sha256.toLowerCase();
    const refuse = (reason: string) => {
      err(`${reason} Nothing was changed.`);
      return 1;
    };
    if (!isAbsolute(executable) || executable.includes("\0")) return refuse("Give the Bubblewrap executable's absolute path.");
    if (!/^[a-f0-9]{64}$/.test(sha256)) return refuse("Give the executable's SHA-256 digest as 64 hexadecimal characters.");
    const setting = Setting.parse({ version: 1, executable, sha256 });
    if (Buffer.byteLength(JSON.stringify(setting)) > SETTING_BYTES) return refuse("The executable's path is too long to record. Use a shorter path.");
    let binary: () => string;
    try { binary = await verifiedBubblewrap(setting); } catch (error) {
      if (error instanceof Refused) return refuse(error.set);
      throw error;
    }
    const problem = await linuxTerminalReadiness(binary);
    if (problem) return refuse(problem);
    whileStopped(root, () => {
      // The same file, still unchanged, under the lock.
      binary();
      writePrivateFile(root, BUBBLEWRAP_FILE, JSON.stringify(setting), { exclusive: false });
    });
    out(`Linux terminals on this profile now use ${executable} (SHA-256 ${sha256}). The host uses it from its next start.`);
    return 0;
  } catch (error) {
    if (error instanceof Refused) {
      err(error.now);
      return 1;
    }
    err(error instanceof HostProfileBusyError ? "This host is running. Stop it first, then rerun this command."
      : "Bubblewrap settings unavailable. Check the profile.");
    return 1;
  }
}
