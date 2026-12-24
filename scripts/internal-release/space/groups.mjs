// The kernel's own groups for closed spaces: how much each and all together may use, and an end that leaves nothing.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = "/sys/fs/cgroup";
const systemctl = (...args) => execFileSync("/usr/bin/systemctl", ["--user", ...args], { encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
const words = file => readFileSync(file, "utf8").trim().split(/\s+/);

/** Why this computer can't limit a space, with the way to change it. Null when it can. */
export function groupsProblem(controllers) {
  const missing = ["memory", "pids"].filter(name => !controllers.includes(name));
  if (!missing.length) return null;
  return `This account may not limit ${missing.join(" and ")}. An administrator can allow it with "sudo systemctl edit user@.service" and the lines ` +
    `"[Service]" and "Delegate=cpu cpuset io memory pids", then restarts the computer.`;
}

/** The least the kernel charges a group for one watched file. */
const WATCHED = 128, WATCHES = 100_000_000_000;

/**
 * Why somebody in a space could leave the account's own programs without watched files: the kernel counts them for the whole account.
 * With a number so high that a space runs out of memory first, only that space ends. Null when it is.
 */
export function watchesProblem(watches, memory) {
  if (watches * WATCHED >= memory) return null;
  return `One person could use up the account's watched files. An administrator runs: echo fs.epoll.max_user_watches=${WATCHES} | sudo tee /etc/sysctl.d/60-zeros-spaces.conf && sudo sysctl -p /etc/sysctl.d/60-zeros-spaces.conf`;
}

/** `slice`: letters and digits only, since a dash means a slice inside a slice. */
export function systemdGroups(slice, all) {
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (!runtime || !existsSync(join(runtime, "systemd"))) throw Error("No systemd user session. Sign in fully, or run: sudo loginctl enable-linger <user>");
  const manager = join(ROOT, systemctl("show", "--property=ControlGroup", "--value")), controllers = words(join(manager, "cgroup.controllers"));
  const problem = groupsProblem(controllers) ?? watchesProblem(Number(readFileSync("/proc/sys/fs/epoll/max_user_watches", "utf8")), all.memory);
  if (problem) throw Error(problem);
  const folder = join(runtime, "systemd/user"), file = join(folder, slice + ".slice"), cpu = controllers.includes("cpu");
  mkdirSync(folder, { recursive: true });
  writeFileSync(file, `[Slice]\nTasksMax=${all.tasks}\nMemoryMax=${all.memory}\nMemorySwapMax=0\n${cpu ? "CPUWeight=20\n" : ""}`);
  systemctl("daemon-reload");
  systemctl("start", slice + ".slice");
  const path = join(manager, slice + ".slice");
  return {
    controllers, path,
    /** The words before a program that make it the first of a new group. */
    group(name, { tasks, memory }) {
      const unit = `${slice}${name}.scope`;
      return { path: join(path, unit), prefix: ["/usr/bin/systemd-run", "--user", "--scope", "--quiet", "--collect", "--unit=" + unit, "--slice=" + slice + ".slice",
        "-p", "TasksMax=" + tasks, "-p", "MemoryMax=" + memory, "-p", "MemorySwapMax=0", "--", ...(cpu ? [] : ["/usr/bin/nice", "-n", "19"])] };
    },
    close: () => removeSlice(slice),
  };
}

/** Also that of a host that was killed: its slice stays, empty. */
export function removeSlice(slice) {
  try { systemctl("stop", slice + ".slice"); } catch { /* gone */ }
  rmSync(join(process.env.XDG_RUNTIME_DIR, "systemd/user", slice + ".slice"), { force: true });
  try { systemctl("daemon-reload"); } catch { /* signing out */ }
}

const say = (group, name, value) => { try { writeFileSync(join(group, name), value); return true; } catch { return false; } };
export const freeze = (group, on) => say(group, "cgroup.freeze", on ? "1" : "0");
export const kill = group => say(group, "cgroup.kill", "1");
export const number = (group, name) => { try { return Number(readFileSync(join(group, name), "utf8")); } catch { return 0; } };
/** Whether a process is left in it. A group that is gone has none. */
export const alive = group => { try { return /^populated 1$/m.test(readFileSync(join(group, "cgroup.events"), "utf8")); } catch { return false; } };
/** How often the kernel refused a process, or ended one for want of memory. */
export const events = (group, name, key) => { try { return Number(new RegExp(`^${key} (\\d+)$`, "m").exec(readFileSync(join(group, name), "utf8"))?.[1] ?? 0); } catch { return 0; } };
