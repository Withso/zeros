import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { monitorEventLoopDelay } from "node:perf_hooks";
import WebSocket from "ws";
import { bind, entry, type Reply } from "../test/harness";
import { plan, until, uuid } from "./run";

type File = Reply["files"][number];
type Save = ReturnType<typeof entry>;
type Socket = Awaited<ReturnType<typeof bind>>;
export interface Setup {
  url: string;
  drive: string;
  sign: string;
  initial: Map<string, File>;
  counter: number;
  offset: number;
  workers: number;
  grants: string[];
  agents: number;
  seed: number;
  speed: number;
  aligned: boolean;
  seconds: number;
  large?: boolean;
}
export async function download(url: string, drive: string, grant: string, file: File) {
  if (file.text !== undefined) return;
  const endpoint = new URL("/" + drive + "/content/" + file.id, url);
  assert.equal(endpoint.hostname, "127.0.0.1");
  const r = await fetch(endpoint, { headers: { Authorization: "Bearer " + grant } });
  assert.equal(r.status, 200);
  file.text = await r.text();
  assert.equal(createHash("sha256").update(file.text).digest("hex"), file.sha256);
}

export function digest(folder: Map<string, File>) {
  const hash = createHash("sha256");
  for (const path of [...folder.keys()].sort()) {
    const f = folder.get(path)!;
    hash.update(JSON.stringify([path, f.id, f.text]));
  }
  return hash.digest("hex");
}
export const clock = () => performance.timeOrigin + performance.now();

export async function machines(config: Setup) {
  const { speed, seconds, agents, seed, initial, counter, grants, offset, workers } = config;
  const count = grants.length;
  const states = grants.flatMap((_, i) =>
    i % workers === offset
      ? [
          {
            i,
            cursor: counter,
            folder: new Map(initial),
            disk: [] as Save[],
            accepted: new Map<string, File>(),
            socket: undefined as Socket | undefined,
            due: 0,
          },
        ]
      : [],
  );
  const messages: Record<string, number> = {};
  const histogram = new Map<number, number>();
  const pool = new Map<string, File>();
  const known = new Map<string, number>();
  const observed = new Map<string, bigint>();
  const writers: number[] = [];
  const total = Math.floor((seconds * agents * speed) / 60);
  for (let n = 0; n < total; n++) {
    const { agent, mark } = plan(n, agents, seed);
    known.set(uuid(seed, n), n);
    known.set(mark, n);
    writers.push(agent % count);
  }
  let start = 0,
    maxReply = 0,
    lastSent = 0,
    conflicts = 0,
    saves = 0,
    reads = 0,
    behind = 0;
  const lag = monitorEventLoopDelay({ resolution: 10 });
  let cpu = process.cpuUsage();
  function observe(i: number, key: string) {
    const n = known.get(key);
    if (n === undefined || writers[n] === i) return;
    const bit = 1n << BigInt(i),
      mask = observed.get(String(n)) ?? 0n;
    if (mask & bit) return;
    observed.set(String(n), mask | bit);
    const ms = Math.ceil(clock() - start - (60000 * n) / (agents * speed));
    histogram.set(ms, (histogram.get(ms) ?? 0) + 1);
  }
  let origin = config.url;
  async function open(url: string) {
    origin = url;
    const endpoint = new URL("/" + config.drive, url);
    assert.equal(endpoint.hostname, "127.0.0.1");
    endpoint.protocol = "ws:";
    await Promise.all(
      states.map(async (m) => {
        const ws = new WebSocket(endpoint, { headers: { Authorization: "Bearer " + grants[m.i] } });
        await new Promise<void>((resolve, reject) => {
          ws.once("open", resolve);
          ws.once("error", reject);
        });
        const socket = await bind(
          ws as unknown as Parameters<typeof bind>[0],
          m.cursor,
          config.sign,
          async (page, ack) => {
            for (const f of page.files) {
              if (f.text === undefined) await download(url, config.drive, grants[m.i], f);
              const prior = pool.get(f.id);
              if (prior) assert(prior.text === f.text && prior.path === f.path);
              else pool.set(f.id, f);
              const old = m.folder.get(f.path)?.text;
              m.folder.set(f.path, prior ?? f);
              if (f.kind === "added") {
                for (const mark of f
                  .text!.slice(old?.length ?? 0)
                  .trim()
                  .split("\n"))
                  observe(m.i, mark);
              } else if (f.kind === "beside") {
                // The displaced content carries the original mark but the new save ID.
                observe(m.i, f.text!.split(" ", 1)[0]);
              } else observe(m.i, f.save_id);
            }
            m.cursor = page.counter;
            ack();
          },
          (type) => {
            messages[type] = (messages[type] ?? 0) + 1;
          },
        );
        assert(!socket.welcome.compare);
        m.socket = socket;
      }),
    );
  }
  async function flush(m: (typeof states)[number], tick: number) {
    while (m.disk.length) {
      const unique = new Set<string>();
      const batch = m.disk.filter((op) => {
        if (op.operation === "add") return true;
        if (unique.has(op.path)) return false;
        unique.add(op.path);
        return true;
      });
      const t = clock(),
        socket = m.socket!;
      lastSent = t;
      socket.send("save", {
        entries: batch.map((op) =>
          op.text.length > 65536 ? { ...op, bytes: Buffer.byteLength(op.text), text: undefined } : op,
        ),
      });
      const r = await socket.next("answers");

      assert.equal(r.answers.length, batch.length);
      for (const [i, answer] of r.answers.entries()) {
        let a = answer;
        if (a.result === "upload") {
          const response = await fetch(new URL("/" + config.drive + "/upload/" + a.upload, origin), {
            method: "PUT",
            headers: { Authorization: "Bearer " + grants[m.i] },
            body: batch[i].text,
          });
          assert.equal(response.status, 200);
          a = await response.json();
        }
        assert(["saved", "merged", "both"].includes(a.result), a.code ?? a.result);
        if (a.result === "both") conflicts++;
        m.accepted.set(batch[i].path, a.newest);
        saves++;
      }
      maxReply = Math.max(maxReply, clock() - t);
      const sent = new Set(batch);
      m.disk = m.disk.filter((op) => !sent.has(op));
      for (const op of m.disk) op.base = m.accepted.get(op.path)!.id;
      const period = r.gatherMs / 1000;
      // At the change to ten-second batches, take the next slot assigned
      // to this machine. Subsequent batches are a full period apart.
      m.due = config.aligned ? tick + period : tick + 1 + ((((m.i - tick - 1) % period) + period) % period);
    }
  }
  // Each machine advances on its own clock. Only a planned restart or the
  // final comparison waits for other machines.
  async function work(m: (typeof states)[number], from: number, to: number) {
    for (let tick = from; tick < to; tick++) {
      const end = start + (tick + 1) * 1000;
      await delay(Math.max(0, end - 1000 - clock()));
      const checks: Promise<void>[] = [];
      for (let n = Math.floor((tick * agents * speed) / 60); n < Math.floor(((tick + 1) * agents * speed) / 60); n++) {
        const writer = writers[n];
        if (writer === m.i) {
          const { path, text, add } = plan(n, agents, seed);
          const prior = m.accepted.get(path),
            visible = m.folder.get(path)!;
          const op = entry(
            path,
            config.large && text.length === 61440 ? text.padEnd(100000, "x") : text,
            prior && prior.change > visible.change ? prior.id : visible.id,
            uuid(seed, n),
          );
          if (add) op.operation = "add";
          m.disk.push(op);
        }
        if (n % 20 === 19 && (writer + 1) % count === m.i) {
          const other = m.folder.get("note" + ((((n - 1) * 37 + seed) % agents) + 3))!;
          const file =
            other.machine_id && other.machine_id !== "m" + m.i
              ? other
              : ([...m.folder.values()].find((f) => f.machine_id && f.machine_id !== "m" + m.i) ?? other);
          m.socket!.send("read", { versionId: file.id });
          checks.push(
            m.socket!.next("read").then(async (r) => {
              if (r.text === undefined) {
                const copy = { ...file, text: undefined };
                await download(origin, config.drive, grants[m.i], copy);
                r.text = copy.text!;
              }
              assert.equal(r.text, file.text);
              reads++;
            }),
          );
        }
      }
      await Promise.all(checks);
      await delay(Math.max(0, end - clock()));
      if (tick >= m.due || tick === seconds - 1) await flush(m, tick);
      behind = Math.max(behind, clock() - end);
    }
  }
  async function close() {
    await Promise.all(
      states.map(async (m) => {
        m.socket!.close();
        await m.socket!.closed;
      }),
    );
  }
  await open(config.url);
  return {
    async run(time: number, from: number, to: number) {
      if (from === 0) {
        start = time;
        cpu = process.cpuUsage();
        lag.enable();
      }
      await Promise.all(states.map((m) => work(m, from, to)));
    },
    close,
    open,
    async finish(last: number) {
      await until(() => states.every((m) => m.cursor === last));
      const end = clock(),
        used = process.cpuUsage(cpu);
      lag.disable();
      await close();
      const reference = states[0].folder;
      for (const m of states) {
        assert.equal(m.disk.length, 0);
        assert.equal(m.folder.size, reference.size);
        for (const [path, f] of reference) {
          const other = m.folder.get(path);
          assert(other?.id === f.id && other.text === f.text);
        }
      }
      return {
        end,
        hash: digest(reference),
        messages,
        histogram,
        saves,
        reads,
        conflicts,
        maxReply,
        lastSent,
        behind,
        nodeMs: (used.user + used.system) / 1000,
        maxLag: lag.max / 1e6,
      };
    },
  };
}
