import { existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { enterServiceGroup, HostGroups, openHostGroups, reserve, workloadGroup } from "../linux-groups";

vi.mock("node:fs", async original => { const actual = await original<typeof import("node:fs")>(); return { ...actual, openSync: vi.fn(actual.openSync), readFileSync: vi.fn(actual.readFileSync) }; });
// Only the tests look.
beforeEach(() => { vi.mocked(readFileSync).mockClear(); vi.useFakeTimers({ toFake: ["setTimeout"] }); return () => { vi.useRealTimers(); }; });

const MB = 2 ** 20, GB = 2 ** 30, LABEL = "build.zeros.host.0b1c", SERVICE = `/user.slice/app.slice/${LABEL}.service`;
const put = (file: string, text: string | number) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, String(text)); };
interface One { holds?: number; score?: number; exe?: string; input?: string; start?: number; name?: string; leads?: boolean; user?: number }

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
  const program = (group: string, pid: number, parent: number, { holds: held = 1, score = 800, exe = `/bin/${pid}`, input = "/dev/null", start = pid, name = "cc", leads = false, user = process.getuid?.() }: One = {}) => {
    const at = join(proc, String(pid)), list = join(group, "cgroup.procs"), listed = existsSync(list) ? readFileSync(list, "utf8") : "";
    if (!listed.split("\n").includes(String(pid))) put(list, `${listed}${pid}\n`);
    rmSync(at, { recursive: true, force: true });
    put(join(at, "stat"), `${pid} (${name} 1) S ${parent} ${leads ? `${pid} ${pid} 34816` : `7 7 34816`} ${Array(14).fill(0).join(" ")} ${start} 0 0\n`);
    put(join(at, "status"), `Name:\t${name}\nPPid:\t${parent}\nUid:\t${user}\t0\t0\t0\nVmRSS:\t  9999999 kB\nRssAnon:\t  ${held * 1024} kB\n`);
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
  let now = 1_000_000, inService = 0, inAll = 0;
  const pressure = (file: string, total: number) => put(file, ["some", "full"].map((kind, at) => `${kind} avg10=0.00 avg60=0.00 avg300=0.00 total=${Math.round(total / (at + 1))}\n`).join(""));
  /** For how much of that time a program of the service waited for memory, and for how much anything on the computer did. */
  const later = (ms: number, service = 1, computer = 1) => {
    now += ms; inService += ms * service * 1_000; inAll += ms * computer * 1_000;
    pressure(join(base, "memory.pressure"), inService);
    pressure(join(proc, "pressure/memory"), inAll);
  };
  const said: string[] = [], ended: number[] = [], refuses = new Set<number>();
  const kill = (pid: number) => { ended.push(pid); if (refuses.has(pid)) throw Object.assign(Error("not permitted"), { code: "EPERM" }); };
  const groups = () => new HostGroups(work, { root: join(root, "cg"), proc, pid: 10, remove, kill, say: line => said.push(line), now: () => now });
  return { root: join(root, "cg"), proc, base, work, memory, holds, program, score, groups, said, ended, refuses, later };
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

it("takes a mark back also when the list of the group or a score can't be read for a while", async () => {
  const c = builds();
  c.memory(8_192, 1_000);
  await c.looks(1);
  expect(c.score(25)).toBe(999);
  c.memory(8_192, 6_000);
  await c.fails(file => file === join(c.group, "cgroup.procs"), () => c.looks(2));
  await c.fails(file => file === join(c.proc, "25/cgroup"), () => c.looks(2));
  expect(c.score(25)).toBe(999);
  await c.looks(1);
  expect(c.score(25)).toBe(800);
});

it("takes a mark back once a program of its own account allows it again, and doesn't wait for another account's", async () => {
  const c = builds(), closed = new Set<number>(), { openSync: actual } = await vi.importActual<typeof import("node:fs")>("node:fs");
  onTestFinished(() => { vi.mocked(openSync).mockImplementation(actual); });
  vi.mocked(openSync).mockImplementation((file, how) => {
    if ([...closed].some(pid => file === join(c.proc, `${pid}/oom_score_adj`))) throw Object.assign(Error("refused"), { code: "EACCES" });
    return actual(file, how);
  });
  c.memory(8_192, 1_000);
  await c.looks(1);
  // 25 has the mark, 24 has the usual score, and 27 is another account's.
  c.program(c.group, 24, 22, { holds: 60 });
  c.program(c.group, 27, 22, { score: 999, user: 1 + process.getuid!() });
  for (const pid of [24, 25, 27]) closed.add(pid);
  c.memory(8_192, 6_000);
  await c.looks(4);
  expect([25, 26].map(c.score)).toEqual([999, 800]);
  closed.delete(25);
  await c.looks(2);
  expect([24, 25, 27].map(c.score)).toEqual([800, 800, 999]);
  vi.mocked(openSync).mockClear();
  await c.looks(1);
  expect(openSync).not.toHaveBeenCalled();
});

it("never touches a program that got the number of one in the group", async () => {
  const c = computer(), groups = c.groups(), group = groups.create("agent")!;
  c.program(group, 21, 10); c.program(group, 22, 21); c.program(group, 23, 22, { holds: 500 }); c.program(group, 24, 22, { holds: 400 });
  c.holds(group, 900);
  put(join(c.proc, "23/cgroup"), "0::/user.slice/session-1.scope\n");
  // The same place below another service is another group.
  c.program(group, 25, 22, { holds: 300 });
  put(join(c.proc, "25/cgroup"), `0::/other.service/work/${basename(group)}\n`);
  c.memory(2_000, 60);
  for (let i = 0; i < 4; i++) { c.later(2_000); await groups.look(); }
  expect([23, 24, 25].map(c.score)).toEqual([800, 999, 800]);
  expect(c.ended).toEqual([24]);
});

it("marks nothing where the commands hold too little to help: they would end for nothing, and the agent after them", async () => {
  const c = computer(), groups = c.groups(), group = groups.create("agent")!;
  c.program(group, 21, 10); c.program(group, 22, 21, { holds: 400 }); c.program(group, 23, 22, { holds: 30 });
  c.holds(group, 430);
  c.memory(2_000, 200);
  for (let i = 0; i < 3; i++) await groups.look();
  expect(c.score(23)).toBe(800);
  c.program(group, 24, 22, { holds: 34 });
  c.holds(group, 464);
  await groups.look();
  expect([22, 23, 24].map(c.score)).toEqual([800, 999, 999]);
});

// Seen with the real programs.
const node = "/usr/bin/node", chat = "socket:[7]";
it.each<[string, Parameters<HostGroups["create"]>[0], [pid: number, parent: number, exe: string, input: string, leads?: boolean][], number[]]>([
  ["Claude or Codex with an MCP server and a command", "agent", [[21, 10, node, chat], [22, 21, "/opt/claude", chat], [23, 22, node, "socket:[8]"], [24, 22, "/bin/bash", "/dev/null"], [25, 24, "/opt/claude", "/dev/null"]], [23, 24, 25]],
  ["OpenCode, which runs the chat in a second one, also after an update", "agent", [[21, 10, node, chat], [22, 21, "/opt/opencode (deleted)", chat], [23, 22, "/opt/opencode", "socket:[8]"], [24, 23, node, "socket:[9]"], [25, 23, "/opt/opencode-pty", "/dev/null"], [26, 25, "/bin/bash", "/dev/null"]], [24, 25, 26]],
  ["Antigravity, whose worker has a pipe of its own", "agent", [[21, 10, node, chat], [22, 21, "/opt/agy", chat], [23, 22, "/opt/agy", "pipe:[8]"], [24, 23, node, "pipe:[9]"], [25, 23, "/bin/bash", "/dev/pts/0"]], [24, 25]],
  ["an agent behind a script that passes its input on", "agent", [[21, 10, node, chat], [22, 21, node, chat], [23, 22, "/opt/opencode", chat], [24, 23, "/opt/opencode", "socket:[8]"], [25, 24, "/bin/bash", "/dev/null"]], [25]],
  ["Cursor, itself a Node like its MCP server", "agent", [[21, 10, node, chat], [22, 21, node, chat], [23, 22, node, "socket:[8]"]], [23]],
  ["a command of Cursor's, which the host starts", "command", [[21, 10, node, chat], [22, 21, "/bin/bash", chat], [23, 22, node, chat]], [22, 23]],
  ["Setup or Run", "script", [[21, 10, node, chat], [22, 21, "/bin/bash", "/dev/null"], [23, 22, "/bin/bash", "/dev/null"], [24, 23, node, "/dev/null"]], [23, 24]],
  ["a terminal", "shell", [[21, 10, "/bin/bash", "/dev/pts/1"], [22, 21, "/bin/bash", "/dev/pts/1"], [23, 22, node, "/dev/pts/1"]], [22, 23]],
  ["a closed-off terminal, whose shell is below others", "shell", [[21, 10, "/usr/bin/bwrap", "/dev/null"], [22, 21, "/usr/bin/script", "/dev/null"], [23, 22, "/bin/bash", "/dev/pts/1", true], [24, 23, node, "/dev/pts/1"]], [22, 24]],
])("knows the commands of %s", async (_name, kind, programs, commands) => {
  const c = computer(), groups = c.groups(), group = groups.create(kind)!;
  for (const [pid, parent, exe, input, leads] of programs) c.program(group, pid, parent, { exe, input, leads, holds: 70 });
  c.holds(group, 500);
  c.memory(2_000, 400);
  await groups.look();
  expect(programs.map(([pid]) => pid).filter(pid => c.score(pid) === 999)).toEqual(commands);
});

/** One agent with commands of 300, 200, 60 and 3 MB, and another with one of 100 MB. A look every two seconds. */
function builds() {
  const c = computer(), groups = c.groups(), group = groups.create("agent")!, other = groups.create("agent")!;
  c.program(group, 21, 10); c.program(group, 22, 21, { holds: 900 });
  for (const [pid, holds] of [[23, 3], [24, 60], [25, 300], [26, 200]] as const) c.program(group, pid, 22, { holds, name: "cc1plus" });
  c.program(other, 31, 10); c.program(other, 32, 31); c.program(other, 33, 32, { holds: 100 });
  c.holds(group, 1_463); c.holds(other, 100);
  /** While `act` runs, `when` comes before each read, and a read that it says yes to fails. */
  const fails = async (when: (file: string) => boolean | void, act: () => Promise<unknown>) => {
    const { readFileSync: actual } = await vi.importActual<typeof import("node:fs")>("node:fs");
    const stop = () => { vi.mocked(readFileSync).mockImplementation(actual); };
    onTestFinished(stop);
    vi.mocked(readFileSync).mockImplementation(((file: string | number, how: "utf8") => {
      if (when(String(file))) throw Object.assign(Error("too many open files"), { code: "EMFILE" });
      return actual(file, how);
    }) as typeof readFileSync);
    await act();
    stop();
  };
  const looks = async (times: number, service = 1, computer = 1) => { let next: number | null = 0; while (times--) { c.later(2_000, service, computer); next = await groups.look(); } return next; };
  return { ...c, groups, group, fails, looks, gone: (pid: number) => rmSync(join(c.proc, String(pid)), { recursive: true }) };
}

it("ends as many commands of one group as it takes, the biggest first, and waits until their memory is free", async () => {
  const c = builds();
  // 350 MB are missing for the 410 MB that stay free.
  c.memory(8_192, 60);
  expect(await c.looks(1)).toBe(2_000);
  expect(c.ended).toEqual([]);
  expect(await c.looks(1)).toBe(2_000);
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

// 350 MB are missing. What the first one held can show as available before the next one is chosen, or only later.
it.each([[60, [25, 26]], [360, [25, 26]], [409, [25, 26]], [411, [25]]])("ends another one only where still too little is available after the first: %d MB", async (available, ended) => {
  const c = builds();
  c.memory(8_192, 60);
  await c.looks(1);
  await c.fails(file => { if (file.endsWith("meminfo") && c.ended.length) c.memory(8_192, available); }, () => c.looks(1));
  expect(c.ended).toEqual(ended);
});

// 350 MB were missing when it looked. Then 250 are, for which the 300 MB of the first one are enough, or none, or it can't be read.
it.each([[160, [25]], [411, []], [NaN, []]])("goes by what is still missing right before the first one: %d MB available", async (available, ended) => {
  const c = builds();
  c.memory(8_192, 60);
  await c.looks(1);
  await c.fails(file => { if (file.endsWith("pressure/memory")) c.memory(8_192, available); }, () => c.looks(1));
  expect(c.ended).toEqual(ended);
});

it("has run the choice before memory is gone, and ends nothing with that", async () => {
  const c = builds(), end = vi.spyOn(HostGroups.prototype as unknown as { end: () => boolean }, "end");
  onTestFinished(() => end.mockRestore());
  c.memory(8_192, 1_000);
  await c.looks(1);
  expect(end.mock.results).toEqual([{ type: "return", value: false }]);
  // Also where nothing was short a moment ago.
  c.memory(8_192, 6_000);
  await c.looks(1);
  c.memory(8_192, 60);
  await c.looks(1);
  expect(end.mock.results).toEqual(Array(2).fill({ type: "return", value: false }));
  expect(c.ended).toEqual([]);
});

// The highest that was measured between two looks, except for one of 288 where programs read files. All finish by themselves.
it.each<[string, number, number]>([
  ["another service is stuck at a limit of its own", 0, 0.94],
  ["another service is stuck, and this one waits a little", 0.02, 0.94],
  ["a linker waits for much, but gets on", 0.17, 0.14],
  ["programs read files, and get on", 0.22, 0.28],
])("ends nothing where %s", async (_name, service, computer) => {
  const c = builds();
  c.memory(8_192, 60);
  await c.looks(60, service, computer);
  expect(c.ended).toEqual([]);
  expect(c.score(25)).toBe(999);
  // As when too much is started.
  await c.looks(1, 0.04, 0.31);
  expect(c.ended).toEqual([25, 26]);
});

it.each(["memory.pressure", "pressure/memory"])("ends nothing where the kernel doesn't say how long programs waited (%s), or where the time is unknown", async name => {
  const c = builds();
  c.memory(8_192, 60);
  await c.looks(1);
  // One long wait, spread over an hour in which the computer slept.
  c.later(3_600_000);
  await c.groups.look();
  await c.fails(file => file.endsWith(name), () => c.looks(5));
  expect(c.ended).toEqual([]);
  expect(c.score(25)).toBe(999);
  await c.looks(1);
  expect(c.ended).toEqual([]);
  await c.looks(1);
  expect(c.ended).toEqual([25, 26]);
});

it.each<[string, (c: ReturnType<typeof builds>) => void]>([
  ["a program of it can't be read", c => { rmSync(join(c.proc, "23/status")); }],
  ["its first program isn't seen", c => c.gone(21)],
  ["the big ones are another account's", c => { for (const pid of [25, 26]) c.program(c.group, pid, 22, { holds: 300, user: 1 + process.getuid!() }); }],
])("neither marks nor ends anything of a group where %s", async (_name, change) => {
  const c = builds();
  c.memory(8_192, 60);
  change(c);
  await c.looks(4);
  expect(c.ended).toEqual([]);
  expect([22, 23, 24, 25, 26].map(c.score)).toEqual(Array(5).fill(800));
});

it("doesn't try a second time to end one that it may not end", async () => {
  const c = builds();
  c.memory(8_192, 60);
  c.refuses.add(25);
  await c.looks(8);
  expect(c.ended).toEqual([25, 26]);
  expect(c.said).toEqual(["Memory was short, with 60 MB available. Ended in agent-10-1: cc1plus (200 MB)."]);
  // Also not where others follow that are smaller.
  c.gone(26);
  for (const pid of [27, 28]) c.program(c.group, pid, 22, { holds: 190 });
  await c.looks(8);
  expect(c.ended).toEqual([25, 26, 27, 28]);
});

it("looks for others when one that it may not end stays, or one that it ended is still there after half a minute", async () => {
  const c = builds(), other = join(c.work, "agent-10-2");
  c.memory(8_192, 60);
  c.refuses.add(25);
  await c.looks(2);
  expect(c.ended).toEqual([25, 26]);
  c.program(other, 33, 32, { holds: 1_500 }); c.holds(other, 1_500);
  await c.looks(14);
  expect(c.ended).toEqual([25, 26]);
  await c.looks(4);
  expect(c.ended).toEqual([25, 26, 33]);
  // What was refused is nothing to wait for.
  c.gone(26);
  const now = builds();
  now.memory(8_192, 60);
  now.refuses.add(25).add(26);
  await now.looks(1);
  now.program(now.group, 27, 22, { holds: 400 }); now.holds(now.group, 1_863);
  await now.looks(2);
  expect(now.ended).toEqual([25, 26, 27]);
});

/** How often all programs were read, seen at the group that holds most. */
const walks = (c: ReturnType<typeof builds>, group = c.group) => vi.mocked(readFileSync).mock.calls.filter(([file]) => file === join(group, "cgroup.procs")).length;

it.each<[string, (c: ReturnType<typeof builds>) => void, number[]]>([
  ["it has only small commands", c => { for (const pid of [25, 26]) c.program(c.group, pid, 22, { holds: 1 }); c.gone(33); }, []],
  ["none of them may be ended", c => { c.refuses.add(25).add(26); }, [25, 26]],
])("reads all programs once at once where nothing could be ended, and then not for half a minute: %s", async (_name, change, tried) => {
  const c = builds();
  change(c);
  c.memory(8_192, 1_000);
  await c.looks(1);
  c.memory(8_192, 60);
  vi.mocked(readFileSync).mockClear();
  await c.looks(2, 0.04, 0.31);
  expect(walks(c)).toBe(1);
  await c.looks(15, 0.04, 0.31);
  expect(walks(c)).toBe(1);
  await c.looks(13, 0.04, 0.31);
  expect(walks(c)).toBe(2);
  expect(c.ended).toEqual(tried);
});

/** Another agent's command has grown to more than the build holds. */
const overtakes = (c: ReturnType<typeof builds>) => { c.program(join(c.work, "agent-10-2"), 33, 32, { holds: 1_800 }); c.holds(join(c.work, "agent-10-2"), 1_802); };

it("ends nothing where another group holds more by now, reads all once, and then ends the right one", async () => {
  const c = builds();
  c.memory(8_192, 60);
  await c.looks(1);
  overtakes(c);
  vi.mocked(readFileSync).mockClear();
  await c.looks(1);
  expect([c.ended, walks(c, join(c.work, "agent-10-2"))]).toEqual([[], 1]);
  await c.looks(1);
  expect([c.ended, walks(c, join(c.work, "agent-10-2"))]).toEqual([[33], 1]);
});

it("also waits half a minute where that one time didn't get through", async () => {
  const c = builds();
  c.memory(8_192, 60);
  await c.looks(1);
  overtakes(c);
  await c.fails(file => { if (file.endsWith("31/stat")) c.later(6_000, 0); }, () => c.looks(1));
  vi.mocked(readFileSync).mockClear();
  await c.looks(12);
  expect([c.ended, walks(c, join(c.work, "agent-10-2"))]).toEqual([[], 0]);
  await c.looks(1);
  expect([c.ended, walks(c, join(c.work, "agent-10-2"))]).toEqual([[], 1]);
  await c.looks(1);
  expect(c.ended).toEqual([33]);
});

it.each(["agent-10-1", "agent-10-2"])("ends nothing while it can't be read what %s holds by now", async name => {
  const c = builds();
  c.memory(8_192, 60);
  await c.looks(1);
  await c.fails(file => file === join(c.work, name, "memory.stat"), () => c.looks(1));
  expect(c.ended).toEqual([]);
});

it("ends commands also beside another agent that holds more itself", async () => {
  const c = builds();
  c.program(join(c.work, "agent-10-2"), 32, 31, { holds: 2_000 }); c.holds(join(c.work, "agent-10-2"), 2_100);
  c.memory(8_192, 60);
  await c.looks(2);
  expect(c.ended).toEqual([25, 26]);
});

it("doesn't use what it saw more than a minute ago, also where no look got through since", async () => {
  const c = builds();
  c.memory(8_192, 60);
  await c.looks(1);
  await c.fails(file => { if (file.endsWith("21/stat")) c.later(6_000, 0); }, async () => { await c.looks(30, 0); await c.looks(2); });
  expect(c.ended).toEqual([]);
  await c.looks(1);
  expect(c.ended).toEqual([]);
  await c.looks(1);
  expect(c.ended).toEqual([25, 26]);
});

it.each<[string, (c: ReturnType<typeof builds>) => void]>([
  ["swap is there, which the kernel may use", c => c.memory(8_192, 60, 2_000, 300)],
  ["a tenth of a large swap is free, which is more than stays free of the memory", c => c.memory(8_192, 60, 32_768, 3_000)],
  ["its commands don't hold what is missing", c => { for (const pid of [25, 26]) c.program(c.group, pid, 22, { holds: 20 }); c.holds(c.group, 1_003); c.memory(8_192, 60); }],
  ["they share what they hold", c => { c.holds(c.group, 340); c.memory(8_192, 60); }],
  ["each of them is small", c => { for (const pid of [25, 26]) c.program(c.group, pid, 22, { holds: 63 }); c.memory(8_192, 390); }],
])("ends nothing where %s", async (_name, change) => {
  const c = builds();
  change(c);
  await c.looks(5);
  expect(c.ended).toEqual([]);
  expect(c.said).toEqual([]);
});

it("acts where swap is as good as full", async () => {
  const c = builds();
  c.memory(8_192, 60, 2_000, 200);
  await c.looks(2);
  expect(c.ended).toEqual([25, 26]);
});

// All programs were read before that. 24 held 40 MB then, 25 held 300 and 26 held 200.
it.each<[string, number, Record<number, number>, number[]]>([
  ["one has grown past the others", 260, { 24: 500 }, [24]],
  ["one has shrunk", 260, { 25: 70 }, [26]],
  ["one is small by now", 260, { 25: 10 }, [26]],
  ["only one that has grown is enough", 10, { 24: 500, 25: 10, 26: 10 }, [24]],
  ["the others aren't enough once one has ended by itself", 60, { 25: 0 }, []],
])("chooses by what each command of the group holds now: %s", async (_name, available, now, ended) => {
  const c = builds(), set = (pid: number, holds: number) => holds ? c.program(c.group, pid, 22, { holds, name: "cc1plus" }) : c.gone(pid);
  set(24, 40);
  c.memory(8_192, available);
  await c.looks(1);
  for (const [pid, holds] of Object.entries(now)) set(Number(pid), holds);
  c.holds(c.group, 1_900);
  await c.looks(1);
  expect(c.ended).toEqual(ended);
});

// Each happens when the host has chosen, and reads the program once more right before it would end it.
it.each<[string, (c: ReturnType<typeof builds>) => void, number[]]>([
  ["another program has the number", c => c.program(c.group, 25, 22, { holds: 300, start: 99 }), [26, 27]],
  ["it is in another service's group of the same name", c => put(join(c.proc, "25/cgroup"), `0::/other.service/work/${basename(c.group)}\n`), [26, 27]],
  ["it has become small", c => c.program(c.group, 25, 22, { holds: 1 }), [26, 27]],
  ["it holds less than before, so that another has to end too", c => c.program(c.group, 25, 22, { holds: 100 }), [25, 26, 27]],
  ["it is a terminal's shell by now", c => c.program(c.group, 25, 22, { holds: 300, leads: true }), [26, 27]],
  ["it is another account's by now", c => c.program(c.group, 25, 22, { holds: 300, user: 1 + process.getuid!() }), [26, 27]],
])("looks once more before it ends one: %s", async (_name, change, ended) => {
  const c = builds();
  c.program(c.group, 27, 22, { holds: 180 });
  c.memory(8_192, 60);
  await c.looks(1);
  let reads = 0;
  await c.fails(file => { if (file === join(c.proc, "25/stat") && ++reads === 2) change(c); }, () => c.looks(1));
  expect(c.ended).toEqual(ended);
});

it("ends them with few reads and with what it knows, when reading takes long because the computer stands still", async () => {
  const c = builds(), reads: string[] = [];
  c.memory(8_192, 60);
  await c.looks(1);
  // A walk through the programs doesn't get through any more. One that started in the meantime isn't known.
  c.program(c.group, 27, 22, { holds: 400 });
  await c.fails(file => { reads.push(file); if (/\/2[123]\/stat$/.test(file)) c.later(6_000); }, async () => {
    c.later(31_000, 0);
    expect(await c.groups.look()).toBe(2_000);
    expect(reads.filter(file => file.endsWith("/stat"))).toEqual([join(c.proc, "21/stat")]);
    reads.length = 0;
    // The host's own timer comes late too.
    c.later(20_000, 0.05);
    await c.groups.look();
  });
  expect(c.ended).toEqual([25, 26]);
  expect(reads.length).toBeLessThan(25);
  expect(c.score(27)).toBe(800);
});

it("reads the programs only every half minute once memory is gone, so that the kernel gets to act too", async () => {
  for (const little of [false, true]) {
    const c = builds();
    if (little) { for (const pid of [25, 26]) c.program(c.group, pid, 22, { holds: 1 }); c.gone(33); }
    c.memory(8_192, 1_000);
    await c.looks(1);
    c.memory(8_192, 60);
    vi.mocked(readFileSync).mockClear();
    await c.looks(15, 0.02, 0.1);
    expect(walks(c)).toBe(0);
    await c.looks(15, 0.02, 0.1);
    expect(walks(c)).toBe(1);
    expect(c.ended).toEqual([]);
  }
});

it("comes back soon when memory ran out during a walk, and looks for others when those it knows are gone", async () => {
  const c = builds();
  c.memory(8_192, 1_000);
  await c.looks(1);
  c.memory(8_192, 500);
  await c.fails(file => { if (file.endsWith("21/stat")) c.later(30_000); }, async () => { expect(await c.looks(1)).toBe(250); });
  c.memory(8_192, 300);
  await c.looks(1);
  // Its build is over, and the other agent's has grown.
  c.gone(25); c.gone(26);
  c.program(join(c.work, "agent-10-2"), 33, 32, { holds: 1_500 });
  c.holds(c.group, 963); c.holds(join(c.work, "agent-10-2"), 1_500);
  await c.looks(2);
  expect(c.ended).toEqual([33]);
});

it.each<[string, (c: ReturnType<typeof builds>) => void]>([
  ["others have given memory back", c => c.memory(8_192, 500)],
  ["swap is there", c => c.memory(8_192, 60, 2_000, 1_000)],
])("ends only one when %s in the meantime", async (_name, change) => {
  const c = builds();
  c.memory(8_192, 60);
  await c.looks(1);
  let reads = 0;
  await c.fails(file => { if (file === join(c.proc, "26/stat") && ++reads === 2) change(c); }, () => c.looks(1));
  expect(c.ended).toEqual([25]);
});

// What is left above the reserve, in ms: 1 GB a second is seen in time.
it.each([[4_096, 3_500, 0, 0, 3_295], [2_048, 440, 0, 0, 312], [2_048, 200, 0, 0, 250], [2_048, 60, 0, 0, 2_000], [2_048, 60, 1_000, 500, 2_000], [16_384, 15_000, 0, 0, 10_000]])(
  "looks sooner the less is left (%d MB, %d available, %d of swap, %d free): after %d ms", async (total, available, swap, swapFree, next) => {
    const c = builds();
    c.memory(total, available, swap, swapFree);
    expect(await c.looks(1)).toBeCloseTo(next, -1);
  });

it("marks at the smallest limit of the service and what is above it, and ends nothing there: the kernel does, and only in it", async () => {
  const c = builds(), above = dirname(c.base);
  c.memory(64_000, 50_000);
  put(join(c.base, "memory.max"), "max\n");
  put(join(above, "memory.max"), 8_000 * MB);
  // 400 MB stay free of it. Files can go.
  c.holds(above, 7_500, 280);
  await c.looks(3);
  expect(c.ended).toEqual([]);
  expect(c.score(25)).toBe(999);
  c.holds(above, 7_990);
  await c.looks(12);
  expect(c.ended).toEqual([]);
  // Then the computer itself lacks 60 MB. What the limit lacks doesn't count.
  c.memory(8_192, 350);
  await c.looks(4);
  expect(c.ended).toEqual([25]);
  expect(c.said).toEqual(["Memory was short, with 350 MB available. Ended in agent-10-1: cc1plus (300 MB)."]);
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
  for (let i = 0; i < 2; i++) { c.later(2_000); await groups.look(); }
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
