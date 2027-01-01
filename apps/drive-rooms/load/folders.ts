// Local only. The eight programs have independent event loops and private
// SQLite journals. Only the agents and the control plane are simulated.
import assert from "node:assert/strict";
import { fork, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { connect, start, ticket } from "../test/harness";
import { list, uuid } from "./run";
import { folderProbes } from "./folder-probes";
import { workerd } from "./room-process";
import { cable } from "./folder-link";
import { populate } from "./grown";
import type { Message, Reading } from "./folder-process";

const mode = process.argv[2] ?? "short";
const rehearsal = mode === "rehearsal";
assert(["short", "normal", "fast", "soak", "rehearsal"].includes(mode));
const seconds = Number(
  process.argv[3] ??
    ({ short: 30, normal: 300, fast: 300, soak: 1800, rehearsal: 155 } as Record<string, number>)[mode],
);
const speed = mode === "fast" ? 10 : 1,
  agents = 1000,
  seed = 731;
const root = mkdtempSync(join(tmpdir(), "folders-")),
  drive = randomUUID(),
  project = randomUUID();
const slots = Array.from({ length: 8 }, (_, i) => i);
const home = (i: number) => join(root, "pc" + i);
const folder = (i: number) => join(home(i), "project/.context/drive");
const h = await start();
let room = h.inspect(drive);
const soak = mode === "soak" || rehearsal;
const links = soak ? await Promise.all([...slots, 8].map(async () => cable(await h.url()))) : [];
const asleep = new Set<number>(),
  offline = new Set<number>();
const launchUrl = (i: number, url: string) => links[i]?.origin ?? url;
let starts = 0;
const retired: Reading[] = [];
const faults: string[] = [];
function note(label: string) {
  faults.push(label);
  console.log("fault", label);
}
const check = async (fn: () => boolean | Promise<boolean>, label: string, ms = 120000) => {
  const limit = performance.now() + ms;
  while (!(await fn())) {
    if (performance.now() > limit) throw Error("Timed out: " + label);
    await delay(100);
  }
};
const workspaces = slots.map(() => randomUUID());
const children = new Map<number, ChildProcess>(),
  pending = new Map<string, number>(),
  watchers: FSWatcher[] = [];
const samples = new Map<string, Map<number, number>>(),
  expected = new Map<string, { writer: number; when: number; hash: string }>();
const seenReads = new Set<string>(),
  errors: string[] = [];
const hash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const now = () => performance.now();
const limit = 10_000_000_000;
const token = (i: number, revision = 1) => ticket(drive, "pc" + i, { limit, revision });
const post = (i: number, m: Message) => children.get(i)!.send(m);
async function boot(i: number, url: string, skew = 0, expired = false) {
  const origin = launchUrl(i, url);
  starts++;
  const child = fork(new URL("./folder-process.ts", import.meta.url), [], {
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  children.set(i, child);
  child.on("message", (msg: { error?: string; ack?: string; log?: string; stats?: Reading }) => {
    if (msg.error) errors.push(msg.error);
    if (msg.log) console.log("pc", i, msg.log);
    if (msg.ack) pending.delete(msg.ack);
  });
  const first = once(child, "message");
  post(i, {
    boot: {
      home: home(i),
      workspace: workspaces[i] ?? workspaces[2],
      project,
      drive,
      origin,
      skew,
      ticket: expired ? ticket(drive, "pc" + i, { expires: Date.now() - 86400000, limit }) : token(i),
      fresh: token(i, 2),
    },
  });
  const [booted] = await Promise.race([
    first,
    delay(30000, null, { ref: false }).then(() => {
      throw Error("Boot timeout");
    }),
  ]);
  assert(booted.ready, booted.error ?? "Worker did not start");
}
const last = new Map<number, Reading>();
async function readings() {
  return Promise.all(
    [...children.keys()]
      .sort((a, b) => a - b)
      .map(async (i) => {
        if (asleep.has(i)) return last.get(i)!;
        const child = children.get(i)!;
        return new Promise<Reading>((resolve, reject) => {
          const timer = setTimeout(() => reject(Error("no reply from pc" + i)), 15000);
          const receive = (msg: { stats?: Reading }) => {
            if (!msg.stats) return;
            clearTimeout(timer);
            child.off("message", receive);
            last.set(i, msg.stats);
            resolve(msg.stats);
          };
          child.on("message", receive);
          post(i, { stats: true });
        });
      }),
  );
}
function observe(i: number) {
  const root = folder(i);
  const w = watch(root, (_, path) => {
    if (!path || path.startsWith(".")) return;
    let data: Buffer;
    try {
      data = readFileSync(join(root, path));
    } catch {
      return;
    }
    const marks = path === "log" ? data.toString().trim().split("\n") : [data.subarray(0, 24).toString().split(" ")[0]];
    for (const mark of marks) {
      const change = expected.get(mark);
      if (!change || change.writer === i) continue;
      const set = samples.get(mark) ?? new Map();
      if (set.has(i)) continue;
      if (path !== "log" && hash(data) !== change.hash) continue;
      set.set(i, now() - change.when);
      samples.set(mark, set);
      if ((parseInt(mark.slice(1), 36) + 1) % 20 === 0) seenReads.add(mark);
    }
  });
  w.on("error", (e) => errors.push(String(e)));
  watchers.push(w);
}
// Same mix and seeded order as the socket-only run. Each agent writes
// a distinct report per round so a throttled queue cannot fold two marks
// into one edit. Five agents on different disks edit each shared path.
function edit(n: number) {
  const kind = (n * 43 + seed) % 100,
    agent = (37 * n + seed) % agents,
    round = Math.floor(n / agents);
  const mark = "m" + n.toString(36);
  let i = agent % 8,
    path = "report-" + agent + "-" + round;
  if (kind >= 85 && kind < 95) {
    const rank = (kind - 85) * 10 + Math.floor((n % agents) / 100);
    path = "shared-" + (rank % 20) + "-" + round;
    const writers = slots.filter((x) => !asleep.has(x));
    i = writers[((rank % 20) + Math.floor(rank / 20)) % writers.length];
  }
  // A sleeping program has no agents. The disconnected one keeps
  // writing to its local folder. Direct append calls need a live room.
  if (asleep.has(i) || (offline.has(i) && kind >= 95 && kind < 99)) {
    i = slots.filter((x) => !asleep.has(x) && !offline.has(x))[n % 6];
  }
  const text = (mark + " ").padEnd(kind === 99 ? 100000 : kind >= 85 ? 12 : 4096, "x");
  expected.set(mark, { writer: i, when: now(), hash: hash(text) });
  if (kind >= 95 && kind < 99) {
    pending.set(mark, i);
    post(i, { append: { id: uuid(seed, n), mark } });
  } else writeFileSync(join(folder(i), path), text);
}
async function verify(after: number) {
  const audit = await room.audit(after, drive);
  const entries = audit.filter((s) => !s.includes(" probe-"));
  if (soak) {
    const probes = audit.map((line) => line.split(" ")[1]).filter((m) => m.startsWith("probe-"));
    console.log({ starts, faults, probes });
    assert.deepEqual(probes.sort(), ["probe-no-reply", "probe-queued", "probe-twin"]);
  }
  const missing = new Set(expected.keys());
  const duplicates: string[] = [];
  for (const saved of entries) {
    const mark = saved.split(" ")[1];
    if (!missing.delete(mark)) duplicates.push(mark);
  }
  const reader = await connect(h, drive, "observer", { limit });
  const files = await list(reader);
  reader.close();
  let bad = 0;
  for (const i of slots) {
    const actual = new Set(readdirSync(folder(i)).filter((name) => !name.startsWith(".")));
    for (const [name, f] of files) {
      if (!actual.delete(name) || hash(readFileSync(join(folder(i), name))) !== f.sha256) bad++;
    }
    bad += actual.size;
  }
  const times = [...samples.values()].flatMap((row) => [...row.values()]).sort((a, b) => a - b);
  const pct = (p: number) => times[Math.ceil(p * expected.size * 7) - 1] ?? "unseen";
  console.log({
    files: files.size,
    bad,
    marks: entries.length,
    lost: missing.size,
    doubled: duplicates.length,
    missing: [...missing].slice(0, 10),
    duplicates: duplicates.slice(0, 10),
    observations: times.length,
    expected: expected.size * 7,
    p95: pct(0.95),
    p99: pct(0.99),
    reads: seenReads.size,
    errors: errors.slice(0, 5),
  });
  assert.equal(bad + missing.size + duplicates.length + errors.length, 0);
  assert.equal(seenReads.size, Math.floor(expected.size / 20));
}
try {
  console.log({ mode, seconds, speed, seed, agents, programs: slots.length });
  if (mode === "normal" || mode === "fast") await populate(room);
  else await room.seed(rehearsal ? 100 : 10000, true);
  const counter = (await room.stats()).counter;
  let url = await h.url();
  const cold = now();
  await Promise.all(slots.map((i) => boot(i, url)));
  await check(
    () =>
      slots.every(
        (i) =>
          existsSync(join(folder(i), rehearsal ? "note100" : "note10000")) &&
          readdirSync(folder(i)).length === (rehearsal ? 101 : 10001),
      ),
    "inventory",
    240000,
  );
  for (const i of slots) observe(i);
  const before = await readings(),
    baseline = await room.stats(),
    baseRows = baseline.writes + baseline.keys.rows;
  const baseCPU = workerd().cpu;
  let org = h.organization("local"),
    priorRows = 0,
    priorReports = 0,
    priorRoomCPU = 0,
    roomPeak = 0;
  const kill = async (i: number) => {
    const child = children.get(i)!;
    await readings();
    retired.push(last.get(i)!);
    const done = once(child, "exit");
    child.kill("SIGKILL");
    await done;
    children.delete(i);
  };
  const relaunch = async (i: number, skew = 0, expired = false) => {
    await boot(i, url, skew, expired);
    for (const [mark, writer] of pending)
      if (writer === i) post(i, { append: { mark, id: uuid(seed, parseInt(mark.slice(1), 36)) } });
  };
  const probe = (i: number, name: string) => writeFileSync(join(folder(i), name), "probe-" + name);
  const reached = (i: number, name: string) =>
    existsSync(join(folder(i), name)) && readFileSync(join(folder(i), name), "utf8") === "probe-" + name;
  let side: Promise<void> | undefined;
  async function disrupt(tick: number) {
    if (tick === 5)
      side = folderProbes(h, join(root, "probes")).catch((e) => {
        console.error(e);
        errors.push(String(e));
      });
    if (tick === 30) {
      links[2].cut();
      offline.add(2);
      probe(2, "queued");
      await check(async () => (await readings())[2].pending > 0, "durable queue");
      await kill(2);
      cpSync(home(2), home(8), { recursive: true });
      // Node 22's copy drops the private mode
      for (const id of readdirSync(join(home(8), "drive"))) chmodSync(join(home(8), "drive", id), 0o700);
      links[2].restore();
      offline.delete(2);
      await Promise.all([relaunch(2), boot(8, url)]);
      probe(8, "twin");
      note("kill before send and fork the queue");
    }
    if (tick === 75) {
      assert(reached(0, "queued") && reached(0, "twin"));
      // Membership ends at the issuer before its revocation reaches the
      // room. Otherwise the ticket stub immediately grants access again.
      post(8, { remove: true });
      await readings();
      await room.revoke("pc8", 1);
      probe(8, "after-removal");
      note("remove copied member");
    }
    if (tick === 90) {
      if (!rehearsal) assert((await readings())[8].refusals > 0);
      assert(!reached(0, "after-removal"));
      await kill(8);
    }
    if (tick === 120) {
      links[3].dropReplies();
      probe(3, "no-reply");
      await check(() => reached(4, "no-reply"), "commit before reply", 30000);
      await kill(3);
      links[3].restore();
      await relaunch(3);
      note("kill after commit before reply");
    }
    if (tick === 180) {
      links[0].cut();
      offline.add(0);
      note("network down");
    }
    if (tick === 480) {
      links[0].restore();
      offline.delete(0);
      note("network restored");
    }
    if (tick === 540) {
      children.get(1)!.kill("SIGSTOP");
      asleep.add(1);
      note("sleep");
    }
    if (tick === 700) {
      for (const i of slots) post(i, { storageDown: true });
      note("R2 reads unavailable");
    }
    if (tick === 760) {
      for (const i of slots) post(i, { storageDown: false });
      const failed = (await readings()).reduce((n, r) => n + r.storageErrors, 0);
      assert(failed > 0);
      note("R2 restored after " + failed + " failed downloads");
    }
    if (tick === 1140) {
      children.get(1)!.kill("SIGCONT");
      asleep.delete(1);
      note("wake");
    }
    if (tick === 1200) {
      await kill(5);
      await room.setTime(Date.now() + 25 * 3600000);
      await relaunch(5, -48 * 3600000, true);
      offline.add(5);
      note("25 hour jump, skewed clock, expired ticket");
    }
    if (tick === 1250) {
      assert((await readings())[5].tickets >= 2);
      offline.delete(5);
      await room.setTime(Date.now());
      note("replacement ticket");
    }
  }
  console.log(
    "ready",
    Math.round(now() - cold),
    "ms",
    counter,
    before.map((s) => s.lists),
  );
  const events = monitorEventLoopDelay({ resolution: 10 });
  events.enable();
  let worst = 0,
    peak = 0,
    recovery = 0;
  const begin = now();
  for (let tick = 0; tick < seconds; tick++) {
    await delay(Math.max(0, begin + tick * 1000 - now()));
    if (soak) {
      // The short rehearsal exercises the same boundaries without claiming
      // the outages lasted as long as they do in the thirty-minute run.
      const times: Record<number, number> = {
        2: 5,
        6: 30,
        15: 75,
        18: 90,
        22: 120,
        30: 180,
        43: 480,
        60: 540,
        62: 700,
        76: 760,
        90: 1140,
        94: 1200,
        129: 1250,
      };
      await disrupt(rehearsal ? (times[tick] ?? -1) : tick);
    }
    for (let n = Math.floor((tick * agents * speed) / 60); n < Math.floor(((tick + 1) * agents * speed) / 60); n++)
      edit(n);
    const time = now(),
      s = await room.stats();
    await org.calls();
    worst = Math.max(worst, now() - time);
    roomPeak = Math.max(roomPeak, workerd().rss);
    if (tick % 30 === 0) {
      const r = await readings();
      peak = Math.max(peak, ...r.map((row) => row.rss));
      console.log(
        "tick",
        tick,
        s.counter - counter,
        "pending",
        r.map((v) => v.pending).join(","),
        "observed",
        samples.size,
      );
    }
    if (tick === (rehearsal ? 138 : soak ? 1350 : Math.floor(seconds / 2)) && mode !== "fast") {
      const old = await readings(),
        t = now();
      if (soak) {
        const prev = await room.stats(),
          billing = await org.calls();
        priorRoomCPU = workerd().cpu;
        priorRows = prev.writes + prev.keys.rows + billing.rows;
        priorReports = billing.reports;
        for (const link of links) link.cut();
        await h.replace();
        url = await h.url();
        room = h.inspect(drive);
        org = h.organization("local");
        for (const link of links) {
          link.release(url);
          link.restore();
        }
        note("new workerd instance, same durable storage");
      } else await room.restart();
      await check(async () => (await readings()).every((v, i) => v.resumed > old[i].resumed), "restart", 60000);
      recovery = now() - t;
      const resumed = await readings();
      assert.deepEqual(
        resumed.map((r) => r.lists),
        old.map((r) => r.lists),
      );
    }
  }
  await delay(Math.max(0, begin + seconds * 1000 - now()));
  let previous = -1,
    still = 0;
  await check(
    async () => {
      const count = (await room.stats()).counter;
      const idle = !pending.size && (await readings()).every((v) => !v.pending && v.available);
      still = idle && previous === count ? still + 1 : 0;
      previous = count;
      return still > 30;
    },
    "drain",
    300000,
  );
  events.disable();
  const end = await room.stats(),
    reports = await readings(),
    account = await org.calls();
  const versions = end.counter - counter;
  const total = (r: Reading[], key: "tickets" | "cpu" | "calls") => r.reduce((sum, item) => sum + item[key], 0);
  const processes = [...reports, ...retired];
  console.log({
    versions,
    seconds: (now() - begin) / 1000,
    recovery,
    peakMiB: peak / 1048576,
    worst,
    loopMs: events.max / 1e6,
    rows: (priorRows + end.writes + end.keys.rows - baseRows + account.rows) / versions,
    roomPeakMiB: roomPeak,
    roomCPUms: priorRoomCPU + workerd().cpu - baseCPU,
    tickets: total(processes, "tickets"),
    account: { calls: account.n, reports: priorReports + account.reports, rows: account.rows },
    cpuMs: total(processes, "cpu") - total(before, "cpu"),
    calls: total(processes, "calls") - total(before, "calls"),
  });
  if (soak) await side;
  await verify(counter);
} finally {
  for (const w of watchers) w.close();
  for (const link of links) link.close();
  for (const child of children.values()) child.kill("SIGKILL");
  await h.close();
  rmSync(root, { recursive: true, force: true });
}
