import { realpath } from "node:fs/promises";
import type { Socket } from "node:net";
import { relative } from "node:path";
import type { PreviewServer } from "@zeros/protocol/remote-previews";
import { filterCandidates, MAX_CANDIDATES, MAX_SERVERS, probeHttp, runPool, sanitizeText } from "../local-dev-servers";
import type { LocalServer, PortSystem } from "./port-listeners";

/** In all, for one server's answer, and how long a list is as good as a new one. */
const LOOK_MS = 2_000, ANSWER_MS = 700, SAME_MS = 1_000;
const AT_ONCE = 8;
/** Zeros' own ports are told apart by whoever connects (`reach`), not by their number. */
const NONE = { ports: new Set<number>(), pids: new Set<number>() };

/** An open closed space. `pid`: its first program, as this computer counts it. */
export interface OpenSpace { native: string; account: string; pid: number | null }
/** A connection as a page gets it, or why there is none. `takers`: who may have taken it (port-listeners.ts). In a space all are one person's. */
export type Reach = (port: number, waitMs: number, space?: OpenSpace) => Promise<{ socket: Socket; takers?: readonly string[] } | string>;

/** What runs in a workspace and answers as a page does, by the same rules as on this computer itself (local-dev-servers.ts). */
export class PreviewServers {
  private readonly lists = new Map<string, { until: number; servers: Promise<PreviewServer[]> }>();

  constructor(private readonly system: PortSystem, private readonly reach: Reach) {}

  /** One look for everybody who asks about this folder at a time. In a space it is a folder of the space. */
  list(folder: string, space?: OpenSpace): Promise<PreviewServer[]> {
    const now = performance.now();
    for (const [name, { until }] of this.lists) if (until <= now) this.lists.delete(name);
    const name = space ? JSON.stringify([space.native, space.account, space.pid]) : folder, same = this.lists.get(name);
    if (same) return same.servers;
    const list = { until: Infinity, servers: this.look(folder, space) };
    this.lists.set(name, list);
    list.servers.then(() => { list.until = performance.now() + SAME_MS; }, () => { list.until = 0; });
    return list.servers;
  }

  private async look(folder: string, space?: OpenSpace): Promise<PreviewServer[]> {
    if (space && !space.pid) return [];
    const end = performance.now() + LOOK_MS, root = space ? folder : await realpath(folder);
    const ports = new Map<number, { rows: LocalServer[]; pid: null; command: string; port: number }>();
    for (const row of await this.system.inside(root, space?.pid ?? undefined)) {
      const same = ports.get(row.port);
      if (same) same.rows.push(row); else ports.set(row.port, { rows: [row], pid: null, command: row.program, port: row.port });
    }
    const found: PreviewServer[] = [];
    const all = await runPool(filterCandidates([...ports.values()], NONE).slice(0, MAX_CANDIDATES), AT_ONCE, end, () => performance.now(), async ({ port, rows, command }) => {
      const there = await this.reach(port, ANSWER_MS, space).catch(() => "failed");
      if (typeof there === "string") return;
      // Somebody else's server may be the one that answers there, on the other loopback too, and a page would get that one.
      const [row, ...others] = there.takers?.map(taker => rows.find(({ id }) => id === taker)) ?? [rows.find(({ families }) => families.includes(6)) ?? rows[0]];
      if (!row || others.includes(undefined)) { there.socket.destroy(); return; }
      const answer = await probeHttp("127.0.0.1", port, ANSWER_MS, there.socket);
      if (!answer) return;
      const from = sanitizeText(relative(root, row.folder), 512), program = sanitizeText(command, 64);
      found.push({ port, ...(answer.title && { title: answer.title }), ...(from && { folder: from }), ...(program && { program }) });
    });
    // Some weren't asked in time, and one of them may be a page.
    if (!all && !found.length) throw new Error("too slow to look");
    return found.sort((a, b) => a.port - b.port).slice(0, MAX_SERVERS);
  }
}
