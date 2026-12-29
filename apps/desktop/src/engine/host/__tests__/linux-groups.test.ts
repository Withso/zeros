import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { enterServiceGroup, HostGroups, openHostGroups, reserve, workloadGroup } from "../linux-groups";

vi.mock("node:fs", async original => { const actual = await original<typeof import("node:fs")>(); return { ...actual, readFileSync: vi.fn(actual.readFileSync) }; });
// Only the tests look.
beforeEach(() => { vi.mocked(readFileSync).mockClear(); vi.useFakeTimers({ toFake: ["setTimeout"] }); return () => { vi.useRealTimers(); }; });

const MB = 2 ** 20, GB = 2 ** 30, LABEL = "build.zeros.host.0b1c", SERVICE = `/user.slice/app.slice/${LABEL}.service`;
const put = (file: string, text: string | number) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, String(text)); };
interface One { holds?: number; score?: number; exe?: string; input?: string; start?: number; name?: string }

/** A stand-in for /sys/fs/cgroup and /proc. What the kernel does with it, the real run shows (linux-groups-real.ts). */
function computer(own = SERVICE) {
  const root = mkdtempSync(join(tmpdir(), "groups-")), proc = join(root, "proc"), base = join(root, "cg", SERVICE), work = join(base, "work");
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  put(join(proc, "self/cgroup"), `0::${own}\n`);
  put(join(base, "cgroup.controllers"), "cpu memory pids\n");
  /** In MB. */
  const memory = (total: number, available: number, swap = 0, swapFree = 0) => put(join(proc, "meminfo"),
    Object.entries({ MemTotal: total, MemAvailable: available, SwapTotal: swap, SwapFree: swapFree }).map(([name, value]) => `${name}: ${value * 1024} kB\n`).join(""));
  const holds = (dir: string, held: number, cache = 0) => {
    put(join(dir, "memory.current"), (held + cache) * MB);
    put(join(dir, "memory.stat"), `anon ${held * MB}\nactive_file ${cache / 2 * MB}\ninactive_file ${cache / 4 * MB}\nslab_reclaimable ${cache / 4 * MB}\n`);
  };
  const program = (group: string, pid: number, parent: number, { holds: held = 1, score = 800, exe = `/bin/${pid}`, input = "/dev/null", start = pid, name = "cc" }: One = {}) => {
    const at = join(proc, String(pid)), list = join(group, "cgroup.procs"), listed = existsSync(list) ? readFileSync(list, "utf8") : "";
    if (!listed.split("\n").includes(String(pid))) put(list, `${listed}${pid}\n`);
    rmSync(at, { recursive: true, force: true });
    put(join(at, "stat"), `${pid} (${name} 1) S ${parent} ${Array(17).fill(0).join(" ")} ${start} 0 0\n`);
    put(join(at, "status"), `Name:\t${name}\nPPid:\t${parent}\nVmRSS:\t  9999999 kB\nRssAnon:\t  ${held * 1024} kB\n`);
    put(join(at, "oom_score_adj"), score);
    put(join(at, "cgroup"), `0::${SERVICE}/work/${basename(group)}\n`);
    symlinkSync(exe, join(at, "exe"));
    mkdirSync(join(at, "fd"));
    symlinkSync(input, join(at, "fd/0"));
  };
  const score = (pid: number) => Number(readFileSync(join(proc, String(pid), "oom_score_adj"), "utf8"));
  // The kernel removes a group with its files, and only one that nothing runs in.
  const remove = async (dir: string) => { if (existsSync(join(dir, "cgroup.procs")) && readFileSync(join(dir, "cgroup.procs"), "utf8")) throw Error("EBUSY"); rmSync(dir, { recursive: true }); };
  mkdirSync(work);
  let now = 1_000_000;
  const said: string[] = [], ended: number[] = [];
  const kill = (pid: number) => { ended.push(pid); };
  const groups = () => new HostGroups(work, { proc, pid: 10, remove, kill, say: line => said.push(line), now: () => now });
  return { root: join(root, "cg"), proc, base, work, memory, holds, program, score, groups, said, ended, later: (ms: number) => { now += ms; } };
}

it.each([[1, 128], [2, 128], [4, 205], [8, 410], [16, 819], [64, 1024]])("on a computer with %d GB, keeps %d MB free", (total, kept) => {
  expect(Math.round(reserve(total * GB) / MB)).toBe(kept);
});

it("marks the commands that hold most in one group while memory gets short, and takes it back", async () => {
  const c = computer(), left = join(c.work, "agent-9-1");
  // An earlier host marked this one.
  c.program(left, 19, 1, { score: 999 });
  const groups = c.groups(), agent = groups.create("agent")!, other = groups.create("agent")!, shell = groups.create("shell")!;
  // Supervisor 21, agent 22, its commands 23 and 24; 25 was left running and has lost its parent.
  for (const [pid, parent, holds] of [[21, 10, 50], [22, 21, 300], [23, 22, 70], [24, 23, 90], [25, 1, 5]] as const) c.program(agent, pid, parent, { holds });
  // What a program has chosen for itself stays.
  c.program(agent, 26, 23, { score: 950 }); c.program(agent, 27, 23, { score: 1000 }); c.program(agent, 28, 23, { score: 300 });
  for (const [pid, parent, holds] of [[31, 10, 50], [32, 31, 900], [33, 32, 100]] as const) c.program(other, pid, parent, { holds });
  for (const [pid, parent] of [[41, 10], [42, 41]] as const) c.program(shell, pid, parent);
  const holds = (...held: number[]) => { for (const [at, dir] of [left, agent, other, shell].entries()) c.holds(dir, held[at]!); };
  holds(1, 520, 1050, 2);
  const programs = [19, 21, 22, 23, 24, 25, 26, 27, 28, 31, 32, 33, 41, 42], scores = () => programs.map(c.score), plain = [800, 800, 800, 800, 800, 800, 950, 1000, 300, 800, 800, 800, 800, 800];
  c.memory(16_000, 9_000);
  await groups.look();
  expect(scores()).toEqual(plain);
  c.memory(16_000, 3_000);
  await groups.look();
  expect(scores()).toEqual([800, 800, 800, 999, 999, 999, 950, 1000, 300, 800, 800, 800, 800, 800]);
  // Then the terminal's commands hold most.
  c.program(shell, 42, 41, { holds: 2_000 });
  holds(1, 520, 1050, 2_002);
  await groups.look();
  expect(scores()).toEqual([...plain.slice(0, 13), 999]);
  // Memory is there again. One that started while its parent was put back still has the mark.
  c.memory(16_000, 9_000);
  await groups.look();
  c.program(shell, 43, 42, { score: 999 });
  expect(scores()).toEqual(plain);
  await groups.look();
  await groups.look();
  expect([42, 43].map(c.score)).toEqual([800, 800]);
  expect(c.ended).toEqual([]);
});

it("never touches a program that got the number of one in the group", async () => {
  const c = computer(), groups = c.groups(), group = groups.create("agent")!;
  c.program(group, 21, 10); c.program(group, 22, 21); c.program(group, 23, 22, { holds: 500 }); c.program(group, 24, 22, { holds: 400 });
  c.holds(group, 900);
  put(join(c.proc, "23/cgroup"), "0::/user.slice/session-1.scope\n");
  c.memory(2_000, 60);
  for (let i = 0; i < 4; i++) await groups.look();
  expect([23, 24].map(c.score)).toEqual([800, 999]);
  expect(c.ended).toEqual([24]);
});

it("marks nothing where the commands hold too little to help: they would end for nothing, and the agent after them", async () => {
  const c = computer(), groups = c.groups(), group = groups.create("agent")!;
  c.program(group, 21, 10); c.program(group, 22, 21, { holds: 400 }); c.program(group, 23, 22, { holds: 30 });
  c.holds(group, 430);
  c.memory(2_000, 10);
  for (let i = 0; i < 3; i++) await groups.look();
  expect(c.score(23)).toBe(800);
  c.program(group, 24, 22, { holds: 34 });
  c.holds(group, 464);
  await groups.look();
  expect([22, 23, 24].map(c.score)).toEqual([800, 999, 999]);
});

// Seen with the real programs.
const node = "/usr/bin/node", chat = "socket:[7]";
it.each<[string, Parameters<HostGroups["create"]>[0], [pid: number, parent: number, exe: string, input: string][], number[]]>([
  ["Claude or Codex with an MCP server and a command", "agent", [[21, 10, node, chat], [22, 21, "/opt/claude", chat], [23, 22, node, "socket:[8]"], [24, 22, "/bin/bash", "/dev/null"], [25, 24, "/opt/claude", "/dev/null"]], [23, 24, 25]],
  ["OpenCode, which runs the chat in a second one, also after an update", "agent", [[21, 10, node, chat], [22, 21, "/opt/opencode (deleted)", chat], [23, 22, "/opt/opencode", "socket:[8]"], [24, 23, node, "socket:[9]"], [25, 23, "/opt/opencode-pty", "/dev/null"], [26, 25, "/bin/bash", "/dev/null"]], [24, 25, 26]],
  ["Antigravity, whose worker has a pipe of its own", "agent", [[21, 10, node, chat], [22, 21, "/opt/agy", chat], [23, 22, "/opt/agy", "pipe:[8]"], [24, 23, node, "pipe:[9]"], [25, 23, "/bin/bash", "/dev/pts/0"]], [24, 25]],
  ["an agent behind a script that passes its input on", "agent", [[21, 10, node, chat], [22, 21, node, chat], [23, 22, "/opt/opencode", chat], [24, 23, "/opt/opencode", "socket:[8]"], [25, 24, "/bin/bash", "/dev/null"]], [25]],
  ["Cursor, itself a Node like its MCP server", "agent", [[21, 10, node, chat], [22, 21, node, chat], [23, 22, node, "socket:[8]"]], [23]],
  ["a command of Cursor's, which the host starts", "command", [[21, 10, node, chat], [22, 21, "/bin/bash", chat], [23, 22, node, chat]], [22, 23]],
  ["Setup or Run", "script", [[21, 10, node, chat], [22, 21, "/bin/bash", "/dev/null"], [23, 22, "/bin/bash", "/dev/null"], [24, 23, node, "/dev/null"]], [23, 24]],
  ["a terminal", "shell", [[21, 10, "/bin/bash", "/dev/pts/1"], [22, 21, "/bin/bash", "/dev/pts/1"], [23, 22, node, "/dev/pts/1"]], [22, 23]],
])("knows the commands of %s", async (_name, kind, programs, commands) => {
  const c = computer(), groups = c.groups(), group = groups.create(kind)!;
  for (const [pid, parent, exe, input] of programs) c.program(group, pid, parent, { exe, input, holds: 70 });
  c.holds(group, 500);
  c.memory(2_000, 400);
  await groups.look();
  expect(programs.map(([pid]) => pid).filter(pid => c.score(pid) === 999)).toEqual(commands);
});

/** One agent with commands of 300, 200, 60 and 3 MB, and another with one of 100 MB. */
function builds() {
  const c = computer(), groups = c.groups(), group = groups.create("agent")!, other = groups.create("agent")!;
  c.program(group, 21, 10); c.program(group, 22, 21, { holds: 900 });
  for (const [pid, holds] of [[23, 3], [24, 60], [25, 300], [26, 200]] as const) c.program(group, pid, 22, { holds, name: "cc1plus" });
  c.program(other, 31, 10); c.program(other, 32, 31); c.program(other, 33, 32, { holds: 100 });
  c.holds(group, 1_463); c.holds(other, 100);
  return { ...c, groups, group, gone: (pid: number) => rmSync(join(c.proc, String(pid)), { recursive: true }), looks: async (times: number) => { let next: number | null = 0; while (times--) next = await groups.look(); return next; } };
}

it("ends as many commands of one group as it takes, the biggest first, and waits until their memory is free", async () => {
  const c = builds();
  // 350 MB are missing for the 410 MB that stay free.
  c.memory(8_192, 60);
  expect(await c.looks(1)).toBe(250);
  expect(c.ended).toEqual([]);
  expect(await c.looks(1)).toBe(250);
  expect(c.ended).toEqual([25, 26]);
  expect(c.said).toEqual(["Memory was short, with 60 MB available. Ended in agent-10-1: cc1plus (300 MB), cc1plus (200 MB)."]);
  await c.looks(3);
  c.gone(25);
  await c.looks(3);
  expect(c.ended).toHaveLength(2);
  // What was measured before the last one was gone doesn't count.
  c.gone(26);
  c.holds(c.group, 963);
  await c.looks(1);
  expect(c.ended).toHaveLength(2);
  // Enough is free now. For one moment too little is nothing.
  for (const available of [450, 60, 450, 60]) { c.memory(8_192, available); await c.looks(1); }
  expect(c.ended).toHaveLength(2);
});

it.each<[string, (c: ReturnType<typeof builds>) => void]>([
  ["swap is there, which the kernel may use", c => c.memory(8_192, 60, 2_000, 300)],
  ["its commands don't hold what is missing", c => { for (const pid of [25, 26]) c.program(c.group, pid, 22, { holds: 20 }); c.holds(c.group, 1_003); c.memory(8_192, 60); }],
  ["they share what they hold", c => { c.holds(c.group, 340); c.memory(8_192, 60); }],
  ["ending them would hardly help", c => { for (const pid of [25, 26]) c.program(c.group, pid, 22, { holds: 20 }); c.holds(c.group, 1_003); c.memory(8_192, 400); }],
])("ends nothing where %s", async (_name, change) => {
  const c = builds();
  change(c);
  await c.looks(5);
  expect(c.ended).toEqual([]);
  expect(c.said).toEqual([]);
});

it("acts where swap is as good as full, and only on the program that it measured", async () => {
  const c = builds();
  c.memory(8_192, 60, 2_000, 200);
  await c.looks(1);
  // Another program gets the number while the host is about to end it.
  const { readFileSync: actual } = await vi.importActual<typeof import("node:fs")>("node:fs");
  let reads = 0;
  vi.mocked(readFileSync).mockImplementation(((file: string, how: "utf8") => {
    if (file === join(c.proc, "25/stat") && ++reads === 2) c.program(c.group, 25, 22, { holds: 300, start: 99 });
    return actual(file, how);
  }) as typeof readFileSync);
  onTestFinished(() => { vi.mocked(readFileSync).mockImplementation(actual); });
  await c.looks(1);
  expect(c.ended).toEqual([26, 24]);
});

it("doesn't act on what it measured before the computer stalled", async () => {
  const c = builds();
  c.memory(8_192, 60);
  await c.looks(1);
  const { readFileSync: actual } = await vi.importActual<typeof import("node:fs")>("node:fs");
  vi.mocked(readFileSync).mockImplementation(((file: string, how: "utf8") => {
    // By the time it has read the programs, others have given memory back.
    if (file === join(c.proc, "25/stat")) c.memory(8_192, 500);
    return actual(file, how);
  }) as typeof readFileSync);
  onTestFinished(() => { vi.mocked(readFileSync).mockImplementation(actual); });
  await c.looks(1);
  expect(c.ended).toEqual([]);
});

// What is left above the reserve, in ms: 1 GB a second is seen in time.
it.each([[4_096, 3_500, 0, 0, 3_295], [2_048, 440, 0, 0, 312], [2_048, 200, 0, 0, 250], [2_048, 60, 0, 0, 250], [2_048, 60, 1_000, 500, 1_000], [2_048, 60, 1_000, 90, 250], [16_384, 15_000, 0, 0, 10_000]])(
  "looks sooner the less is left (%d MB, %d available, %d of swap, %d free): after %d ms", async (total, available, swap, swapFree, next) => {
    const c = builds();
    c.memory(total, available, swap, swapFree);
    expect(await c.looks(1)).toBeCloseTo(next, -1);
  });

it("follows the smallest limit of the service and what is above it", async () => {
  const c = builds(), above = dirname(c.base);
  c.memory(64_000, 50_000);
  put(join(c.base, "memory.max"), "max\n");
  put(join(above, "memory.max"), 4_000 * MB);
  // 200 MB stay free of it. Files can go.
  c.holds(above, 3_700, 280);
  await c.looks(3);
  expect(c.ended).toEqual([]);
  expect(c.score(25)).toBe(999);
  c.holds(above, 3_900, 90);
  await c.looks(2);
  expect(c.ended).toEqual([25]);
});

it("counts what the cache of ZFS gives back, which the kernel takes for used", async () => {
  const c = builds(), cache = (size: number) => put(join(c.proc, "spl/kstat/zfs/arcstats"),
    `13 1 0x01 147 39984 5120 9000\nname                            type data\nhits                            4    77\nc_min                           4    ${256 * MB}\nsize                            4    ${size * MB}\nhdr_size                        4    9\n`);
  c.memory(8_192, 60);
  cache(3_000);
  await c.looks(3);
  expect([c.ended, c.score(25)]).toEqual([[], 800]);
  // Below its least size it gives nothing back, and takes nothing away.
  cache(200);
  await c.looks(2);
  expect(c.ended).toEqual([25, 26]);
});

it("reads two small files while there is plenty, and only the programs of the biggest group while it is short", async () => {
  const c = builds(), read = () => vi.mocked(readFileSync).mock.calls.map(([file]) => String(file)).filter(file => !file.endsWith("cgroup.procs"));
  c.memory(8_192, 7_000);
  await c.looks(1);
  vi.mocked(readFileSync).mockClear();
  expect(await c.looks(1)).toBeGreaterThan(2_000);
  expect(read()).toEqual([join(c.proc, "meminfo"), join(c.proc, "spl/kstat/zfs/arcstats")]);
  c.memory(8_192, 1_000);
  await c.looks(1);
  expect(read().filter(file => /\/3[123]\//.test(file))).toEqual([]);
});

it("looks seldom while there is plenty and not at all without a group, and removes what nothing uses", async () => {
  const c = computer(), groups = c.groups(), used = groups.create("agent")!, unused = groups.create("shell")!;
  c.program(used, 21, 10);
  c.memory(64_000, 60_000);
  expect(await groups.look()).toBe(10_000);
  expect(existsSync(unused)).toBe(true);
  // Its program had a minute to join it.
  c.later(61_000);
  await groups.look();
  expect([used, unused].map(existsSync)).toEqual([true, false]);
  put(join(used, "cgroup.procs"), "");
  c.later(61_000);
  expect(await groups.look()).toBeNull();
  expect(readdirSync(c.work)).toEqual([]);
  // One that went away in another way doesn't keep the looks going.
  rmSync(groups.create("shell")!, { recursive: true });
  c.later(61_000);
  expect(await groups.look()).toBe(10_000);
  c.later(61_000);
  expect(await groups.look()).toBeNull();
});

it("goes on when a file, a program or a whole group is gone, and never throws into the host", async () => {
  const c = computer(), groups = c.groups(), gone = groups.create("agent")!, group = groups.create("agent")!;
  c.memory(8_192, 60);
  c.program(group, 21, 10); c.program(group, 22, 21); c.program(group, 23, 22); c.program(group, 24, 22); c.program(group, 25, 22, { holds: 500 });
  c.holds(group, 510);
  rmSync(gone, { recursive: true }); rmSync(join(c.proc, "23"), { recursive: true }); rmSync(join(c.proc, "24/oom_score_adj"));
  for (let i = 0; i < 2; i++) await groups.look();
  expect(c.score(25)).toBe(999);
  expect(c.ended).toEqual([25]);
  // Without a number nothing is ended.
  for (const text of ["", "MemTotal: 100 kB\n"]) {
    put(join(c.proc, "meminfo"), text);
    await expect(groups.look()).resolves.toBe(10_000);
  }
  rmSync(c.work, { recursive: true });
  await expect(groups.look()).resolves.toBe(10_000);
  expect(groups.create("agent")).toBeNull();
});

it.runIf(process.platform === "linux")("takes over a running service, or leaves it whole wherever a step fails", () => {
  const enter = (c: ReturnType<typeof computer>, allowed = true) => enterServiceGroup(LABEL, () => allowed, { root: c.root, proc: c.proc, pid: 10 });
  const good = computer();
  rmSync(good.work, { recursive: true });
  const leave = enter(good);
  const read = (...file: string[]) => readFileSync(join(good.base, ...file), "utf8");
  expect([read("host/cgroup.procs"), read("cgroup.subtree_control"), read("work/cgroup.subtree_control")]).toEqual(["10", "+memory", "+memory"]);
  // A divided group takes no program itself, so systemd couldn't start the service again while one of the old programs ends.
  leave!();
  expect([read("cgroup.subtree_control"), read("work/cgroup.subtree_control")]).toEqual(["-memory", "-memory"]);
  rmSync(good.work, { recursive: true });
  expect(leave).not.toThrow();

  // Not its own service, not allowed (a reload that failed), or no memory controller: untouched.
  for (const c of [computer("/user.slice/session-1.scope"), computer(), computer()].map((one, at) => {
    if (at === 2) put(join(one.base, "cgroup.controllers"), "cpu pids\n");
    return { one, allowed: at !== 1 };
  })) {
    expect(enter(c.one, c.allowed)).toBeNull();
    expect(existsSync(join(c.one.base, "host"))).toBe(false);
  }
  // A folder where a file belongs refuses every write.
  for (const broken of ["host/cgroup.procs", "cgroup.subtree_control", "work/cgroup.subtree_control"]) {
    const c = computer();
    mkdirSync(join(c.base, broken), { recursive: true });
    expect(enter(c)).toBeNull();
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
  onTestFinished(() => { openHostGroups(() => {}, { proc: "/nonexistent" }); });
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
  expect(existsSync(workloadGroup("agent")!)).toBe(true);
});
