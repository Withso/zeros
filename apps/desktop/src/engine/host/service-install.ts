// Installs, starts, inspects and removes one per-user service with the
// platform's own manager: launchd (`launchctl`), systemd (`systemctl --user`)
// or Task Scheduler (`schtasks`). Each tool runs by absolute path with fixed
// arguments; the definition itself comes from service-definition.ts. A Linux
// without systemd, such as a container, has no manager: there the definition
// is kept all the same, and a start runs it as a process of its own.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import path from "node:path";
import { withoutInheritedRights } from "./inherited-rights";
import { systemdArguments } from "./service-inventory";
import { readPrivateFile, writePrivateFile } from "./private-file";
import { hostServiceLabel, launchdPlist, systemdTimer, systemdUnit, windowsTaskXml, withoutWindow, type ServiceSpec } from "./service-definition";

export type ServiceRunner = (file: string, args: readonly string[]) => { status: number | null; stdout: string; stderr?: string };

export interface ServiceInstallDeps {
  platform?: NodeJS.Platform;
  run?: ServiceRunner;
  /** Whether systemd runs this Linux; looked up unless `run` stands in for it. */
  systemd?: boolean;
  /** Starts a program that goes on by itself, for a Linux without systemd. */
  launch?: (argv: string[], env: NodeJS.ProcessEnv) => void;
  readFile?: (file: string) => string;
  home?: string;
  uid?: number;
  user?: string;
  env?: NodeJS.ProcessEnv;
  writeFile?: (file: string, data: string | Buffer) => void;
  removeFile?: (file: string) => void;
  exists?: (file: string) => boolean;
  sleep?: (ms: number) => void;
  now?: () => number;
  /** Each launchctl call a start makes, with its result; stderr by default, so a caller that captures it can report why. */
  trace?: (line: string) => void;
}

export class ServiceInstallError extends Error {}

export interface ServiceState {
  installed: boolean;
  running: boolean;
}

const LAUNCHCTL = "/bin/launchctl";
const SYSTEMCTL = "/usr/bin/systemctl";
const LOGINCTL = "/usr/bin/loginctl";

const systemRun: ServiceRunner = (file, args) => {
  const run = spawnSync(file, [...args], { encoding: "utf8", timeout: 30_000, maxBuffer: 1024 * 1024, windowsHide: true,
    env: { ...process.env, LC_ALL: "C" } });
  return { status: run.error ? null : run.status, stdout: typeof run.stdout === "string" ? run.stdout : "",
    stderr: typeof run.stderr === "string" ? run.stderr : "" };
};

/** Goes on after this terminal closes. */
const launchAlone = (argv: string[], env: NodeJS.ProcessEnv) => {
  const [file, ...args] = withoutInheritedRights(argv);
  // One that can't start shows as "not running" to whoever looks.
  spawn(file!, args, { cwd: "/", detached: true, stdio: "ignore", env }).on("error", () => {}).unref();
};

/** As systemd would start it: nothing of the person's own shell, whose keys no host and no agent may find. Certificates only by their path. */
const PLAIN = ["HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "TZ", "XDG_RUNTIME_DIR", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"];
const plainEnvironment = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({
  PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", ...Object.fromEntries(PLAIN.flatMap(name => env[name] ? [[name, env[name]]] : [])),
});

/** Whoever came with `su` has a user manager once lingering is on, and only its folder isn't named. */
function namedRuntimeDir(env: NodeJS.ProcessEnv) {
  const uid = process.getuid?.(), folder = `/run/user/${uid}`;
  if (env !== process.env || process.platform !== "linux" || env.XDG_RUNTIME_DIR) return;
  if (lstatSync(folder, { throwIfNoEntry: false })?.uid === uid) env.XDG_RUNTIME_DIR = folder;
}

/** Whether nothing here starts or keeps a program by itself. */
export const withoutSystemd = (deps: ServiceInstallDeps = {}): boolean =>
  (deps.platform ?? process.platform) === "linux" && !(deps.systemd ?? (!!deps.run || existsSync("/run/systemd/system")));

function context(deps: ServiceInstallDeps) {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  namedRuntimeDir(env);
  return {
    platform, env, alone: withoutSystemd(deps),
    launch: (argv: string[]) => (deps.launch ?? launchAlone)(argv, plainEnvironment(env)),
    readFile: deps.readFile ?? ((file: string) => readFileSync(file, "utf8")),
    run: deps.run ?? systemRun,
    home: deps.home ?? homedir(),
    uid: deps.uid ?? process.getuid?.() ?? -1,
    user: deps.user ?? userInfo().username,
    writeFile: deps.writeFile ?? ((file: string, data: string | Buffer) => {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file, data, { mode: 0o600 });
    }),
    removeFile: deps.removeFile ?? ((file: string) => {
      try { unlinkSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }),
    sleep: deps.sleep ?? ((ms: number) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }),
    now: deps.now ?? Date.now,
    trace: deps.trace ?? ((line: string) => { process.stderr.write(line + "\n"); }),
    schtasks: path.win32.join(env.SystemRoot ?? "C:\\Windows", "System32", "schtasks.exe"),
  };
}

/** Where the definition lives. Task Scheduler keeps its own copy, so there is no file on Windows. */
export function serviceDefinitionFile(label: string, deps: ServiceInstallDeps = {}): string | null {
  const { platform, home } = context(deps);
  if (platform === "darwin") return path.posix.join(home, "Library", "LaunchAgents", label + ".plist");
  if (platform === "linux") return path.posix.join(home, ".config", "systemd", "user", label + ".service");
  return null;
}

// The user manager starts a few seconds after `loginctl enable-linger`, and
// its bus refuses connections until then.
const MANAGER_WAIT_MS = 10_000;
const MANAGER_POLL_MS = 500;

/**
 * Why `systemctl --user` cannot manage services here, or `null`. Without a
 * user manager (as in an SSH session with no XDG_RUNTIME_DIR) every later
 * step would fail obscurely.
 */
export function systemdUserProblem(deps: ServiceInstallDeps = {}): string | null {
  const { env, run, sleep } = context(deps);
  if (!env.XDG_RUNTIME_DIR) {
    return "No systemd user session is available (XDG_RUNTIME_DIR is not set). Sign in to a full session, or run " +
      "sudo loginctl enable-linger <user> and sign in again, then retry.";
  }
  for (let waited = 0; ; waited += MANAGER_POLL_MS) {
    if (run(SYSTEMCTL, ["--user", "show-environment"]).status === 0) return null;
    if (waited >= MANAGER_WAIT_MS) break;
    sleep(MANAGER_POLL_MS);
  }
  if (lingering(deps)) return "The systemd user manager is still starting. Wait a few seconds, then retry.";
  return "The systemd user manager is not reachable. Sign in to a full session, or run sudo loginctl enable-linger <user> and sign in again, then retry.";
}

/** On Linux, whether the user's services run without a session: from boot on, and after signing out. */
export function lingering(deps: ServiceInstallDeps = {}): boolean {
  const { run, user } = context(deps);
  const result = run(LOGINCTL, ["show-user", user, "--property=Linger", "--value"]);
  return result.status === 0 && result.stdout.trim() === "yes";
}

/**
 * Lets this account's services go on after it signs out, which any account may do for itself. Never asks: where the
 * system wants an administrator, nothing changes. Whether it is on afterwards, as the system says.
 */
export function keepRunning(deps: ServiceInstallDeps = {}): boolean {
  const c = context(deps);
  if (lingering(deps)) return true;
  c.run(LOGINCTL, ["--no-ask-password", "enable-linger", c.user]);
  const on = lingering(deps);
  // Its manager comes up a moment later. Without a session of its own there is none yet.
  for (let waited = 0; on && !c.env.XDG_RUNTIME_DIR && waited < MANAGER_WAIT_MS; waited += MANAGER_POLL_MS) {
    c.sleep(MANAGER_POLL_MS);
    namedRuntimeDir(c.env);
  }
  return on;
}

/** How long a service on Linux runs, for the person who enabled it. */
export function linuxWords(deps: ServiceInstallDeps = {}): string {
  if (withoutSystemd(deps)) return "This computer has no systemd, so nothing starts it after a restart. Start it again yourself then.";
  return lingering(deps) ? "Lingering is on, so it also runs before you sign in and after you sign out."
    : "It ends when you sign out. To keep it running, also after a restart: loginctl enable-linger";
}

const timerFile = (label: string, deps: ServiceInstallDeps) => serviceDefinitionFile(label, deps)!.replace(/\.service$/, ".timer");

/** Whether a console window opens for a moment at each start of this service. */
export const opensWindow = (spec: ServiceSpec, deps: ServiceInstallDeps = {}): boolean =>
  (deps.platform ?? process.platform) === "win32" && withoutWindow(spec, deps.exists ?? existsSync) === spec;

export function installService(spec: ServiceSpec, deps: ServiceInstallDeps = {}): void {
  const c = context(deps);
  const must = (file: string, args: readonly string[], what: string) => {
    if (c.run(file, args).status !== 0) throw new ServiceInstallError(what);
  };
  if (c.platform === "darwin") {
    const file = serviceDefinitionFile(spec.label, deps)!;
    c.writeFile(file, launchdPlist(spec));
    c.run(LAUNCHCTL, ["bootout", `gui/${c.uid}/${spec.label}`]);
    must(LAUNCHCTL, ["bootstrap", `gui/${c.uid}`, file], "launchd did not load the service.");
    return;
  }
  if (c.alone) {
    if (spec.nightly) throw new ServiceInstallError("This computer has no systemd, so nothing can run at night.");
    c.writeFile(serviceDefinitionFile(spec.label, deps)!, systemdUnit(spec));
    c.launch([spec.program, ...spec.args]);
    return;
  }
  if (c.platform === "linux") {
    const problem = systemdUserProblem(deps);
    if (problem) throw new ServiceInstallError(problem);
    c.writeFile(serviceDefinitionFile(spec.label, deps)!, systemdUnit(spec));
    if (spec.nightly) c.writeFile(timerFile(spec.label, deps), systemdTimer(spec));
    else hostMemoryPolicy(spec.label, "install", deps);
    must(SYSTEMCTL, ["--user", "daemon-reload"], "systemd did not read the service.");
    c.run(SYSTEMCTL, ["--user", "reset-failed", spec.label + ".service"]);
    must(SYSTEMCTL, ["--user", "enable", "--now", spec.label + (spec.nightly ? ".timer" : ".service")], "systemd did not start the service.");
    return;
  }
  if (c.platform === "win32") {
    // schtasks reads the definition from a file, in UTF-16 as it declares.
    const file = path.win32.join(spec.logDirectory, spec.label + ".task.xml");
    c.writeFile(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(windowsTaskXml(withoutWindow(spec, deps.exists ?? existsSync), windowsUser(c.env, c.user)), "utf16le")]));
    try {
      must(c.schtasks, ["/Create", "/TN", spec.label, "/XML", file, "/F"], "Task Scheduler did not accept the service.");
    } finally { c.removeFile(file); }
    if (spec.nightly) return;
    must(c.schtasks, ["/Run", "/TN", spec.label], "Task Scheduler did not start the service.");
    return;
  }
  throw new ServiceInstallError("Services need macOS, Windows or Linux.");
}

/** How long a LaunchAgent start may keep trying, well inside an update's health budget. */
const LAUNCHD_START_MS = 60_000;
const LAUNCHD_RETRY_MS = 2000;
/** Refused starts of a loaded job before it is unloaded and loaded again, which starts it (RunAtLoad). */
const LAUNCHD_RELOAD_AFTER = 5;
const firstLines = (text: string) => text.trim().split(/\r?\n/).slice(0, 3).join(" | ").slice(0, 300);

/**
 * Starts a loaded LaunchAgent once. It never uses `kickstart -k`, which
 * would kill an instance an earlier attempt started: a running or
 * scheduled job counts as started. A job launchd keeps refusing is
 * unloaded and loaded again; one it no longer has is loaded.
 */
function startLaunchAgent(label: string, deps: ServiceInstallDeps, c: ReturnType<typeof context>): boolean {
  const target = `gui/${c.uid}/${label}`, domain = `gui/${c.uid}`, file = serviceDefinitionFile(label, deps)!;
  const call = (args: string[]) => {
    const result = c.run(LAUNCHCTL, args);
    c.trace(`launchctl ${args.join(" ")}: exit ${result.status ?? "none"}${result.stderr?.trim() ? ": " + firstLines(result.stderr) : ""}`);
    return result;
  };
  const loaded = () => {
    const printed = call(["print", target]);
    if (printed.status !== 0) return "absent" as const;
    return /^\s*state = (?:running|spawn scheduled)$/m.test(printed.stdout) ? "running" as const : "loaded" as const;
  };
  const deadline = c.now() + LAUNCHD_START_MS;
  for (let refused = 0, attempt = 0; attempt * LAUNCHD_RETRY_MS < LAUNCHD_START_MS && c.now() < deadline; attempt++) {
    if (attempt) c.sleep(LAUNCHD_RETRY_MS);
    const state = loaded();
    if (state === "running") return true;
    if (state === "absent") {
      call(["bootstrap", domain, file]);
      continue;
    }
    if (call(["kickstart", target]).status === 0) return true;
    if (++refused < LAUNCHD_RELOAD_AFTER) continue;
    refused = 0;
    call(["bootout", target]);
    for (let wait = 0; wait < 20 && loaded() !== "absent"; wait++) c.sleep(500);
  }
  return false;
}

/**
 * A file each: one that is there already is never written again, and an older app knows only the first. After every end, also
 * a crash, the second takes back that the group is divided (`enterServiceGroup`): systemd starts nothing in a divided group,
 * and it can't remove the group while a program is left in it.
 */
const MEMORY_POLICIES = {
  "50-zeros-memory.conf": "[Service]\nOOMPolicy=continue\n",
  "60-zeros-groups.conf": `[Service]
Delegate=memory
ExecStopPost=-/bin/sh -c 'read -r g </proc/self/cgroup; g=/sys/fs/cgroup$\${g#*::}; g=$\${g%%/.control}; for d in "$$g/work" "$$g"; do echo -memory >"$$d/cgroup.subtree_control"; done 2>/dev/null'
`,
};

/** Keep the unit byte-for-byte recognizable by older apps. The updater uses
 * the same start as the CLI. Installation and removal already reload systemd. */
export function hostMemoryPolicy(label: string, action: "install" | "start" | "remove", deps: ServiceInstallDeps = {}): void {
  if (!label.startsWith(hostServiceLabel("")) || (deps.platform ?? process.platform) !== "linux" || withoutSystemd(deps)) return;
  const file = serviceDefinitionFile(label, deps)!, dir = file + ".d";
  try {
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return;
    if (action !== "remove") mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return;
    if (action === "remove") {
      for (const [name, policy] of Object.entries(MEMORY_POLICIES))
        try { if (readPrivateFile(dir, name, policy.length) === policy) unlinkSync(path.join(dir, name)); } catch { /* The person's own. */ }
      try { rmdirSync(dir); } catch { /* Keep any other drop-ins. */ }
      return;
    }
    const written = Object.entries(MEMORY_POLICIES).filter(([name, policy]) => !lstatSync(path.join(dir, name), { throwIfNoEntry: false }) &&
      writePrivateFile(dir, name, policy, { exclusive: true }) === "written").length > 0;
    if (action !== "start") return;
    const { run } = context(deps);
    // A previous start could have stopped between publishing and reloading.
    if (written || run(SYSTEMCTL, ["--user", "show", "--property=NeedDaemonReload", "--value", label + ".service"]).stdout.trim() === "yes")
      run(SYSTEMCTL, ["--user", "daemon-reload"]);
  } catch {
    // A read-only settings directory must not prevent the host from starting.
  }
}

/** Whether systemd leaves this service's group to the service, by what it has read so far. */
export const dividesMemory = (label: string, deps: ServiceInstallDeps = {}): boolean =>
  context(deps).run(SYSTEMCTL, ["--user", "show", "--property=Delegate", "--value", label + ".service"]).stdout.trim() === "yes";

/** Starts it again, also after a permanent stop or too many crashes. */
export function startService(label: string, deps: ServiceInstallDeps = {}): void {
  const c = context(deps);
  let status: number | null;
  if (c.alone) {
    const argv = systemdArguments(c.readFile(serviceDefinitionFile(label, deps)!));
    if (!argv) throw new ServiceInstallError("The service's settings are damaged. Enable the service again.");
    c.launch(argv);
    return;
  }
  if (c.platform === "darwin") {
    status = startLaunchAgent(label, deps, c) ? 0 : 1;
  } else if (c.platform === "linux") {
    hostMemoryPolicy(label, "start", deps);
    c.run(SYSTEMCTL, ["--user", "reset-failed", label + ".service"]);
    status = c.run(SYSTEMCTL, ["--user", "restart", label + ".service"]).status;
  } else if (c.platform === "win32") status = c.run(c.schtasks, ["/Run", "/TN", label]).status;
  else status = null;
  if (status !== 0) throw new ServiceInstallError("The service could not be started. Check host service status.");
}

/** Runs a nightly one now. One that already runs goes on: ending it could end an update half way. */
export function runNightly(label: string, deps: ServiceInstallDeps = {}): boolean {
  const c = context(deps);
  if (c.platform === "darwin") return c.run(LAUNCHCTL, ["kickstart", `gui/${c.uid}/${label}`]).status === 0;
  if (c.alone) return false;
  if (c.platform === "linux") return c.run(SYSTEMCTL, ["--user", "start", "--no-block", label + ".service"]).status === 0;
  return c.platform === "win32" && c.run(c.schtasks, ["/Run", "/TN", label]).status === 0;
}

/** Unloads and removes it; `false` when it was not installed. */
export function uninstallService(label: string, deps: ServiceInstallDeps = {}, nightly = false): boolean {
  const c = context(deps);
  const installed = serviceState(label, deps).installed;
  if (c.platform === "darwin") {
    c.run(LAUNCHCTL, ["bootout", `gui/${c.uid}/${label}`]);
    c.removeFile(serviceDefinitionFile(label, deps)!);
  } else if (c.alone) {
    // What still runs from it is stopped through its supervisor's lock.
    c.removeFile(serviceDefinitionFile(label, deps)!);
  } else if (c.platform === "linux") {
    if (nightly) c.run(SYSTEMCTL, ["--user", "disable", "--now", label + ".timer"]);
    c.run(SYSTEMCTL, ["--user", "disable", "--now", label + ".service"]);
    if (nightly) c.removeFile(timerFile(label, deps));
    else hostMemoryPolicy(label, "remove", deps);
    c.removeFile(serviceDefinitionFile(label, deps)!);
    c.run(SYSTEMCTL, ["--user", "daemon-reload"]);
  } else if (c.platform === "win32") {
    if (installed && c.run(c.schtasks, ["/Delete", "/TN", label, "/F"]).status !== 0)
      throw new ServiceInstallError("Task Scheduler did not remove the service.");
  }
  return installed;
}

export function serviceState(label: string, deps: ServiceInstallDeps = {}): ServiceState {
  const c = context(deps);
  if (c.platform === "darwin") {
    const printed = c.run(LAUNCHCTL, ["print", `gui/${c.uid}/${label}`]);
    return { installed: printed.status === 0, running: printed.status === 0 && /^\s*state = running$/m.test(printed.stdout) };
  }
  if (c.alone) {
    try { return { installed: systemdArguments(c.readFile(serviceDefinitionFile(label, deps)!)) !== null, running: false }; } catch { return { installed: false, running: false }; }
  }
  if (c.platform === "linux") {
    const enabled = c.run(SYSTEMCTL, ["--user", "is-enabled", label + ".service"]);
    const active = c.run(SYSTEMCTL, ["--user", "is-active", label + ".service"]);
    return { installed: enabled.status === 0, running: active.stdout.trim() === "active" };
  }
  if (c.platform === "win32") {
    const query = c.run(c.schtasks, ["/Query", "/TN", label, "/FO", "CSV", "/NH"]);
    return { installed: query.status === 0, running: query.status === 0 && /"Running"/.test(query.stdout) };
  }
  return { installed: false, running: false };
}

/** `DOMAIN\name` for the task's principal. */
function windowsUser(env: NodeJS.ProcessEnv, user: string) {
  return env.USERDOMAIN ? `${env.USERDOMAIN}\\${user}` : user;
}
