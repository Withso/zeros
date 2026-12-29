import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { performance, monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { readFileSync, readdirSync } from "node:fs";
import { connect, entry, start, ticket, type Harness, type Reply } from "../test/harness";

type File = Reply["files"][number];
type Socket = Awaited<ReturnType<typeof connect>>;
type Write = ReturnType<typeof entry>;
const now = () => performance.now();
export function uuid(seed: number, index: number) {
  const hex = createHash("sha256")
    .update(seed + ":" + index)
    .digest("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), "4" + hex.slice(13, 16), "8" + hex.slice(17, 20), hex.slice(20, 32)].join(
    "-",
  );
}
export function plan(n: number, agents: number, seed: number) {
  const agent = (n * 37 + seed) % agents;

  const kind = (n * 43 + seed) % 100;
  const path =
    kind < 85 || kind === 99 ? "note" + (agent + 3) : kind < 95 ? "note" + (3000 + (agent % 20)) : "note5000";
  const mark = "m" + n.toString(36);
  const add = kind >= 95 && kind < 99;
  const text = add ? mark : kind >= 85 && kind < 95 ? mark : (mark + " ").padEnd(kind === 99 ? 61440 : 4096, "x");
  return { agent, path, mark, add, text };
}
export async function list(c: Socket) {
  const all = new Map<string, File>();
  let after: number | null = 0;
  do {
    c.send("list", { after });
    const page = await c.next("list");
    for (const f of page.files) all.set(f.path, f);
    after = page.next;
  } while (after !== null);
  return all;
}
export async function until(done: () => boolean) {
  const start = now();
  while (!done()) {
    if (now() - start > 60000) throw Error("catch-up timeout");
    await delay(25);
  }
}
function rss() {
  if (process.platform !== "linux") return 0;
  let total = 0;
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const status = readFileSync("/proc/" + name + "/status", "utf8");
      if (status.startsWith("Name:\tworkerd") && Number(status.match(/PPid:\s+(\d+)/)?.[1]) === process.pid)
        total += Number(status.match(/VmRSS:\s+(\d+)/)?.[1] ?? 0);
    } catch {
      /* process exited */
    }
  }
  return Math.round(total / 1024);
}

// The only control-plane calls. Reuse the same grant across room restarts.
export class Server {
  grants = new Map<string, string>();
  reports = 0;
  railway = 0;
  planetScale = 0;
  last = -Infinity;
  grant(drive: string, machine: string, limit: number | null = null) {
    if (!this.grants.has(machine)) {
      this.railway++;
      this.grants.set(machine, ticket(drive, machine, { limit }));
    }
    return this.grants.get(machine)!;
  }
  size(bytes: number) {
    if (now() - this.last < 300000) return;
    assert(bytes > 0);
    this.railway++;
    this.planetScale++;
    this.reports++;
    this.last = now();
  }
}
export async function load(h: Harness, seconds: number, speed: number, machines: number, agents: number, seed = 731) {
  const drive = "run" + speed;
  let room = h.inspect(drive);
  let previousWrites = 0,
    conflictCopies = 0;
  const server = new Server();
  await room.seed(10000);
  const leader = await connect(h, drive, "m0", {}, 10000, undefined, server.grant(drive, "m0"));
  const initial = await list(leader);
  assert.equal(initial.size, 10000);
  const sign = leader.welcome.sign;
  leader.close();
  // Miniflare RPC results belong to the current runtime. Copy scalar values before replacement.
  const { counter: initialCounter, writes: initialWrites, size } = await room.stats();
  server.size(size);
  const marks: string[] = [];
  const started = new Map<string, { time: number; writer: number }>();
  const seen: number[] = [];
  const observed = new Map<string, bigint>();
  const byMark = new Map<string, string>();
  function observe(machine: number, id: string) {
    const stamp = started.get(id);
    const bit = 1n << BigInt(machine);
    const mask = observed.get(id) ?? 0n;
    if (stamp && stamp.writer !== machine && !(mask & bit)) {
      observed.set(id, mask | bit);
      seen.push(now() - stamp.time);
    }
  }
  // All machines are in this one process. Intern equal immutable bytes after
  // checking them, so the load generator can hold sixty-four full folders.
  const pool = new Map<string, File>();
  const states = Array.from({ length: machines }, (_, i) => ({
    i,
    folder: new Map(initial),
    disk: [] as Write[],
    accepted: new Map<string, File>(),
    cursor: 10000,
    c: undefined as Socket | undefined,
    due: 0,
    wait: 1000,
  }));
  type Machine = (typeof states)[number];
  let pause = 0,
    peak = rss(),
    reads = 0,
    behind = 0;
  let probe = 0;
  const eventLoop = monitorEventLoopDelay({ resolution: 10 });
  eventLoop.enable();
  async function open(m: Machine) {
    const name = "m" + m.i;
    const c = await connect(h, drive, name, {}, m.cursor, sign, server.grant(drive, name), (page, ack) => {
      for (const f of page.files) {
        const prior = pool.get(f.id);
        if (prior) assert(prior.text === f.text && prior.path === f.path);
        else pool.set(f.id, f);
        const old = m.folder.get(f.path)?.text;
        m.folder.set(f.path, prior ?? f);
        // A single delivered log prefix may contain several new contributions.
        if (f.kind === "added") {
          for (const mark of f
            .text!.slice(old?.length ?? 0)
            .trim()
            .split("\n")) {
            const id = byMark.get(mark);
            if (id) observe(m.i, id);
          }
        } else if (f.kind !== "beside") observe(m.i, f.save_id);
      }
      m.cursor = page.counter;
      ack();
    });
    assert(!c.welcome.compare);
    m.c = c;
  }
  await Promise.all(states.map(open));
  const startTime = now();
  async function flush(m: Machine) {
    // Two edits of one local file can fall in the same gathering interval.
    // Chain the second to the first receipt. Edits from different machines
    // still race, and independent additions need no predecessor.
    while (m.disk.length) {
      const paths = new Set<string>();
      const sent = m.disk.filter((item) => {
        if (item.operation === "add") return true;
        if (paths.has(item.path)) return false;
        paths.add(item.path);
        return true;
      });
      const c = m.c!;
      const t = now();
      c.send("save", { entries: sent });
      const r = await c.next("answers");
      pause = Math.max(pause, now() - t);
      assert.equal(sent.length, r.answers.length);
      for (const [i, a] of r.answers.entries()) {
        assert(["saved", "merged", "both"].includes(a.result), a.code ?? a.result);
        if (a.result === "both") conflictCopies++;
        m.accepted.set(sent[i].path, a.newest);
      }
      const finished = new Set(sent);
      m.disk = m.disk.filter((item) => !finished.has(item));
      for (const item of m.disk) item.base = m.accepted.get(item.path)!.id;
      m.wait = r.gatherMs;
    }
  }
  let restart = 0,
    n = 0;
  for (let tick = 0; tick < seconds; tick++) {
    const end = startTime + (tick + 1) * 1000;
    const count = Math.floor(((tick + 1) * agents * speed) / 60);
    const checks: Promise<void>[] = [];
    const ping = now();
    checks.push(
      room.stats().then((s) => {
        probe = Math.max(probe, now() - ping);
        if (tick % 300 === 0) server.size(s.size);
      }),
    );
    for (; n < count; n++) {
      const { agent, path, mark, add, text } = plan(n, agents, seed);
      const m = states[agent % machines];
      const known = m.accepted.get(path);
      const visible = m.folder.get(path)!;
      const base = known && known.change > visible.change ? known : visible;
      const save = entry(path, text, base.id, uuid(seed, n));
      if (add) {
        save.operation = "add";
        byMark.set(mark, save.saveId);
      }
      m.disk.push(save);
      marks.push(save.saveId + " " + mark);
      started.set(save.saveId, { time: startTime + (60000 * n) / (agents * speed), writer: m.i });
      if (n % 20 === 19) {
        const other = states[(m.i + 1) % machines];
        const previous = (n - 1) * 37 + seed;
        let file = other.folder.get("note" + ((previous % agents) + 3))!;
        if (!file.machine_id || file.machine_id === "m" + other.i) {
          for (const candidate of other.folder.values()) {
            if (candidate.machine_id && candidate.machine_id !== "m" + other.i) {
              file = candidate;
              break;
            }
          }
        }
        other.c!.send("read", { versionId: file.id });
        checks.push(
          other.c!.next("read").then((r) => {
            assert.equal(r.text, file.text);
            reads++;
          }),
        );
      }
    }
    await Promise.all(checks);
    await delay(Math.max(0, end - now()));
    await Promise.all(
      states.map(async (m) => {
        if (tick >= m.due || tick === seconds - 1) {
          await flush(m);
          m.due = tick + m.wait / 1000;
        }
      }),
    );
    if (tick === Math.floor(seconds / 2)) {
      const time = now();
      previousWrites = (await room.stats()).writes;
      for (const m of states) m.c!.close();
      await Promise.all(states.map((m) => m.c!.closed));
      await h.replace();
      room = h.inspect(drive);
      await Promise.all(states.map(open));
      restart = now() - time;
    }
    behind = Math.max(behind, now() - end);
    if (tick % 5 === 0) peak = Math.max(peak, rss());
    if (tick % 30 === 29) console.log({ speed, seconds: tick + 1, saves: n, reads, peak, behind });
  }
  const final = await room.stats();
  await until(() => states.every((m) => m.cursor === final.counter));
  const duration = now() - startTime;
  eventLoop.disable();
  const expected = await list(states[0].c!);
  for (const m of states) {
    assert.equal(m.disk.length, 0);
    assert.equal(m.folder.size, expected.size);
    for (const [path, f] of expected) {
      const actual = m.folder.get(path);
      if (actual?.id !== f.id || actual.text !== f.text) throw Error("folders differ");
    }
    m.c!.close();
  }
  const ids = await room.audit();
  const missing = new Set(marks);
  let extra = 0;
  for (const id of ids) if (!missing.delete(id)) extra++;
  const errors = missing.size + extra;
  assert.equal(errors, 0, "missing or duplicate save marks");
  await room.cleanup(Date.now() + 31 * 86400000);
  const expired = await room.stats();
  seen.sort((a, b) => a - b);
  return {
    speed,
    n,
    errors,
    reads,
    railway: server.railway,
    planetScale: server.planetScale,
    probe,
    seconds: duration / 1000,
    versions: final.counter - initialCounter,
    conflictCopies,
    rows: (previousWrites + expired.writes - initialWrites) / (final.counter - initialCounter),
    seen: seen.length,
    p95: seen[Math.ceil(n * (machines - 1) * 0.95) - 1] ?? Infinity,
    p99: seen[Math.ceil(n * (machines - 1) * 0.99) - 1] ?? Infinity,
    tickets: server.grants.size,
    sizes: server.reports,
    restart,
    peakMiB: peak,
    maxReplyMs: pause,
    nodePauseMs: eventLoop.max / 1e6,
    behind,
  };
}
export async function run(seconds: number, speed: number, machines = 64, agents = 1000) {
  const h = await start();
  try {
    return await load(h, seconds, speed, machines, agents);
  } finally {
    await h.close();
  }
}
