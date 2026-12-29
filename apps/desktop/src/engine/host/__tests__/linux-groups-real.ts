// The memory groups of a Linux host with a real systemd, kernel and Bubblewrap: scripts/ci/host-memory-groups.sh runs it.
// One file is all three: what the service runs, a host that only starts programs, and the checks. Everything else is the
// host's own code.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { HostExecutionBoundary } from "../../agents/containment/host-boundary";
import { openHostGroups, WORKLOAD_OOM_SCORE, workloadGroup } from "../linux-groups";
import { linuxWorkload } from "../linux-workload";
import { runHostService, SERVICE_CONFIG_FILE } from "../service-cli";
import { hostServiceLabel, hostServiceSpec } from "../service-definition";
import { installService, startService, uninstallService } from "../service-install";
import { endEarlierCommands, SessionMarks } from "../session-marks";
import { hostSupervisorScript } from "../supervisor-path";

const id = "00000000-0000-4000-8000-000000000001", root = join(homedir(), "profile"), at = (name: string) => join(root, name);
const text = (...file: string[]) => { try { return readFileSync(join(...file), "utf8").trim(); } catch { return ""; } };
const available = () => Number(/^MemAvailable:\s+(\d+)/m.exec(text("/proc/meminfo"))![1]) * 1024;

/** Two agents and a terminal. The second is much bigger than each single program that the first one builds with. */
async function host() {
  await endEarlierCommands(id, root);
  openHostGroups(line => console.error(line));
  const boundary = new HostExecutionBoundary({ supervisorScript: hostSupervisorScript(), supervisorRuntime: process.execPath, linuxOomScoreAdj: WORKLOAD_OOM_SCORE, linuxGroup: workloadGroup });
  const marks = SessionMarks.of(id, root)!, step = Math.round(available() * 1.3 / 16 / 20);
  const agent = async (command: string, args: string[]) => {
    const own = await boundary.prepare({ executionId: randomUUID(), actor: "repo-code-task", cwd: root, workspaceRoot: root });
    await own.spawn({ command, args, cwd: root, env: { PATH: process.env.PATH!, HOME: homedir(), ...marks.variables(marks.create()) } });
  };
  await agent("/bin/sh", ["-c", `echo $$ > a; setsid sleep 600 & echo $! > background
    bwrap --ro-bind / / --dev /dev --proc /proc --unshare-user --unshare-pid cat /proc/self/oom_score_adj /proc/self/cgroup > sandbox 2>&1
    while sleep 0.2; do if [ -e build ]; then rm build; for one in $(seq 16); do
      { for part in $(seq 20); do head -c ${step} /dev/zero; sleep 0.5; done; exec sleep 600; } | tail -n 1 > /dev/null &
    done; fi; done`]);
  await agent(process.execPath, ["-e", `globalThis.held = Buffer.alloc(${Math.round(available() / 3)}, 1); require("fs").writeFileSync("b", String(process.pid)); setInterval(() => {}, 1000)`]);
  const [command, args] = linuxWorkload("/bin/sh", ["-c", "cat /proc/self/cgroup > terminal"]);
  spawn(command, args, { cwd: root, stdio: "ignore" });
  setInterval(() => {}, 1000);
}

const label = hostServiceLabel(id), unit = label + ".service", dropIns = join(homedir(), ".config/systemd/user", unit + ".d");
const systemctl = (...args: string[]) => spawnSync("/usr/bin/systemctl", ["--user", ...args], { encoding: "utf8" }).stdout.trim();
const show = (name: string) => systemctl("show", "--value", "-p", name, unit);
const groupOf = (pid: string) => /^0::(.*)$/m.exec(text("/proc", pid, "cgroup"))?.[1] ?? "";
const inside = (group: string) => text("/sys/fs/cgroup", group, "cgroup.procs").split("\n").filter(Boolean);
const killed = (group: string) => Number(/^oom_kill (\d+)/m.exec(text("/sys/fs/cgroup", group, "memory.events.local"))?.[1]);
const score = (pid: string) => text("/proc", pid, "oom_score_adj"), lives = (pid: string) => existsSync(join("/proc", pid));
function check(what: string, good: boolean, seen: unknown = "") {
  console.log(`${good ? "ok  " : "FAIL"} ${what}${good ? "" : ": " + JSON.stringify(seen)}`);
  if (!good) process.exitCode = 1;
}
async function until(what: string, test: () => unknown, seconds = 40, seen: () => unknown = () => "") {
  const end = Date.now() + seconds * 1000;
  while (!test() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 100));
  check(what, !!test(), seen());
}

/** What runs once the service is up. `divided`: whether each has its own group. */
async function up(what: string, divided = true) {
  await until(`${what}: the service runs both agents`, () => ["a", "b", "background"].every(name => lives(text(at(name)) || "-")) && text(at("terminal")) && /\n/.test(text(at("sandbox"))), 60, () => text(at("logs/service.log")).slice(-2000));
  const [a, b] = ["a", "b"].map(name => text(at(name))) as [string, string], [groupA, groupB] = [groupOf(a), groupOf(b)], service = groupOf(show("MainPID")).replace(/\/host$/, "");
  const groups = [groupA, groupB, text(at("terminal")).slice(3)];
  check(`${what}: ${divided ? "a group for each, and one for the terminal" : "all in one group"}`, divided ? new Set(groups).size === 3 && groups.every(group => group.startsWith(service + "/work/")) : groups.every(group => group === service), groups);
  const host = inside(service + (divided ? "/host" : "")).find(pid => text("/proc", pid, "cmdline").includes("\0start\0"))!;
  return { a, b, groupA, groupB, service, host, main: show("MainPID"), background: text(at("background")), all: [service, service + "/host", ...groups].flatMap(inside) };
}
const forget = () => { for (const name of ["a", "b", "background", "terminal", "sandbox", "build"]) rmSync(at(name), { force: true }); };
const gone = (what: string, pids: string[]) => until(`${what}: nothing is left`, () => !pids.some(lives), 50, () => pids.filter(lives).map(pid => text("/proc", pid, "cmdline")));

async function checks() {
  mkdirSync(at("logs"), { recursive: true, mode: 0o700 });
  const config = { version: 1 as const, profileId: id, relay: null, terminal: false, node: process.execPath, launcher: process.argv[1]! };
  writeFileSync(at(SERVICE_CONFIG_FILE), JSON.stringify(config), { mode: 0o600 });
  installService(hostServiceSpec(root, config));
  let now = await up("new installation");
  systemctl("stop", unit);
  await gone("stopped by hand", now.all);

  forget();
  rmSync(join(dropIns, "60-zeros-groups.conf"));
  systemctl("daemon-reload");
  check("settings of an older version", show("Delegate") === "no");
  systemctl("start", unit);
  now = await up("taken over");
  const started = Date.now(), old = now;
  check("one start was enough", show("NRestarts") === "0" && show("Delegate") === "yes");
  check("Bubblewrap runs in its agent's group, with the score of other work", text(at("sandbox")) === `${Math.max(800, Number(score(now.host)))}\n0::${now.groupA}`, text(at("sandbox")));

  const grow = Math.round(available() * 0.4 / 20);
  writeFileSync(at("build"), "");
  await until("a build that takes too much is ended", () => killed(now.groupA) > 0, 90, () => text("/proc/meminfo").slice(0, 200));
  // The rest of it still grows.
  await new Promise(resolve => setTimeout(resolve, 5_000));
  const programs = () => inside(now.groupA).filter(pid => text("/proc", pid, "comm") === "tail");
  check(`only that: ${16 - programs().length} of its 16 programs`, programs().length > 0 && [now.a, now.b, now.host, now.main].every(lives) && killed(now.groupB) === 0, [now.a, now.b, now.host, now.main].map(lives));
  check("its programs go first, and the agents just after the host", programs().every(pid => score(pid) === "1000") && [now.a, now.b].every(pid => Number(score(pid)) === Number(score(now.host)) + 101), [...programs(), now.a, now.b, now.host].map(score));
  const before = programs().length;
  const other = spawn("/bin/sh", ["-c", `{ for part in $(seq 20); do head -c ${grow} /dev/zero; sleep 1; done; exec sleep 600; } | exec tail -n 1 > /dev/null`], { stdio: "ignore", detached: true });
  await new Promise(resolve => setTimeout(resolve, 24_000));
  check(`another program grows, and only the build gives way: ${before - programs().length} more`, programs().length < before && other.exitCode === null && other.signalCode === null && [now.a, now.b, now.host, now.main].every(lives), [now.a, now.b, now.host, now.main].map(lives));
  process.kill(-other.pid!, "SIGKILL");
  for (const pid of programs()) process.kill(Number(pid), "SIGKILL");
  await until("afterwards all are as before", () => [...inside(now.groupA), ...inside(now.groupB)].every(pid => score(pid) === String(Math.max(800, Number(score(now.host))))), 25, () => inside(now.groupA).map(score));
  await until("the terminal's empty group is removed", () => readdirSync(join("/sys/fs/cgroup", now.service, "work"), { withFileTypes: true }).filter(entry => entry.isDirectory()).length === 2, 90 - (Date.now() - started) / 1000);

  writeFileSync(join("/sys/fs/cgroup", now.groupA, "cgroup.kill"), "1");
  await gone("a whole group ended, as systemd-oomd does it", [now.a, now.background]);
  check("the other agent and the service go on", [now.b, now.host, now.main].every(lives) && show("ActiveState") === "active");

  forget();
  process.kill(Number(now.host), "SIGKILL");
  now = await up("host ended hard");
  await gone("host ended hard", old.all.filter(pid => pid !== now.main));
  await until("its groups are removed", () => !existsSync(join("/sys/fs/cgroup", old.groupB)), 15);
  forget();
  process.kill(Number(now.main), "SIGKILL");
  await gone("service ended hard", now.all);
  now = await up("started again by systemd");
  systemctl("stop", unit);

  forget();
  writeFileSync(at("older"), "");
  startService(label);
  now = await up("an older version with the new settings", false);
  systemctl("stop", unit);
  await gone("the older version stopped", now.all);
  forget();
  rmSync(at("older"));
  startService(label);
  now = await up("the newer version again");
  uninstallService(label);
  await gone("uninstalled", now.all);
  check("its settings are removed", !existsSync(dropIns));
}

const run = process.argv.slice(2).join(" ");
if (run.startsWith("host service run") && !existsSync(at("older"))) void runHostService(root, { sleep: async () => {}, drainMs: 1_000 }).then(code => process.exit(code));
else if (run.startsWith("host")) void host();
else void checks().catch(error => { check("the run", false, String(error)); }).finally(() => { if (process.exitCode) console.log(systemctl("status", "--no-pager", "-l", unit)); process.exit(); });
