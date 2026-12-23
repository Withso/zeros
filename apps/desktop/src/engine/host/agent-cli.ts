import { execFile, spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep, win32 } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { discoverHostCliLogin } from "./host-cli-login";
import { hostProviderHomes } from "./provider-homes";
import { resolveAgentLaunch } from "./agent-launch";
import { verifiedExecutable } from "./pinned-executable";
import { trustedExecutable, trustedPath } from "./trusted-executable";
import { hostAgentSettingsFile, readHostAgentSettings, setAgentAllowed, setHostAgentExecutable } from "./agent-settings";
import { windowsProviderEnvironment } from "./windows-provider-env";
import { localWindowsPath } from "./windows-profile";
import { inspectWindowsManagedFile, prepareWindowsManagedFolder, windowsTar } from "./windows-managed-runtime";
import { acpRuntimeLocation, resolveAcpRuntime } from "../agents/adapters/acp/runtime";
import { openCodeHostRuntime } from "../agents/adapters/opencode/runtime";
import { antigravitySupportsUsage } from "../agents/adapters/antigravity/runtime";

export { trustedExecutable };

const providers = z.enum(["claude", "codex", "cursor", "opencode", "antigravity"]);
type Provider = z.infer<typeof providers>;
/**
 * Each provider's own sign-in command. OpenCode runs `--standalone`: without
 * it, an OpenCode command starts its detached background service, which
 * inherits this environment (including the scratch TMPDIR removed below) and
 * keeps running, holding the account's provider credentials, after sign-in
 * ends. The standalone form writes to the same store sessions read.
 */
export const HOST_LOGIN_COMMANDS = {
  claude: ["claude", "auth", "login"],
  codex: ["codex", "login"],
  cursor: ["cursor-agent", "login"],
  opencode: ["opencode", "auth", "login", "--standalone"],
  antigravity: ["agy", "acp", "--login"],
} as const;
const commands = HOST_LOGIN_COMMANDS;
const usage = "Usage: zeros agents list [--json] | install opencode | status <provider> | login <provider> | use <provider> <absolute-path>|--clear | allow <provider> | disallow <provider>";
type IO = { home: string; out(line: string): void; interactive: boolean };
const stdio = (): IO => ({ home: homedir(), out: console.log, interactive: !!process.stdin.isTTY && !!process.stdout.isTTY });
const windows = process.platform === "win32";

// These extra locations are only probed by doctor. Provider login never
// searches directories supplied by ProgramFiles or the caller's PATH.
export function windowsGitDirs(home: string, env: Readonly<Record<string, string | undefined>>) {
  const roots = [env.ProgramFiles, env.ProgramW6432, env["ProgramFiles(x86)"]];
  const dirs = new Set<string>();
  if (localWindowsPath(home)) dirs.add(win32.join(home, "AppData", "Local", "Programs", "Git", "cmd"));
  for (const base of roots) {
    if (base && localWindowsPath(base)) dirs.add(win32.join(base, "Git", "cmd"));
  }
  return [...dirs];
}

/** The standard folders a provider CLI is looked for in, in order. */
export function standardExecutableDirs(home: string, name: string) {
  return [join(home, ".local", "bin"), join(home, ".opencode", "bin"),
    ...(windows && name === "git" ? windowsGitDirs(home, process.env) : []),
    ...(windows ? [join(home,"AppData","Local","Programs",name), join(home,"AppData","Local","Microsoft","WinGet","Links")]
      : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]),
    ...(basename(process.execPath) === "node" ? [dirname(process.execPath)] : [])];
}

/**
 * The first trusted `name` in `dirs`, followed through links, and whether an
 * untrusted one was passed over on the way.
 */
export async function searchExecutable(name: string, dirs: readonly string[]): Promise<{ filename: string | null; untrusted: boolean }> {
  let untrusted = false;
  for (const dir of dirs) {
    let filename: string;
    try { filename = await realpath(join(dir, windows ? name + ".exe" : name)); } catch { continue; /* Not installed here. */ }
    if (!(await stat(filename).catch(() => null))?.isFile()) continue;
    if (await trustedExecutable(filename, name)) return { filename, untrusted };
    untrusted = true;
  }
  return { filename: null, untrusted };
}

// Ignore PATH entries from the checkout. Only follow a launcher into a
// private user installation or a system installation.
export async function locate(home: string, name: string) {
  return (await searchExecutable(name, standardExecutableDirs(home, name))).filename;
}

const openCode = { id: "opencode", runtime: openCodeHostRuntime };

export function managedOpenCode(home: string) {
  const target = openCodeHostRuntime.targets[process.platform + "-" + process.arch];
  if (!target) return undefined;
  const { root, executable } = acpRuntimeLocation(openCode, dirname(hostAgentSettingsFile(home)));
  return { root, executable, sha256: target.executableSha256 };
}

// The platform directory is published atomically. A broken installation there still takes precedence over PATH.
export async function installedManagedOpenCode(home: string) {
  const managed = managedOpenCode(home);
  if (!managed) return undefined;
  return lstat(managed.root).then(() => managed, (error: NodeJS.ErrnoException) => error.code === "ENOENT" ? undefined : managed);
}

async function openCodeChoice(home: string) {
  const chosen = (await readHostAgentSettings(home)).executables.opencode;
  if (chosen) {
    if (!await trustedExecutable(chosen, basename(chosen).replace(/\.exe$/i, ""))) throw new Error("Unavailable selection");
    return chosen;
  }
  const managed = await installedManagedOpenCode(home);
  if (managed) {
    if (!await trustedExecutable(managed.executable, "opencode")) throw new Error("Unavailable managed installation");
    return managed.executable;
  }
  return locate(home, "opencode");
}

async function trustedOpenCode(file: string, searchPath: string) {
  if (!await trustedExecutable(file, basename(file).replace(/\.exe$/i, ""))) return false;
  const launch = await resolveAgentLaunch("opencode", file, searchPath.split(windows ? ";" : ":").filter(Boolean));
  return typeof launch !== "string";
}

async function prepareInstall(home: string, base: string) {
  const { root } = acpRuntimeLocation(openCode, base);
  if (windows) {
    if (!await trustedPath(home)) throw new Error("Invalid home");
    await prepareWindowsManagedFolder(base, dirname(root));
  } else {
    if (!await trustedPath(home) || (await lstat(home)).uid !== process.getuid?.()) throw new Error("Invalid home");
    // The lock and staging directory must stay below the account's private runtime directory.
    let folder = home;
    for (const part of relative(home, dirname(root)).split(sep)) {
      folder = join(folder, part);
      try { await mkdir(folder, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      const info = await lstat(folder);
      if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022)) throw new Error("Unsafe folder");
    }
  }
  const current = await lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (current && !current.isDirectory()) throw new Error("Unsafe installation");
}

async function installOpenCode(io: IO) {
  try {
    const existing = await openCodeChoice(io.home);
    const managed = managedOpenCode(io.home);
    const base = dirname(hostAgentSettingsFile(io.home));
    if (!existing) await prepareInstall(io.home, base);
    const scratch = await mkdtemp(join(await realpath(tmpdir()), "agent-install-"));
    try {
      const result = await resolveAcpRuntime(openCode, existing ?? undefined, undefined, {
        dataDir: base, cwd: scratch,
        ...(windows && { ...windowsTar(), protectedBy: "access-list" as const }),
        async trusted(file) {
          if (!await trustedOpenCode(file, "/usr/bin:/bin")) return false;
          // The archive check covers extraction only. Check the member before probing either staging or a reused installation.
          if (managed && (!existing || existing === managed.executable)) {
            if (windows) await inspectWindowsManagedFile(base, file);
            verifiedExecutable({ executable: file, sha256: managed.sha256 })();
          }
          return true;
        },
      });
      if (result.version !== openCodeHostRuntime.version)
        throw new Error("Incompatible installation");
      io.out("OpenCode " + result.version + (existing ? " already available." : " installed.") + " Run zeros agents login opencode to sign in.");
      return 0;
    } finally { await rm(scratch, { recursive: true, force: true }); }
  } catch {
    io.out("OpenCode could not be verified. Check the selected CLI, host permissions, platform and network.");
    return 1;
  }
}

async function inventory(home: string) {
  return Promise.all(providers.options.map(async provider => ({
    provider, installed: !!await (provider === "opencode" ? openCodeChoice(home).catch(() => undefined) : locate(home, commands[provider][0])),
  })));
}

export async function hostDoctor(args: readonly string[], io = stdio()) {
  if (args.length && (args.length !== 1 || args[0] !== "--json")) {
    io.out("Usage: zeros host doctor [--json]");
    return 2;
  }
  const report = { platform: process.platform, arch: process.arch, node: process.versions.node,
    git: !!await locate(io.home,"git"), agents: await inventory(io.home), productionAdmission: false };
  io.out(args.length ? JSON.stringify(report) : [
    `${report.platform} ${report.arch} · Node ${report.node}`,
    report.git ? "Git found" : "Git unavailable in standard locations",
    ...report.agents.map(a => a.provider + (a.installed ? " CLI found" : " CLI unavailable")),
    "Production admission disabled",
  ].join("\n"));
  return 0;
}

async function providerCommand(provider: Provider, login: boolean, io: IO) {
  const [name, ...args] = commands[provider];
  const executable = provider === "opencode" ? await openCodeChoice(io.home).catch(() => undefined) : await locate(io.home, name);
  if (!executable) { io.out(provider + " CLI unavailable in standard locations"); return 1; }
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "agent-cli-"));
  try {
    const nodeDir = dirname(process.execPath);
    const paths = windows ? windowsProviderEnvironment(io.home, scratch, process.env.SystemRoot)
      : { PATH: (basename(process.execPath) === "node" && !nodeDir.includes(":") ? nodeDir + ":" : "") + "/usr/bin:/bin" };
    if (!paths) return 1;
    if (provider === "opencode" && !await trustedOpenCode(executable, paths.PATH)) return 1;
    const managed = provider === "opencode" ? managedOpenCode(io.home) : undefined;
    if (windows && managed?.executable === executable) await inspectWindowsManagedFile(dirname(hostAgentSettingsFile(io.home)), executable);
    const recheck = managed?.executable === executable ? verifiedExecutable(managed) : undefined;
    recheck?.();
    const homes = provider === "opencode" ? hostProviderHomes() : undefined;
    const env = { ...paths, ...homes, HOME: io.home, TMPDIR: scratch, TERM: "xterm-256color", LANG: "C",
      ...(provider === "antigravity" && { AGY_CLI_DISABLE_AUTO_UPDATE: "true" }),
      OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1" };
    let version = "";
    if (provider === "opencode" || provider === "antigravity") {
      const { stdout } = await promisify(execFile)(executable, ["--version"], {
        cwd: scratch, env, encoding: "utf8", timeout: 8000, maxBuffer: 4096, windowsHide: true,
      });
      version = provider === "opencode" ? openCodeHostRuntime.parseVersion?.(stdout) ?? "" : /(?:^|\s)v?(\d+\.\d+\.\d+)(?:$|\s)/.exec(stdout.trim())?.[1] ?? "";
      if (provider === "opencode" ? version !== openCodeHostRuntime.version : !antigravitySupportsUsage(version))
        throw new Error("Unsupported CLI");
    }
    recheck?.();
    if (login) {
      if (provider === "cursor") io.out("This signs in to Cursor CLI only. The Zeros SDK connection is separate.");
      return await new Promise<number>(resolve => {
        const child = spawn(executable, args, { cwd: scratch, env, stdio: "inherit", shell: false });
        child.once("error", () => resolve(1));
        child.once("exit", code => resolve(code === 0 ? 0 : 1));
      });
    }
    if (provider === "cursor") {
      io.out("Cursor SDK status requires its own credential store.");
      return 1;
    }
    const target = { executable, home: io.home, homes };
    const result = await discoverHostCliLogin(provider === "claude" || provider === "codex"
      ? { ...target, provider } : { ...target, provider, version });
    io.out(provider + " " + result.status);
    return ["unverified","unavailable"].includes(result.status) ? 1 : 0;
  } catch (error) {
    if (provider !== "opencode") throw error;
    io.out("OpenCode could not be verified. Check the selected CLI and the managed installation.");
    return 1;
  } finally { await rm(scratch, { recursive: true, force: true, maxRetries: 4 }); }
}

/**
 * The host owner's escape hatch for an installation the host does not find:
 * the CLI a remote session of this provider runs, pinned like any other. It
 * must be a trusted file; the folder it is in is not searched.
 */
async function chooseExecutable(provider: Provider, value: string, io: IO) {
  if (provider === "cursor") { io.out("Cursor sessions use the Cursor SDK in the host, not a CLI."); return 2; }
  if (value === "--clear") {
    await setHostAgentExecutable(io.home, provider, null);
    io.out(provider + " uses the CLI the host finds");
    return 0;
  }
  const filename = isAbsolute(value) ? await realpath(value).catch(() => null) : null;
  if (!filename || !await trustedExecutable(filename, basename(filename).replace(/\.exe$/i, ""))) {
    io.out("Choose an absolute path to an executable that only this account or root can change.");
    return 2;
  }
  await setHostAgentExecutable(io.home, provider, filename);
  io.out(provider + " uses the chosen CLI. A running host reads it at its next check.");
  return 0;
}

export async function agentCli(args: readonly string[], io = stdio()) {
  const [command, name] = args;
  if (args.length === 1 && command === "--help") { io.out(usage); return 0; }
  if (command === "list" && (args.length === 1 || (args.length === 2 && name === "--json"))) {
    const rows = await inventory(io.home);
    io.out(name ? JSON.stringify(rows) : rows.map(row => row.provider + (row.installed ? " CLI found" : " CLI unavailable")).join("\n"));
    return 0;
  }
  if (command === "install" && name === "opencode" && args.length === 2) return installOpenCode(io);
  const parsed = providers.safeParse(name);
  if (command === "use" && parsed.success && args.length === 3) return chooseExecutable(parsed.data, args[2]!, io);
  if ((command === "allow" || command === "disallow") && parsed.success && args.length === 2) {
    await setAgentAllowed(io.home, parsed.data, command === "allow");
    io.out(parsed.data + (command === "allow" ? " may run here." : " can't be used here any more. A turn already running finishes.") + " A running host reads it at its next check.");
    return 0;
  }
  if (!parsed.success || args.length !== 2 || (command !== "login" && command !== "status")) {
    io.out(usage);
    return 2;
  }
  if (command === "login" && !io.interactive) { io.out("Login needs an interactive terminal."); return 2; }
  return providerCommand(parsed.data, command === "login", io);
}
