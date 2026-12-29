import { execFile } from "node:child_process";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { basename } from "node:path";
import { promisify } from "node:util";
import { isPathWithinFolder, parseLsofCwd } from "../local-dev-servers";
import { ZEROS_HOST } from "./session-marks";

export type LoopbackFamily = 4 | 6;
/** `theirs`: somebody's own server. `unknown`: it can't be told that it isn't Zeros'. */
export type PortOwner = "theirs" | "zeros" | "unknown";
/** Who answers at a port of one loopback. The same id later means that it never stopped listening. */
export interface PortLook { id: string; owner: PortOwner }

/** A socket that listens. Its id is its own for as long as it does. */
export interface Listener { id: string; port: number; families: readonly LoopbackFamily[]; pid?: number }
/** With the program that holds it, and where that was started. */
export interface LocalServer extends Listener { program: string; folder: string }
export interface PortSystem {
  look(): Promise<readonly Listener[]>;
  /** `guess`: most likely somebody's own, but it can't be seen. */
  owner(listener: Listener): Promise<PortOwner | "guess">;
  /** What this account's programs listen on that were started in this folder, or in one inside it. */
  inside(folder: string): Promise<LocalServer[]>;
}

/** Zeros' app or its engine as the program itself, not as a word in what it was given. */
const APP = /^(?:(?! [-/]).)*\/(?:Zeros[^/]*\.app\/Contents\/|zeros-engine[\w.-]*(?: |$))/;
const isZeros = (command: string) => APP.test(command) || ZEROS_HOST.test(command);

// ── Linux ───────────────────────────────────────────────

const LISTENS = "0A", MAPPED = "0000000000000000FFFF0000";
/** The addresses at which a connection to 127.0.0.1 or ::1 is taken. `::` takes both, unless it was told not to. */
const REACHED = new Map<string, readonly LoopbackFamily[]>([
  ["0100007F", [4]], ["00000000", [4]], [`${MAPPED}0100007F`, [4]], [`${MAPPED}00000000`, [4]],
  ["00000000000000000000000001000000", [6]], ["0".repeat(32), [4, 6]],
]);
const readable = (file: string) => { try { return readFileSync(file, "latin1"); } catch { return ""; } };
/** Null for what is gone by now, or shows itself to nobody. */
const linked = (file: string) => { try { return readlinkSync(file); } catch { return null; } };
async function* programs() {
  let looked = 0;
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    if (++looked % 16 === 0) await new Promise(resolve => setImmediate(resolve));
    yield pid;
  }
}

const linux: PortSystem = {
  async look() {
    const listeners: Array<Listener & { uid: number }> = [];
    // A computer without IPv6 has no second table.
    for (const line of ["/proc/net/tcp", "/proc/net/tcp6"].flatMap(file => readable(file).split("\n"))) {
      const [, local = "", , state, , , , uid, , inode] = line.trim().split(/\s+/), [address = "", port = ""] = local.split(":");
      const families = state === LISTENS && inode ? REACHED.get(address) : undefined;
      if (families) listeners.push({ id: inode!, port: Number.parseInt(port, 16), families, uid: Number(uid) });
    }
    return listeners;
  },
  async owner({ id, ...listener }) {
    const { uid } = listener as { uid?: number };
    const link = `socket:[${id}]`, holders: string[] = [], hidden: string[] = [];
    for await (const pid of programs()) {
      try {
        if (readdirSync(`/proc/${pid}/fd`).some(fd => linked(`/proc/${pid}/fd/${fd}`) === link)) holders.push(pid);
      } catch {
        // One that shows nobody what it holds, such as a Node that may use port 80, or anything of another account.
        if (Number(/^Uid:\s+(\d+)/m.exec(readable(`/proc/${pid}/status`))?.[1] ?? -1) === uid) hidden.push(pid);
      }
    }
    const those = holders.length ? holders : hidden, zeros = those.filter(pid => Number(pid) === process.pid || isZeros(readable(`/proc/${pid}/cmdline`).replace(/\0/g, " ")));
    if (zeros.length && (holders.length || zeros.length === hidden.length)) return "zeros";
    if (those.length && !zeros.length) return "theirs";
    // Any of that account's programs may hold it, such as one that hands a container's port on while root also runs a
    // Zeros of its own. Or the system shows none of them. Only this account's own Zeros is worth a refusal then.
    return uid === process.getuid!() ? "unknown" : "guess";
  },
  async inside(folder) {
    const listening = new Map((await linux.look()).map(row => [`socket:[${row.id}]`, row])), found: LocalServer[] = [];
    for await (const pid of programs()) {
      const from = linked(`/proc/${pid}/cwd`);
      if (!from || !isPathWithinFolder(from, folder)) continue;
      let files: string[];
      try { files = readdirSync(`/proc/${pid}/fd`); } catch { continue; }
      // What it runs, not what its main thread is called: a new Node names that itself.
      const program = basename(linked(`/proc/${pid}/exe`)?.replace(/ \(deleted\)$/, "") ?? readable(`/proc/${pid}/comm`).trim());
      for (const fd of files) {
        const link = linked(`/proc/${pid}/fd/${fd}`) ?? "", row = listening.get(link);
        if (row) { found.push({ ...row, program, folder: from }); listening.delete(link); }
      }
    }
    return found;
  },
};

// ── macOS ───────────────────────────────────────────────

const run = async (program: string, args: string[]) => (await promisify(execFile)(program, args, { env: { LC_ALL: "C" }, timeout: 5_000, maxBuffer: 16 * 1024 * 1024 })
  // Its answer when nothing was found.
  .catch((error: { code?: unknown; stdout?: string }) => { if (error.code === 1) return { stdout: error.stdout ?? "" }; throw error; })).stdout;

const LOOPBACK: Readonly<Record<string, readonly LoopbackFamily[]>> = {
  "IPv4 127.0.0.1": [4], "IPv4 *": [4], "IPv6 [::1]": [6], "IPv6 *": [4, 6], "IPv6 [::ffff:127.0.0.1]": [4],
};
/** What `lsof -F pcftdn` says. It shows only this account's own programs. */
export function listensOnMac(output: string): Array<Listener & { program?: string }> {
  const listeners: Array<Listener & { program?: string }> = [];
  let pid = 0, program = "", file = "", type = "", device = "";
  for (const line of output.split("\n")) {
    const value = line.slice(1);
    if (line[0] === "p") { pid = Number(value); program = ""; }
    else if (line[0] === "c") program = value;
    else if (line[0] === "f") { file = value; type = device = ""; }
    else if (line[0] === "t") type = value;
    else if (line[0] === "d") device = value;
    else if (line[0] === "n") {
      const [, address, port] = /^(.*):(\d+)$/.exec(value) ?? [], families = LOOPBACK[`${type} ${address}`];
      if (families) listeners.push({ id: `${pid}:${file}:${device}`, pid, ...(program && { program }), port: Number(port), families });
    }
  }
  return listeners;
}

const lsof = (...args: string[]) => run("/usr/sbin/lsof", ["-w", ...args]);
const listening = async () => listensOnMac(await lsof("-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcftdn"));
const mac: PortSystem = {
  look: listening,
  async owner({ pid }) {
    if (pid === process.pid) return "zeros";
    const command = (await run("/bin/ps", ["-ww", "-o", "command=", "-p", String(pid)])).trim();
    return !command ? "unknown" : isZeros(command) ? "zeros" : "theirs";
  },
  async inside(folder) {
    const rows = await listening(), pids = [...new Set(rows.map(({ pid }) => pid))];
    if (!pids.length) return [];
    const folders = parseLsofCwd(await lsof("-a", "-p", pids.join(","), "-d", "cwd", "-F", "pn"));
    return rows.flatMap(row => {
      const from = folders.get(row.pid!);
      return from && isPathWithinFolder(from, folder) ? [{ ...row, program: row.program ?? "", folder: from }] : [];
    });
  },
};

/** The computers that can say who listens there. */
export const portSystem = (platform = process.platform): PortSystem | null => platform === "linux" ? linux : platform === "darwin" ? mac : null;

// ────────────────────────────────────────────────────────

/** Who listens on this computer's loopback, so that nobody reaches Zeros itself through a page. */
export class PortListeners {
  private listening: readonly Listener[] = [];
  /** By socket. One that couldn't be told, or only guessed, is asked about again. */
  private readonly owners = new Map<string, Promise<PortOwner>>();
  private readonly told = new Map<string, PortOwner>();
  private last: Promise<void> = Promise.resolve();
  private next: Promise<void> | null = null;

  constructor(private readonly system: PortSystem = portSystem()!) {}

  /** As the last look saw it, or null when that didn't see it whole. */
  known(port: number, family: LoopbackFamily): PortLook | null {
    const there = this.at(port, family);
    return there.length && there.every(({ id }) => this.told.has(id)) ? { id: name(there), owner: worst(there.map(({ id }) => this.told.get(id)!)) } : null;
  }

  /** As it is once this was asked. Null: nobody listens there, as far as anybody can see. */
  async look(port: number, family: LoopbackFamily): Promise<PortLook | null> {
    // One look for everybody who asks before it begins.
    this.next ??= this.last = this.last.catch(() => {}).then(async () => {
      this.next = null;
      this.listening = await this.system.look();
      const ids = new Set(this.listening.map(({ id }) => id));
      for (const kept of [this.owners, this.told]) for (const id of kept.keys()) if (!ids.has(id)) kept.delete(id);
    });
    await this.next;
    const there = this.at(port, family);
    return there.length ? { id: name(there), owner: worst(await Promise.all(there.map(listener => this.owner(listener)))) } : null;
  }

  private at(port: number, family: LoopbackFamily) { return this.listening.filter(row => row.port === port && row.families.includes(family)); }

  private owner(listener: Listener): Promise<PortOwner> {
    const { id } = listener;
    let owner = this.owners.get(id);
    if (!owner) {
      const asked = this.system.owner(listener).catch((): PortOwner => "unknown");
      this.owners.set(id, owner = asked.then(found => {
        if (found === "unknown" || found === "guess") this.owners.delete(id); else if (this.owners.has(id)) this.told.set(id, found);
        return found === "guess" ? "theirs" : found;
      }));
    }
    return owner;
  }
}

const name = (there: readonly Listener[]) => there.map(({ id }) => id).sort().join(" ");
/** Which of several takes a connection isn't sure. */
const worst = (owners: readonly PortOwner[]): PortOwner => owners.includes("zeros") ? "zeros" : owners.includes("unknown") ? "unknown" : "theirs";
