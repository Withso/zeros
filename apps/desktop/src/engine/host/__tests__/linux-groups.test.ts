import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { enterServiceGroup, HostGroups, openHostGroups, reserve, workLimit, workloadGroup } from "../linux-groups";

const MB = 2 ** 20, GB = 2 ** 30, LABEL = "build.zeros.host.0b1c", SERVICE = `/user.slice/app.slice/${LABEL}.service`;
const put = (file: string, text: string | number) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, String(text)); };

/** A stand-in for /sys/fs/cgroup and /proc. What the kernel does with it, the real run shows (linux-groups-real.ts). */
function computer(own = SERVICE) {
  const root = mkdtempSync(join(tmpdir(), "groups-")), proc = join(root, "proc"), base = join(root, "cg", SERVICE), work = join(base, "work");
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  put(join(proc, "self/cgroup"), `0::${own}\n`);
  put(join(base, "cgroup.controllers"), "cpu memory pids\n");
  const memory = (values: { total: number; available: number; swapFree?: number }) => put(join(proc, "meminfo"),
    `MemTotal: ${values.total / 1024} kB\nMemAvailable: ${values.available / 1024} kB\nSwapFree: ${(values.swapFree ?? 0) / 1024} kB\n`);
  /** `held`: what can't be reclaimed. */
  const holds = (dir: string, held: number, cache = 0) => {
    put(join(dir, "memory.current"), held + cache);
    put(join(dir, "memory.stat"), `anon ${held}\nactive_file ${cache / 2}\ninactive_file ${cache / 4}\nslab_reclaimable ${cache / 4}\n`);
  };
  const program = (group: string, pid: number, parent: number, resident = 0, score = 800) => {
    const list = join(group, "cgroup.procs");
    put(list, (existsSync(list) ? readFileSync(list, "utf8") : "") + pid + "\n");
    put(join(proc, String(pid), "status"), `Name:\tcc\nPPid:\t${parent}\nVmRSS:\t  ${resident / 1024} kB\n`);
    put(join(proc, String(pid), "oom_score_adj"), score);
  };
  const score = (pid: number) => Number(readFileSync(join(proc, String(pid), "oom_score_adj"), "utf8"));
  const limit = () => Number(readFileSync(join(work, "memory.max"), "utf8"));
  // The kernel removes a group with its files, and only one that nothing runs in.
  const remove = async (dir: string) => { if (existsSync(join(dir, "cgroup.procs")) && readFileSync(join(dir, "cgroup.procs"), "utf8")) throw Error("EBUSY"); rmSync(dir, { recursive: true }); };
  mkdirSync(work);
  let now = 1_000_000;
  const groups = () => new HostGroups(work, { proc, pid: 10, remove, now: () => now });
  return { root: join(root, "cg"), proc, base, work, memory, holds, program, score, limit, groups, later: (ms: number) => { now += ms; } };
}

it.each([
  // total, others use, swap: the least that stays free, and what all agents get together
  [2, 0.6, 0, 128, 1.27], [2, 0.6, 2, 128, 1.27], [4, 0.6, 0, 205, 3.2], [8, 0.6, 0, 410, 7], [8, 4, 0, 410, 3.6],
  [16, 0.6, 0, 819, 14.6], [16, 4, 16, 819, 11.2], [64, 0.6, 0, 1024, 62.4], [64, 4, 0, 1024, 59],
])("on a computer with %d GB where others use %d GB, and %d GB of swap, keeps %d MB free and gives agents %d GB", (total, others, swap, kept, given) => {
  expect(Math.round(reserve(total * GB) / MB)).toBe(kept);
  for (const held of [0, 1]) for (const groups of [1, 8]) {
    const limit = workLimit({ total: total * GB, available: (total - others - held) * GB, swapFree: swap * GB, held: held * GB, groups, mayEnd: 0 });
    expect(limit / GB).toBeCloseTo(given, 1);
  }
});

it("lets another program that grows take back only what it needs, from swap or from one build, and no agent's last steps", () => {
  const kept = reserve(16 * GB), short = { total: 16 * GB, available: 519 * MB, swapFree: 0, held: 9 * GB, groups: 2, mayEnd: 0 }, missing = kept - 519 * MB;
  expect(workLimit({ ...short, mayEnd: 2 * GB })).toBe(9 * GB - missing);
  expect(workLimit({ ...short, swapFree: 4 * GB })).toBe(9 * GB - missing);
  // At what they hold, the next small step would already end one. Without a build that would be an agent.
  for (const mayEnd of [0, kept / 2 - MB]) expect(workLimit({ ...short, mayEnd })).toBe(9 * GB + Math.floor(kept / 2));
  const last = { ...short, available: kept + 10 * MB };
  expect(workLimit(last)).toBe(9 * GB + Math.floor(kept / 2));
  for (const other of [{ mayEnd: 2 * GB }, { swapFree: 4 * GB }]) expect(workLimit({ ...last, ...other })).toBe(9 * GB + 10 * MB);
  // Idle agents keep what they need to live.
  expect(workLimit({ ...short, held: 600 * MB, swapFree: 4 * GB })).toBe(512 * MB);
  expect(workLimit({ ...short, held: 300 * MB, swapFree: 4 * GB })).toBe(300 * MB);
});

it("counts the files that a build has read only once", async () => {
  const c = computer(), groups = c.groups(), group = groups.create(true)!;
  c.memory({ total: 16 * GB, available: 13 * GB });
  for (const dir of [c.work, group]) c.holds(dir, 2 * GB, 9 * GB);
  await groups.look();
  expect(c.limit()).toBe(2 * GB + 13 * GB - Math.round(reserve(16 * GB)));
});

it("marks the commands that hold most in one group, never an agent, and takes it back", async () => {
  const c = computer(), groups = c.groups(), agent = groups.create(true)!, other = groups.create(true)!, shell = groups.create()!;
  // Supervisor 21, agent 22, its commands 23 and 24; 25 was left running and has lost its parent.
  for (const [pid, parent, resident] of [[21, 10, 50], [22, 21, 300], [23, 22, 70], [24, 23, 90], [25, 1, 5]] as const) c.program(agent, pid, parent, resident * MB);
  for (const [pid, parent, resident] of [[31, 10, 50], [32, 31, 900], [33, 32, 100]] as const) c.program(other, pid, parent, resident * MB);
  for (const [pid, parent] of [[41, 10], [42, 41]] as const) c.program(shell, pid, parent);
  c.holds(c.work, 6 * GB);
  put(join(c.proc, "10/oom_score_adj"), 200);
  const scores = () => [21, 22, 23, 24, 25, 31, 32, 33, 41, 42].map(c.score);
  c.memory({ total: 16 * GB, available: 9 * GB });
  expect(await groups.look()).toBeGreaterThan(1_000);
  expect(scores()).toEqual(Array(10).fill(800));
  c.memory({ total: 16 * GB, available: 3 * GB });
  expect(await groups.look()).toBeLessThanOrEqual(1_100);
  expect(scores()).toEqual([800, 800, 1000, 1000, 1000, 800, 800, 800, 800, 800]);
  // Then the terminal holds most, with a build: there only the shell is spared. Between 800 and 1000 the kernel would still
  // end an agent that is bigger by a fifth of the limit, so agents stand just behind the host as long as a build can go.
  c.program(shell, 43, 42, 2 * GB);
  await groups.look();
  expect(scores()).toEqual([301, 301, 800, 800, 800, 301, 301, 800, 301, 1000]);
  // Memory is there again. A host that starts anew doesn't know what the last one marked.
  c.memory({ total: 16 * GB, available: 9 * GB });
  await c.groups().look();
  expect(scores()).toEqual(Array(10).fill(800));
  // Half of a small computer is plenty too.
  c.memory({ total: 2 * GB, available: 0.4 * GB });
  await groups.look();
  expect(c.score(43)).toBe(1000);
  c.memory({ total: 2 * GB, available: GB });
  await groups.look();
  expect(scores()).toEqual(Array(10).fill(800));
});

it("ends programs of one build, by what is missing every other second, and none where only agents are", async () => {
  const c = computer(), groups = c.groups(), group = groups.create(true)!, other = groups.create(true)!, kept = reserve(16 * GB) / MB;
  c.program(group, 21, 10); c.program(group, 22, 21, 900 * MB); c.program(other, 31, 10); c.program(other, 32, 31);
  for (const dir of [c.work, group]) c.holds(dir, 4 * GB);
  c.memory({ total: 16 * GB, available: 419 * MB });
  const look = async () => { await groups.look(); return Math.round(c.limit() / MB); }, more = Math.round(4096 + kept / 2), less = Math.round(4096 - (kept - 419));
  for (let i = 0; i < 4; i++) expect(await look()).toBe(more);
  c.program(group, 23, 22, 3 * GB); c.program(other, 33, 32, 2.9 * GB);
  expect([await look(), await look(), await look(), await look()]).toEqual([less, more, less, more]);
  expect([23, 33].map(c.score)).toEqual([1000, 800]);
  // It has given something back and holds less than the other build. That one still goes on.
  const holds = (pid: number, held: number) => put(join(c.proc, String(pid), "status"), `PPid:\t22\nVmRSS:\t${held / 1024} kB\n`);
  holds(23, 2 * GB);
  await look();
  expect([23, 33].map(c.score)).toEqual([1000, 800]);
  holds(23, GB);
  await look();
  expect([23, 33].map(c.score)).toEqual([800, 1000]);
  // Both builds are over.
  for (const pid of [23, 33]) rmSync(join(c.proc, String(pid)), { recursive: true });
  expect(await groups.look()).toBe(1_000);
  expect(await look()).toBe(more);
});

it("looks seldom while there is plenty and not at all without a group, and removes what nothing uses", async () => {
  const c = computer(), groups = c.groups(), used = groups.create(true)!, unused = groups.create()!;
  c.program(used, 21, 10);
  for (const dir of [c.work, used, unused]) c.holds(dir, MB);
  c.memory({ total: 64 * GB, available: 60 * GB });
  expect(await groups.look()).toBe(10_000);
  expect(existsSync(unused)).toBe(true);
  // Its program had a minute to join it.
  c.later(61_000);
  await groups.look();
  expect([used, unused].map(existsSync)).toEqual([true, false]);
  put(join(used, "cgroup.procs"), "");
  expect(await groups.look()).toBeNull();
  expect(readdirSync(c.work).filter(name => name.includes("-"))).toEqual([]);
  // One that went away in another way doesn't keep the looks going.
  rmSync(groups.create()!, { recursive: true });
  expect(await groups.look()).toBe(10_000);
  c.later(61_000);
  expect(await groups.look()).toBeNull();
});

it("goes on when a file, a program or a whole group is gone, and never throws into the host", async () => {
  const c = computer(), groups = c.groups(), gone = groups.create(true)!, group = groups.create(true)!;
  c.memory({ total: 8 * GB, available: GB });
  c.holds(c.work, 2 * GB); c.holds(group, GB);
  c.program(group, 21, 10); c.program(group, 22, 21); c.program(group, 23, 22); c.program(group, 24, 22);
  rmSync(gone, { recursive: true }); rmSync(join(c.proc, "23"), { recursive: true }); rmSync(join(c.proc, "24/oom_score_adj"));
  c.program(group, 25, 22, MB);
  await groups.look();
  expect(c.score(25)).toBe(1000);
  rmSync(join(c.proc, "meminfo"));
  await expect(groups.look()).resolves.toBe(10_000);
  rmSync(c.work, { recursive: true });
  await expect(groups.look()).resolves.toBe(10_000);
  expect(groups.create(true)).toBeNull();
});

it.runIf(process.platform === "linux")("takes over a running service, or leaves it whole wherever a step fails", () => {
  const enter = (c: ReturnType<typeof computer>, allowed = true) => enterServiceGroup(LABEL, () => allowed, { root: c.root, proc: c.proc, pid: 10 });
  const good = computer();
  rmSync(good.work, { recursive: true });
  expect(enter(good)).toBe(true);
  const read = (...file: string[]) => readFileSync(join(good.base, ...file), "utf8");
  expect([read("host/cgroup.procs"), read("cgroup.subtree_control"), read("work/cgroup.subtree_control")]).toEqual(["10", "+memory", "+memory"]);

  // Not its own service, not allowed (a reload that failed), or no memory controller: untouched.
  for (const c of [computer("/user.slice/session-1.scope"), computer(), computer()].map((one, at) => {
    if (at === 2) put(join(one.base, "cgroup.controllers"), "cpu pids\n");
    return { one, allowed: at !== 1 };
  })) {
    expect(enter(c.one, c.allowed)).toBe(false);
    expect(existsSync(join(c.one.base, "host"))).toBe(false);
  }
  // A folder where a file belongs refuses every write.
  for (const broken of ["host/cgroup.procs", "cgroup.subtree_control", "work/cgroup.subtree_control"]) {
    const c = computer();
    mkdirSync(join(c.base, broken), { recursive: true });
    expect(enter(c)).toBe(false);
    if (broken !== "host/cgroup.procs") expect(readFileSync(join(c.base, "cgroup.procs"), "utf8")).toBe("10");
    if (broken.startsWith("work")) expect(readFileSync(join(c.base, "cgroup.subtree_control"), "utf8")).toBe("-memory");
  }
});

it.runIf(process.platform === "linux")("gives groups only below its own service, and says once why not", () => {
  const said: string[] = [], open = (own: string, ready = true) => {
    const c = computer(own);
    if (!ready) rmSync(c.work, { recursive: true });
    return openHostGroups(line => said.push(line), { root: c.root, proc: c.proc });
  };
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); openHostGroups(() => {}, { proc: "/nonexistent" }); });
  expect(open("/user.slice/session-1.scope")).toBeNull();
  // A host that an agent started.
  expect(open(SERVICE + "/work/agent-1-1")).toBeNull();
  expect(open(SERVICE)).toBeNull();
  expect(open(SERVICE + "/host", false)).toBeNull();
  expect(said).toEqual(Array(4).fill(expect.stringMatching(/^Agents share one memory group here: .+\.$/)));
  expect(workloadGroup()).toBeNull();
  const groups = open(SERVICE + "/host");
  expect(groups).not.toBeNull();
  expect(said).toHaveLength(4);
  const group = workloadGroup(true)!;
  expect(readFileSync(join(group, "memory.low"), "utf8")).toBe(String(256 * MB));
});
