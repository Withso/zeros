// The kernel's own groups for closed spaces: how much each and all together may use, and an end that leaves nothing.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { SpaceProblem } from "./space";

const ROOT = "/sys/fs/cgroup";
const systemctl = async (...args: string[]) => (await promisify(execFile)("/usr/bin/systemctl", ["--user", ...args], { timeout: 20_000 })).stdout.trim();
const words = (file: string) => readFileSync(file, "utf8").trim().split(/\s+/);

/** Why this computer can't limit a space, with the way to change it. Null when it can. */
export function groupsProblem(controllers: readonly string[]): SpaceProblem | null {
  const missing = ["memory", "pids"].filter(name => !controllers.includes(name));
  if (!missing.length) return null;
  return { state: "no-limits", text: `This account may not limit ${missing.join(" and ")}. An administrator can allow it with "sudo systemctl edit user@.service" and the lines ` +
    `"[Service]" and "Delegate=cpu cpuset io memory pids", then restarts the computer.` };
}

/** The least the kernel charges a group for one watched file. */
const WATCHED = 128, WATCHES = 100_000_000_000;

/**
 * Why somebody in a space could leave the account's own programs without watched files: the kernel counts them for the whole account.
 * With a number so high that a space runs out of memory first, only that space ends. Null when it is.
 */
export function watchesProblem(watches: number, memory: number): SpaceProblem | null {
  if (watches * WATCHED >= memory) return null;
  return { state: "watch-limit", text: `One person could use up the account's watched files. An administrator runs: echo fs.epoll.max_user_watches=${WATCHES} | sudo tee /etc/sysctl.d/60-zeros-spaces.conf && sudo sysctl -p /etc/sysctl.d/60-zeros-spaces.conf` };
}

export interface Limits { tasks: number; memory: number }
/** `prefix`: the words before a program that make it the first of a new group at `path`. */
export interface SpaceGroup { path: string; prefix: string[] }
export interface SpaceGroups { controllers: string[]; path: string; group(name: string, limits: Limits): SpaceGroup; close(): Promise<void> }

/** Everything that stops this account's systemd from limiting spaces that may use `all` together. */
export async function groupsProblems(all: Limits): Promise<SpaceProblem[]> {
  const watches = watchesProblem(Number(readFileSync("/proc/sys/fs/epoll/max_user_watches", "utf8")), all.memory), found = await manager();
  return [...("state" in found ? [found] : [groupsProblem(found.controllers)]), watches].filter(one => one !== null);
}

async function manager(): Promise<{ path: string; controllers: string[] } | SpaceProblem> {
  const none = { state: "no-session", text: `No systemd session. Run: sudo loginctl enable-linger ${userInfo().username}` }, runtime = process.env.XDG_RUNTIME_DIR;
  if (!runtime || !existsSync(join(runtime, "systemd"))) return none;
  try {
    const path = join(ROOT, await systemctl("show", "--property=ControlGroup", "--value"));
    return { path, controllers: words(join(path, "cgroup.controllers")) };
  } catch { return none; }
}

/** `slice`: letters and digits only, since a dash means a slice inside a slice. */
export async function systemdGroups(slice: string, all: Limits): Promise<SpaceGroups> {
  const [problem] = await groupsProblems(all), found = await manager();
  if (problem || "state" in found) throw Error(problem?.text ?? "No systemd session.");
  const { path: at, controllers } = found, folder = join(process.env.XDG_RUNTIME_DIR!, "systemd/user"), file = join(folder, slice + ".slice"), cpu = controllers.includes("cpu");
  mkdirSync(folder, { recursive: true });
  writeFileSync(file, `[Slice]\nTasksMax=${all.tasks}\nMemoryMax=${all.memory}\nMemorySwapMax=0\n${cpu ? "CPUWeight=20\n" : ""}`);
  await systemctl("daemon-reload");
  await systemctl("start", slice + ".slice");
  const path = join(at, slice + ".slice");
  return {
    controllers, path,
    group(name, { tasks, memory }) {
      const unit = `${slice}${name}.scope`;
      return { path: join(path, unit), prefix: ["/usr/bin/systemd-run", "--user", "--scope", "--quiet", "--collect", "--unit=" + unit, "--slice=" + slice + ".slice",
        "-p", "TasksMax=" + tasks, "-p", "MemoryMax=" + memory, "-p", "MemorySwapMax=0", "--", ...(cpu ? [] : ["/usr/bin/nice", "-n", "19"])] };
    },
    close: () => removeSlice(slice),
  };
}

/** Also that of a host that was killed: its slice stays, empty. */
export async function removeSlice(slice: string): Promise<void> {
  try { await systemctl("stop", slice + ".slice"); } catch { /* gone */ }
  rmSync(join(process.env.XDG_RUNTIME_DIR ?? "/nonexistent", "systemd/user", slice + ".slice"), { force: true });
  try { await systemctl("daemon-reload"); } catch { /* signing out */ }
}

const say = (group: string, name: string, value: string) => { try { writeFileSync(join(group, name), value); return true; } catch { return false; } };
export const freeze = (group: string, on: boolean) => say(group, "cgroup.freeze", on ? "1" : "0");
export const kill = (group: string) => say(group, "cgroup.kill", "1");
export const number = (group: string, name: string) => { try { return Number(readFileSync(join(group, name), "utf8")); } catch { return 0; } };
/** Whether a process is left in it. A group that is gone has none. */
export const alive = (group: string) => { try { return /^populated 1$/m.test(readFileSync(join(group, "cgroup.events"), "utf8")); } catch { return false; } };
/** How often the kernel refused a process, or ended one for want of memory. */
export const events = (group: string, name: string, key: string) => { try { return Number(new RegExp(`^${key} (\\d+)$`, "m").exec(readFileSync(join(group, name), "utf8"))?.[1] ?? 0); } catch { return 0; } };
