import { execFile } from "node:child_process";
import { closeSync, opendirSync, openSync, readFileSync, readlinkSync, readSync } from "node:fs";
import { basename } from "node:path";
import { promisify } from "node:util";
import { isPathWithinFolder, parseLsofCwd } from "../local-dev-servers";
import { ZEROS_HOST } from "./session-marks";
import { PORT } from "./space/space";

export type LoopbackFamily = 4 | 6;
/** `theirs`: somebody's own server. `unknown`: it can't be told that it isn't Zeros'. */
export type PortOwner = "theirs" | "zeros" | "unknown";
/** Who answers at a port of one loopback. The same id later means that it never stopped listening. */
export interface PortLook { id: string; owner: PortOwner; /** Which of them take a connection. Several only when they share the address. */ takers: readonly string[] }

/** A socket that listens. Its id is its own for as long as it does. `wide`: how far it is from having this one address alone. */
export interface Listener { id: string; port: number; families: readonly LoopbackFamily[]; wide?: number; pid?: number }
/** With the program that holds it, and where that was started. */
export interface LocalServer extends Listener { program: string; folder: string }
export interface PortSystem {
  look(): Promise<readonly Listener[]>;
  /** `guess`: most likely somebody's own, but it can't be seen. */
  owner(listener: Listener): Promise<PortOwner | "guess">;
  /**
   * What this account's programs listen on that were started in this folder, or in one inside it. `space`: a program in the
   * closed space that is meant, and the folder is one of that space's.
   */
  inside(folder: string, space?: number): Promise<LocalServer[]>;
}

/** Zeros' app or its engine as the program itself, not as a word in what it was given. */
const APP = /^(?:(?! [-/]).)*\/(?:Zeros[^/]*\.app\/Contents\/|zeros-engine[\w.-]*(?: |$))/;
const isZeros = (command: string) => APP.test(command) || ZEROS_HOST.test(command);

// ── Linux ───────────────────────────────────────────────

const MAPPED = "0000000000000000FFFF0000";
/** One that listens: its address and port, whose it is, and its own number. */
const LISTENING = /^ *\d+: ([0-9A-F]+):([0-9A-F]{4}) [0-9A-F]+:[0-9A-F]{4} 0A \S+ \S+ \S+ +(\d+) +\d+ ([1-9]\d*) /;
type Address = Pick<Listener, "families" | "wide">;
const ONE: Address = { families: [4] }, ONE_6: Address = { families: [6] }, EVERY: Address = { families: [4], wide: 1 }, EVERY_6: Address = { families: [4, 6], wide: 2 };
/** The addresses at which a connection to 127.0.0.1 or ::1 is taken. `::` takes both, unless it was told not to. `::ffff:0.0.0.0` is no nearer to 127.0.0.1 than `::`. */
const REACHED = new Map<string, Address>([
  ["0100007F", ONE], ["00000000", EVERY], [`${MAPPED}0100007F`, ONE], [`${MAPPED}00000000`, { families: [4], wide: 2 }],
  ["00000000000000000000000001000000", ONE_6], ["0".repeat(32), EVERY_6],
]);
/** What has ended by now, or has a longer path than the system says: no answer, and no socket. */
const NOTHING_THERE = new Set(["ENOENT", "ESRCH", "ENAMETOOLONG"]), REFUSED = new Set(["EACCES", "EPERM"]);
/**
 * Whether it shows itself to nobody. Any other error, as when no file handle is left, says nothing of a program, and the look
 * fails: one that went on without it would take Zeros for somebody else.
 */
function hides(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code ?? "";
  if (!REFUSED.has(code) && !NOTHING_THERE.has(code)) throw error;
  return REFUSED.has(code);
}
const readable = (file: string) => { try { return readFileSync(file, "latin1"); } catch (error) { hides(error); return ""; } };
/** Null for what is gone by now, or shows itself to nobody. */
const linked = (file: string, refused = () => {}) => { try { return readlinkSync(file); } catch (error) { if (hides(error)) refused(); return null; } };

/** A look takes this long at a time, and after a while it leaves half of the time to everything else. */
const TURN_MS = 2, QUICK_MS = 100;
let turns: Promise<void> = Promise.resolve();
/** Everything that looks takes turns, however many look at once. */
class Turns {
  private from = performance.now();
  private worked = 0;
  get over() { return performance.now() - this.from > TURN_MS; }
  async next(): Promise<void> {
    this.worked += performance.now() - this.from;
    const rests = this.worked > QUICK_MS;
    await (turns = turns.then(() => new Promise(resolve => rests ? setTimeout(resolve, TURN_MS) : setImmediate(resolve))));
    this.from = performance.now();
  }
}

/** Of a list of ports, which begins with those that listen. */
const TABLE_BYTES = 16 * 1024 * 1024;
/** All that listens in this computer's network, or in that of a program which has another. */
async function listens(program: number | "self", hear: (listener: Listener & { uid: number }) => void): Promise<void> {
  const turn = new Turns(), piece = Buffer.allocUnsafe(65_536);
  for (const name of ["tcp", "tcp6"]) {
    let file: number;
    // A computer without IPv6 has no second table.
    try { file = openSync(`/proc/${program}/net/${name}`, "r"); } catch (error) { hides(error); continue; }
    try {
      let rest = "";
      for (let all = 0, size = 0; all < TABLE_BYTES && (size = readSync(file, piece)) > 0; all += size) {
        const lines = (rest + piece.toString("latin1", 0, size)).split("\n");
        rest = lines.pop()!;
        for (const line of lines) {
          const [, address, port, uid, inode] = LISTENING.exec(line) ?? [], reached = address && REACHED.get(address);
          if (reached) hear({ id: inode!, port: Number.parseInt(port!, 16), ...reached, uid: Number(uid) });
        }
        if (turn.over) await turn.next();
      }
      // The program ended, and its network with it.
    } catch (error) { hides(error); } finally { closeSync(file); }
  }
}

/** So many files are looked at of one program, and of all of them together. A server opens its port long before these. */
const FILES_EACH = 10_000, FILES_ALL = 200_000;
/** One name at a time: Node looks again at what ended while it was listed, and when that throws, all that it had read with it is lost. */
const files = function* (path: string) {
  const folder = opendirSync(path, { bufferSize: 1 });
  const next = () => {
    try { return folder.readSync()?.name; } catch (error) {
      const { syscall, path: gone } = error as NodeJS.ErrnoException;
      if (syscall === "lstat" && gone) return basename(gone);
      throw error;
    }
  };
  try { for (let name; (name = next());) yield name; } finally { folder.closeSync(); }
};
interface Walk {
  /** Programs that show nobody what they hold, such as a Node that may use port 80, or anything of another account. */
  hidden: Array<{ pid: string; uid: number }>;
  /** One of the programs that has more than was looked at is Zeros. */
  zerosLeft: boolean;
  /** Everything was looked at. */
  whole: boolean;
}
/**
 * Through what the programs of one network hold open. Another network's hold no port of this one, so nobody in a closed space
 * makes this longer for others.
 */
async function walk(program: number | "self", look: (pid: string) => ((link: string) => void) | null): Promise<Walk> {
  const network = linked(`/proc/${program}/ns/net`), turn = new Turns(), own = String(process.pid), hidden: Walk["hidden"] = [], more: string[] = [];
  const hide = (pid: string) => { const uid = /^Uid:\s+(\d+)/m.exec(readable(`/proc/${pid}/status`))?.[1]; if (uid) hidden.push({ pid, uid: Number(uid) }); };
  let left = FILES_ALL;
  for (const pid of files("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    if (turn.over) await turn.next();
    const its = linked(`/proc/${pid}/ns/net`, () => { if (network) hide(pid); });
    const hit = its === network ? look(pid) : null;
    if (!hit) continue;
    let most = pid === own ? Infinity : Math.min(left, FILES_EACH);
    try {
      for (const file of files(`/proc/${pid}/fd`)) {
        if (--most < 0) { more.push(pid); break; }
        if (pid !== own) left--;
        const link = linked(`/proc/${pid}/fd/${file}`);
        if (link) hit(link);
        if (turn.over) await turn.next();
      }
    } catch (error) { if (hides(error)) hide(pid); }
  }
  let zerosLeft = false;
  for (const pid of more) { if (turn.over) await turn.next(); zerosLeft ||= runsZeros(pid); }
  return { hidden, zerosLeft, whole: !more.length };
}
const runsZeros = (pid: string) => Number(pid) === process.pid || isZeros(readable(`/proc/${pid}/cmdline`).slice(0, 16_384).replace(/\0/g, " "));

type Held = Walk & { holders: Map<string, Set<string>> };
let asked: { links: Set<string>; held: Promise<Held> } | null = null, before: Promise<unknown> = Promise.resolve();
/** Who holds this socket. One look for everybody who asks before it begins. */
function held(link: string): Promise<Held> {
  if (!asked) {
    const links = new Set<string>(), holders: Held["holders"] = new Map();
    const next = before.then(async () => {
      asked = null;
      for (const link of links) holders.set(link, new Set());
      return { holders, ...await walk("self", pid => link => { holders.get(link)?.add(pid); }) };
    });
    asked = { links, held: next };
    before = next.catch(() => {});
  }
  asked.links.add(link);
  return asked.held;
}

const linux: PortSystem = {
  async look() { const listeners: Listener[] = []; await listens("self", row => { listeners.push(row); }); return listeners; },
  async owner({ id, ...listener }) {
    const { uid } = listener as { uid?: number }, mine = uid === process.getuid!();
    const { holders, hidden, zerosLeft, whole } = await held(`socket:[${id}]`), those = [...holders.get(`socket:[${id}]`)!];
    if (those.some(runsZeros)) return "zeros";
    // Zeros may hold it too, or anybody whom the look didn't come to.
    if (zerosLeft || (mine && !whole && !those.length)) return "unknown";
    if (those.length) return "theirs";
    const maybe = hidden.filter(program => program.uid === uid), turn = new Turns();
    let zeros = 0;
    for (const { pid } of maybe) { if (turn.over) await turn.next(); if (runsZeros(pid)) zeros++; }
    if (zeros && zeros === maybe.length) return "zeros";
    if (maybe.length && !zeros) return "theirs";
    // Any of that account's programs may hold it, such as one that hands a container's port on while root also runs a
    // Zeros of its own. Or the system shows none of them. Only this account's own Zeros is worth a refusal then.
    return mine ? "unknown" : "guess";
  },
  async inside(folder, space) {
    const listening = new Map<string, Listener>(), found: LocalServer[] = [];
    // A space's own way out is always there, and nobody's server.
    await listens(space ?? "self", row => { if (!space || row.port !== PORT) listening.set(`socket:[${row.id}]`, row); });
    if (!listening.size) return found;
    const { whole } = await walk(space ?? "self", pid => {
      const from = linked(`/proc/${pid}/cwd`);
      if (!from || !isPathWithinFolder(from, folder)) return null;
      // What it runs, not what its main thread is called: a new Node names that itself.
      const program = basename(linked(`/proc/${pid}/exe`)?.replace(/ \(deleted\)$/, "") ?? readable(`/proc/${pid}/comm`).trim());
      return link => { const row = listening.get(link); if (row) { found.push({ ...row, program, folder: from }); listening.delete(link); } };
    });
    if (!whole && !found.length) throw new Error("too many open files to look at");
    return found;
  },
};

// ── macOS ───────────────────────────────────────────────

const run = async (program: string, args: string[]) => (await promisify(execFile)(program, args, { env: { LC_ALL: "C" }, timeout: 5_000, maxBuffer: 16 * 1024 * 1024 })
  // Its answer when nothing was found.
  .catch((error: { code?: unknown; stdout?: string }) => { if (error.code === 1) return { stdout: error.stdout ?? "" }; throw error; })).stdout;

const LOOPBACK: Readonly<Record<string, Address>> = {
  "IPv4 127.0.0.1": ONE, "IPv4 *": EVERY, "IPv6 [::1]": ONE_6, "IPv6 *": EVERY_6, "IPv6 [::ffff:127.0.0.1]": ONE,
};
type MacListener = Listener & { program?: string };
const NOTHING = () => ({ pid: 0, program: "", file: "", type: "", device: "" });
/** What `lsof -F pcftdn` says, or whole lines of it. It shows only this account's own programs. `so`: what the lines before said. */
export function listensOnMac(output: string, so = NOTHING()): MacListener[] {
  const listeners: MacListener[] = [];
  let { pid, program, file, type, device } = so;
  for (const line of output.split("\n")) {
    const value = line.slice(1);
    if (line[0] === "p") { pid = Number(value); program = ""; }
    else if (line[0] === "c") program = value;
    else if (line[0] === "f") { file = value; type = device = ""; }
    else if (line[0] === "t") type = value;
    else if (line[0] === "d") device = value;
    else if (line[0] === "n") {
      const [, address, port] = /^(.*):(\d+)$/.exec(value) ?? [], reached = LOOPBACK[`${type} ${address}`];
      if (reached) listeners.push({ id: `${pid}:${file}:${device}`, pid, ...(program && { program }), port: Number(port), ...reached });
    }
  }
  Object.assign(so, { pid, program, file, type, device });
  return listeners;
}
/** The same, in turns with everything else. */
export async function readOnMac(output: string): Promise<MacListener[]> {
  const listeners: MacListener[] = [], turn = new Turns(), so = NOTHING();
  for (let at = 0, end: number; at < output.length; at = end) {
    end = output.indexOf("\n", at + 16_384) + 1 || output.length;
    for (const row of listensOnMac(output.slice(at, end), so)) listeners.push(row);
    if (turn.over) await turn.next();
  }
  return listeners;
}

const lsof = (...args: string[]) => run("/usr/sbin/lsof", ["-w", ...args]);
const listening = async () => readOnMac(await lsof("-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcftdn"));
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
    return there.length && there.every(({ id }) => this.told.has(id)) ? { ...named(there), owner: worst(there.map(({ id }) => this.told.get(id)!)) } : null;
  }

  /** As it is once this was asked. Null: nobody listens there, as far as anybody can see. */
  async look(port: number, family: LoopbackFamily): Promise<PortLook | null> {
    // One look for everybody who asks before it begins.
    this.next ??= this.last = this.last.catch(() => {}).then(async () => {
      this.next = null;
      this.listening = await this.system.look();
      const gone = new Set([...this.owners.keys(), ...this.told.keys()]);
      for (const { id } of this.listening) gone.delete(id);
      for (const id of gone) { this.owners.delete(id); this.told.delete(id); }
    });
    await this.next;
    const there = this.at(port, family);
    return there.length ? { ...named(there), owner: worst(await Promise.all(there.map(listener => this.owner(listener)))) } : null;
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

/** Linux and macOS both give a connection to who listens on that address alone, then to who does on every IPv4 one, then on every one. */
function named(there: readonly Listener[]) {
  const least = Math.min(...there.map(({ wide = 0 }) => wide));
  return { id: there.map(({ id }) => id).sort().join(" "), takers: there.filter(({ wide = 0 }) => wide === least).map(({ id }) => id) };
}
/** Zeros is worth a refusal wherever it could be reached, however unlikely that is. */
const worst = (owners: readonly PortOwner[]): PortOwner => owners.includes("zeros") ? "zeros" : owners.includes("unknown") ? "unknown" : "theirs";
