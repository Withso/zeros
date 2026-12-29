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

/** A connection as a page gets it, or why there is none. Its id names whoever listens there (port-listeners.ts). */
export type Reach = (port: number, waitMs: number) => Promise<{ socket: Socket; id: string } | string>;

/** What runs in a workspace and answers as a page does, by the same rules as on this computer itself (local-dev-servers.ts). */
export class PreviewServers {
  private readonly lists = new Map<string, { until: number; servers: Promise<PreviewServer[]> }>();

  constructor(private readonly system: PortSystem, private readonly reach: Reach) {}

  /** One look for everybody who asks about this folder at a time. */
  list(folder: string): Promise<PreviewServer[]> {
    const now = performance.now();
    for (const [name, { until }] of this.lists) if (until <= now) this.lists.delete(name);
    const same = this.lists.get(folder);
    if (same) return same.servers;
    const list = { until: Infinity, servers: this.look(folder) };
    this.lists.set(folder, list);
    list.servers.then(() => { list.until = performance.now() + SAME_MS; }, () => { list.until = 0; });
    return list.servers;
  }

  private async look(folder: string): Promise<PreviewServer[]> {
    const end = performance.now() + LOOK_MS, root = await realpath(folder);
    const ports = new Map<number, { rows: LocalServer[]; pid: null; command: string; port: number }>();
    for (const row of await this.system.inside(root)) {
      const same = ports.get(row.port);
      if (same) same.rows.push(row); else ports.set(row.port, { rows: [row], pid: null, command: row.program, port: row.port });
    }
    const found: PreviewServer[] = [];
    await runPool(filterCandidates([...ports.values()], NONE).slice(0, MAX_CANDIDATES), AT_ONCE, end, () => performance.now(), async ({ port, rows, command }) => {
      const there = await this.reach(port, ANSWER_MS).catch(() => "failed");
      if (typeof there === "string") return;
      // `localhost` may lead to somebody else's server on the other loopback, and a page would too.
      const mine = there.id.split(" "), row = rows.find(({ id }) => mine.includes(id));
      if (!row) { there.socket.destroy(); return; }
      const answer = await probeHttp("127.0.0.1", port, ANSWER_MS, there.socket);
      if (!answer) return;
      const from = sanitizeText(relative(root, row.folder), 512), program = sanitizeText(command, 64);
      found.push({ port, ...(answer.title && { title: answer.title }), ...(from && { folder: from }), ...(program && { program }) });
    });
    return found.sort((a, b) => a.port - b.port).slice(0, MAX_SERVERS);
  }
}
