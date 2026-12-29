import { strict as assert } from "node:assert";
import { fork, execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { connect, start } from "../test/harness";
import { clock, digest, download } from "./machines";
import { Server, list, until, uuid } from "./run";
import { populate } from "./grown";
import type { Request, Report } from "./client-process";

const ticks = Number(execFileSync("getconf", ["CLK_TCK"], { encoding: "utf8" }));
function workerd() {
  let cpu = 0,
    rss = 0;
  for (const pid of readdirSync("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const stat = readFileSync("/proc/" + pid + "/stat", "utf8").split(" ");
      if (stat[1] !== "(workerd)" || Number(stat[3]) !== process.pid) continue;
      cpu += ((Number(stat[13]) + Number(stat[14])) * 1000) / ticks;
      const status = readFileSync("/proc/" + pid + "/status", "utf8");
      rss += Number(status.match(/VmRSS:\s+(\d+)/)?.[1] ?? 0);
    } catch {
      /* Process exited. */
    }
  }
  return { cpu, rss: Math.round(rss / 1024) };
}
function client() {
  const child = fork(new URL("./client-process.ts", import.meta.url), [], { serialization: "advanced" });
  return {
    command: (message: Request) =>
      new Promise<Report>((resolve, reject) => {
        const fail = () => reject(Error("Machine process exited"));
        if (child.exitCode !== null || !child.connected) return fail();
        child.once("exit", fail);
        child.once("message", (result: Report) => {
          child.off("exit", fail);
          resolve(result);
        });
        child.send(message);
      }),
    stop: () => child.kill(),
  };
}

async function run(seconds: number, speed: number, grown: boolean, aligned: boolean) {
  const h = await start();
  const drive = "parallel",
    agents = 1000,
    seed = 731;
  const group = Array.from({ length: 4 }, client);
  try {
    const server = new Server();
    const large = process.argv.includes("--large");
    const sizes = large || process.argv.includes("--sizes");
    const machines = sizes ? 50 : 64;
    const grants = Array.from({ length: machines }, (_, i) =>
      server.grant(drive, "m" + i, sizes ? 10_000_000_000 : null),
    );
    let organization = sizes ? h.organization("local") : null;
    let prior = { n: 0, rows: 0, reads: 0, reports: 0 };
    let keys = { reads: 0, rows: 0 };
    let room = h.inspect(drive);
    if (grown) await populate(room);
    else await room.seed(10000);
    const baseline = await room.stats();
    const counter = baseline.counter;
    const leader = await connect(h, drive, "m0", {}, counter, undefined, grants[0]);
    const initial = await list(leader);
    assert.equal(initial.size, 10000);
    const sign = leader.welcome.sign;
    leader.close();
    await leader.closed;
    const url = await h.url();
    await Promise.all(
      group.map((child, offset) =>
        child.command({
          setup: {
            url,
            large,
            offset,
            workers: group.length,
            grants,
            drive,
            initial,
            counter,
            sign,
            agents,
            seed,
            speed,
            aligned,
            seconds,
          },
        }),
      ),
    );
    const all = (message: Request) => Promise.all(group.map((c) => c.command(message)));
    let cpu = 0,
      peak = 0,
      restart = 0,
      priorWrites = 0,
      priorReads = 0,
      maxProbe = 0;
    let begin = workerd().cpu;
    const { reads: baseReads, writes: baseWrites, keys: baseKeys } = await room.stats();
    const parent = process.cpuUsage();
    const startAt = clock();
    if (!sizes) server.size(baseline.size);
    let probing = false;
    const interval = setInterval(async () => {
      if (probing) return;
      probing = true;
      try {
        const now = clock();
        peak = Math.max(peak, workerd().rss);
        const result = await room.stats();
        // Sample the in-memory accounting counters with the room probe, before
        // idle eviction can discard them between reservations.
        if (organization) await organization.calls();
        maxProbe = Math.max(maxProbe, clock() - now);
        if (!sizes && now - startAt < seconds * 1000) server.size(result.size);
        if (Math.floor((now - startAt) / 1000) % 30 === 0)
          console.log("elapsed", Math.round((now - startAt) / 1000), "counter", result.counter, "RSS", peak);
      } finally {
        probing = false;
      }
    }, 1000);
    try {
      const half = speed === 1 ? Math.floor(seconds / 2) : seconds;
      await all({ run: [startAt, 0, half] });
      if (half < seconds) {
        const t = clock();
        await all({ close: true });
        const before = await room.stats();
        if (organization) {
          const c = await organization.calls();
          prior = { n: c.n, rows: c.rows, reads: c.reads, reports: c.reports };
          keys = { reads: before.keys.reads, rows: before.keys.rows };
        }
        priorWrites = before.writes;
        priorReads = before.reads;
        cpu += workerd().cpu - begin;
        // A stats call cannot cross the replacement of the local runtime.
        await until(() => !probing);
        probing = true;
        await h.replace();
        room = h.inspect(drive);
        if (sizes) organization = h.organization("local");
        begin = 0;
        await all({ open: await h.url() });
        probing = false;
        restart = clock() - t;
        await all({ run: [startAt, half, seconds] });
      }
      const final = await room.stats();
      const reports = await all({ finish: final.counter });
      const end = Math.max(...reports.map((r) => r.end));
      cpu += workerd().cpu - begin;
      const parentCpu = process.cpuUsage(parent);
      clearInterval(interval);
      await until(() => !probing);
      const reader = await connect(h, drive, "m0", {}, final.counter, sign, grants[0]);
      const files = await list(reader);
      for (const f of files.values()) if (f.text === undefined) await download(await h.url(), drive, grants[0], f);
      const expected = digest(files);
      reader.close();
      const n = Math.floor((seconds * agents * speed) / 60);
      const marks = new Set(Array.from({ length: n }, (_, i) => uuid(seed, i) + " m" + i.toString(36)));
      for (const id of await room.audit(counter, drive))
        assert(marks.delete(id), "unexpected or duplicated mark " + id);
      assert.equal(marks.size, 0);
      const histogram = new Map<number, number>();
      const messages: Record<string, number> = {};
      for (const report of reports) {
        assert.equal(report.hash, expected, "files differ");
        for (const [ms, count] of report.histogram) histogram.set(ms, (histogram.get(ms) ?? 0) + count);
        for (const [kind, count] of Object.entries(report.messages)) messages[kind] = (messages[kind] ?? 0) + count;
      }
      const samples = [...histogram].sort(([a], [b]) => a - b);
      function percentile(f: number) {
        let left = Math.ceil(n * (machines - 1) * f);
        for (const [ms, count] of samples) if ((left -= count) <= 0) return ms;
        return Infinity;
      }
      const sum = (field: "saves" | "reads" | "conflicts" | "nodeMs") => reports.reduce((n, r) => n + r[field], 0);
      assert.equal(sum("saves"), n);
      assert.equal(sum("reads"), Math.floor(n / 20));
      const rowsWritten = final.writes + priorWrites - baseWrites;
      const rowsRead = final.reads + priorReads - baseReads;
      const versions = final.counter - counter;
      const inbound = Object.values(messages).reduce((a, b) => a + b, 0);
      const scale = 3600 / seconds;
      const calls = await organization?.calls();
      if (calls) assert(prior.n + calls.n > 0, "no accounting observations");
      const paid = rowsWritten + prior.rows + (calls?.rows ?? 0) + keys.rows + final.keys.rows - baseKeys.rows;
      const uploads = large ? (await (await h.bucket()).list({ prefix: drive + "/" })).objects.length : 0;
      const result = {
        uploads,
        paidPerVersion: paid / versions,
        machines,
        accounting: calls && {
          reservations: prior.n + calls.n,
          reports: prior.reports + calls.reports,
          organizationRead: prior.reads + calls.reads,
          organizationWritten: prior.rows + calls.rows,
          roomKeysRead: keys.reads + final.keys.reads - baseKeys.reads,
          roomKeysWritten: keys.rows + final.keys.rows - baseKeys.rows,
        },
        seconds,
        speed,
        grown,
        aligned,
        n,
        versions,
        errors: 0,
        reads: sum("reads"),
        conflicts: sum("conflicts"),
        restart,
        peak,
        maxProbe,
        duration: (end - startAt) / 1000,
        catchupMs: end - Math.max(...reports.map((r) => r.lastSent)),
        drainMs: end - startAt - seconds * 1000,
        maxLag: Math.max(...reports.map((r) => r.maxLag)),
        maxReply: Math.max(...reports.map((r) => r.maxReply)),
        behind: Math.max(...reports.map((r) => r.behind)),
        workerdSeconds: cpu / 1000,
        nodeSeconds: sum("nodeMs") / 1000,
        controllerSeconds: (parentCpu.user + parentCpu.system) / 1e6,
        p95: percentile(0.95),
        p99: percentile(0.99),
        seen: samples.reduce((n, [, count]) => n + count, 0),
        messages,
        inbound,
        rowsWritten,
        rowsRead,
        rowsPerVersion: rowsWritten / versions,
        tickets: server.grants.size,
        sizes: calls ? prior.reports + calls.reports : server.reports,
        hourly: {
          messages: (inbound - messages.hello) * scale + machines,
          written: rowsWritten * scale,
          read: rowsRead * scale,
        },
      };
      console.log(JSON.stringify(result, null, 2));
      if (
        (large && (paid / versions > 5 || uploads !== Math.floor(n / 100))) ||
        restart > 60000 ||
        result.catchupMs > 60000 ||
        result.drainMs > 60000 ||
        !cpu ||
        (speed === 1 && (result.p95 > 2000 || result.p99 > 5000))
      )
        process.exitCode = 1;
    } finally {
      clearInterval(interval);
    }
  } finally {
    for (const child of group) child.stop();
    await h.close();
  }
}
await run(
  Number(process.argv[2] ?? 300),
  Number(process.argv[3] ?? 1),
  !process.argv.includes("fresh"),
  !process.argv.includes("spread"),
);
