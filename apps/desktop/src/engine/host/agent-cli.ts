import { DEFAULT_BUBBLEWRAP } from "./bubblewrap-setting";
import { spacesProblems } from "./spaces";
import { createPrivateDirectory } from "../env/private-directory";
import { execFile, spawn } from "node:child_process";
import { realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, win32 } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { AGENT_PROVIDERS } from "@zeros/protocol/agent-providers";
import { antigravityLoginStatus, cursorSdkLoginStatus, discoverHostCliLogin } from "./host-cli-login";
import { hostProviderHomes } from "./provider-homes";
import { resolveAgentLaunch } from "./agent-launch";
import { verifiedExecutable } from "./pinned-executable";
import { trustedExecutable } from "./trusted-executable";
import { ClaudeLibraryError, fetchClaudeLibrary } from "./claude-library";
import { AgentInstallError, installAgent, managedAgent, runningPrograms, type InstallFailure, type InstallOptions } from "./agent-install";
import { HOST_AGENT_MINIMUM_VERSIONS, parseAgentVersion } from "./agent-inventory";
import { isInstallableAgent, knowsOpenCode, type AgentRelease, type InstallableAgent } from "./agent-releases";
import { antigravityHostFolder, hostAgentSettingsFile, readHostAgentSettings, setAgentAllowed, setHostAgentExecutable } from "./agent-settings";
import { windowsProviderEnvironment } from "./windows-provider-env";
import { localWindowsPath } from "./windows-profile";
import { inspectWindowsManagedFile } from "./windows-managed-runtime";
import { compareVersions } from "../agents/probes";
import { openCodeHostRuntime } from "../agents/adapters/opencode/runtime";
import { antigravityHostKeyStore } from "../agents/adapters/antigravity/host";

export { trustedExecutable };

const providers = z.enum(["claude", "codex", "cursor", "opencode", "antigravity"]);
type Provider = z.infer<typeof providers>;
/**
 * Each provider's own sign-in command. OpenCode runs `--standalone`: without
 * it, an OpenCode command starts its detached background service, which
 * inherits this environment (including the scratch TMPDIR removed below) and
 * keeps running, holding the account's provider credentials, after sign-in
 * ends. The standalone form writes to the same store sessions read.
 * Antigravity is also given the folder its sessions here use.
 */
export const HOST_LOGIN_COMMANDS = {
  claude: ["claude", "auth", "login"],
  codex: ["codex", "login"],
  cursor: ["cursor-agent", "login"],
  opencode: ["opencode", "auth", "login", "--standalone"],
  antigravity: ["agy", "acp", "--login"],
} as const;
const commands = HOST_LOGIN_COMMANDS;
const usage = "Usage: zeros agents list [--json] | install <claude|codex|cursor|opencode> | status <provider> | login <provider> | use <provider> <absolute-path>|--clear | allow <provider> | disallow <provider>";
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

/** Cursor's is a package that Zeros runs, not a program a person starts or chooses: `cursor-agent` is something else. */
type InstallableProgram = Exclude<InstallableAgent, "cursor">;
const isProgram = (provider: Provider): provider is InstallableProgram => provider !== "cursor" && isInstallableAgent(provider);

/** The program of an agent Zeros can install: the owner's choice, then the copy Zeros installed, then the account's own. */
async function agentChoice(provider: InstallableProgram, home: string): Promise<{ executable: string; sha256?: string } | undefined> {
  const chosen = (await readHostAgentSettings(home)).executables[provider];
  if (chosen) {
    if (!await trustedExecutable(chosen, bareName(chosen))) throw new Error("Unavailable selection");
    return { executable: chosen };
  }
  const managed = await managedAgent(home, provider);
  if (managed) {
    if (!await trustedExecutable(managed.executable, provider)) throw new Error("Unavailable managed installation");
    return managed;
  }
  const executable = await locate(home, provider);
  return executable ? { executable } : undefined;
}

const bareName = (file: string) => basename(file).replace(/\.exe$/i, "");

async function trustedAgent(provider: InstallableProgram, file: string, searchPath: string) {
  if (!await trustedExecutable(file, bareName(file))) return false;
  const launch = await resolveAgentLaunch(provider, file, searchPath.split(windows ? ";" : ":").filter(Boolean));
  return typeof launch !== "string";
}

/** Whether this host runs that version. OpenCode's commands are known for the versions Zeros installs alone. */
const accepts = (provider: InstallableProgram, version: string | null) => version !== null &&
  (provider === "opencode" ? knowsOpenCode(version) : compareVersions(version, HOST_AGENT_MINIMUM_VERSIONS[provider]) >= 0);

/** The version the program itself gives, run in an empty folder with nothing of this shell's environment. */
async function versionOf(provider: InstallableProgram, executable: string, home: string): Promise<string | null> {
  const scratch = createPrivateDirectory("agent-version-");
  try {
    const paths = windows ? windowsProviderEnvironment(home, scratch, process.env.SystemRoot) : { PATH: programPath() };
    if (!paths || !await trustedAgent(provider, executable, paths.PATH)) return null;
    const { stdout } = await promisify(execFile)(executable, ["--version"], { cwd: scratch, encoding: "utf8", timeout: 8000, maxBuffer: 4096, windowsHide: true,
      env: { ...paths, HOME: home, TMPDIR: scratch, CODEX_HOME: scratch, CLAUDE_CONFIG_DIR: scratch, LANG: "C", DISABLE_UPDATES: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1" } });
    return parseAgentVersion(stdout);
  } catch { return null; } finally { await rm(scratch, { recursive: true, force: true, maxRetries: 4 }); }
}
const programPath = () => {
  const nodeDir = dirname(process.execPath);
  return (basename(process.execPath) === "node" && !nodeDir.includes(":") ? nodeDir + ":" : "") + "/usr/bin:/bin";
};

/** Refuses a new program that no longer reads the sign-in the one before it could. */
async function keepsSignIn(provider: InstallableProgram, home: string): Promise<(executable: string, release: AgentRelease) => Promise<boolean>> {
  const signedIn = async (executable: string, version: string) => ["signed-in", "configured"].includes((await discoverHostCliLogin(
    { executable, home, homes: hostProviderHomes(), ...(provider === "opencode" ? { provider, version } : { provider }) })).status);
  // A copy that is no longer what Zeros installed is never run, not even to ask it.
  const before = await agentChoice(provider, home).then(found => {
    if (found?.sha256) verifiedExecutable({ executable: found.executable, sha256: found.sha256 })();
    return found;
  }).catch(() => undefined);
  const version = before && await versionOf(provider, before.executable, home);
  const was = !!before && !!version && await signedIn(before.executable, version);
  return async (executable, release) => !was || await signedIn(executable, release.version);
}

/** What `zeros agents install` and the app do alike. An explicit choice is the owner's and is never replaced. */
export async function installHostAgent(provider: InstallableAgent, options: Pick<InstallOptions, "home" | "signal" | "progress" | "settled">) {
  if (provider === "claude") await fetchClaudeLibrary(options);
  return installAgent(provider, { ...options,
    // Cursor's sign-in is read by Zeros itself, whichever version is installed.
    check: isProgram(provider) ? await keepsSignIn(provider, options.home) : undefined, running: runningPrograms });
}

const FAILURES: Record<InstallFailure, string> = {
  cancelled: "Cancelled.", "no-space": "There is not enough space on this computer.", "download-failed": "The download failed. Check the network and try again.",
  "not-started": "The new version did not start here. What was installed before stays.", failed: "It could not be installed. Check the host permissions and platform.",
};

async function install(provider: InstallableAgent, io: IO) {
  const { name } = AGENT_PROVIDERS[provider], signIn = isProgram(provider) ? ` Run zeros agents login ${provider} to sign in.` : " Sign in from Zeros.";
  const chosen = isProgram(provider) && !!(await readHostAgentSettings(io.home)).executables[provider];
  if (isProgram(provider) && (chosen || !await managedAgent(io.home, provider))) {
    const own = await agentChoice(provider, io.home).catch(() => undefined), version = own ? await versionOf(provider, own.executable, io.home) : null;
    if (accepts(provider, version)) {
      try { if (provider === "claude") await fetchClaudeLibrary({ home: io.home }); } catch (error) {
        io.out(new ClaudeLibraryError(error).message);
        return 1;
      }
      io.out(`${name} ${version} already available.${signIn}`);
      return 0;
    }
    if (chosen) { io.out(`The ${name} chosen with zeros agents use can't run here. Choose another, or clear it with zeros agents use ${provider} --clear.`); return 1; }
  }
  try {
    const { release, replaced } = await installHostAgent(provider, { home: io.home });
    io.out(`${name} ${release.version} ${replaced ? `installed. ${replaced} was in use before.` : "installed."}${signIn}`);
    return 0;
  } catch (error) {
    io.out(FAILURES[error instanceof AgentInstallError ? error.failure : "failed"]);
    return 1;
  }
}

async function inventory(home: string) {
  return Promise.all(providers.options.map(async provider => ({
    provider, installed: !!await (isProgram(provider) ? agentChoice(provider, home).catch(() => undefined)
      : provider === "cursor" && await managedAgent(home, provider) || locate(home, commands[provider][0])),
  })));
}

/** The agents whose program is here, wherever it came from. */
export const agentsFound = async (home: string): Promise<string[]> => (await inventory(home)).filter(row => row.installed).map(row => row.provider);

export async function hostDoctor(args: readonly string[], io = stdio()) {
  if (args.length && (args.length !== 1 || args[0] !== "--json")) {
    io.out("Usage: zeros host doctor [--json]");
    return 2;
  }
  const report = { platform: process.platform, arch: process.arch, node: process.versions.node,
    git: !!await locate(io.home,"git"), agents: await inventory(io.home), productionAdmission: false,
    ...(process.platform === "linux" && { spaces: await spacesProblems(DEFAULT_BUBBLEWRAP) }) };
  io.out(args.length ? JSON.stringify(report) : [
    `${report.platform} ${report.arch} · Node ${report.node}`,
    report.git ? "Git found" : "Git unavailable in standard locations",
    ...report.agents.map(a => a.provider + (a.installed ? " CLI found" : " CLI unavailable")),
    ...(report.spaces?.length === 0 ? ["This computer can keep a space for people you set to Isolated."] : report.spaces?.map(({ text }) => text) ?? []),
    "Production admission disabled",
  ].join("\n"));
  return 0;
}

async function providerCommand(provider: Provider, login: boolean, io: IO) {
  // Chats use the sign-in of Cursor's SDK, which Zeros reads itself. The Cursor CLI has one of its own.
  if (provider === "cursor" && !login) {
    const status = await cursorSdkLoginStatus(io.home);
    io.out("cursor " + status);
    return status === "unverified" ? 1 : 0;
  }
  const [name, ...own] = commands[provider];
  const args = [...own, ...(provider === "antigravity" ? ["--gemini-dir", antigravityHostFolder(io.home)] : [])];
  const choice = isProgram(provider) ? await agentChoice(provider, io.home).catch(() => undefined) : undefined;
  const executable = isProgram(provider) ? choice?.executable : await locate(io.home, name);
  if (!executable) { io.out(provider === "cursor" ? "Sign in to Cursor from Zeros." : provider + " CLI unavailable in standard locations"); return 1; }
  if (provider === "antigravity" && windows) { io.out("Antigravity isn't available on this computer."); return 1; }
  const scratch = createPrivateDirectory("agent-cli-");
  try {
    const paths = windows ? windowsProviderEnvironment(io.home, scratch, process.env.SystemRoot) : { PATH: programPath() };
    if (!paths) return 1;
    if (isProgram(provider) && !await trustedAgent(provider, executable, paths.PATH)) return 1;
    if (windows && choice?.sha256) await inspectWindowsManagedFile(dirname(hostAgentSettingsFile(io.home)), executable);
    const recheck = choice?.sha256 ? verifiedExecutable({ executable, sha256: choice.sha256 }) : undefined;
    recheck?.();
    const homes = provider === "opencode" ? hostProviderHomes() : undefined;
    const env = { ...paths, ...homes, HOME: io.home, TMPDIR: scratch, TERM: "xterm-256color", LANG: "C",
      ...(provider === "antigravity" && { AGY_CLI_DISABLE_AUTO_UPDATE: "true", ...antigravityHostKeyStore() }),
      // The copy Zeros installed stays the version it checked.
      ...(choice?.sha256 && { DISABLE_UPDATES: "1" }),
      OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1" };
    let version = "";
    if (provider === "opencode" || provider === "antigravity") {
      const { stdout } = await promisify(execFile)(executable, ["--version"], {
        cwd: scratch, env, encoding: "utf8", timeout: 8000, maxBuffer: 4096, windowsHide: true,
      });
      version = provider === "opencode" ? openCodeHostRuntime.parseVersion?.(stdout) ?? "" : /(?:^|\s)v?(\d+\.\d+\.\d+)(?:$|\s)/.exec(stdout.trim())?.[1] ?? "";
      if (provider === "opencode" ? !knowsOpenCode(version) : !version || compareVersions(version, HOST_AGENT_MINIMUM_VERSIONS.antigravity) < 0)
        throw new Error("Unsupported CLI");
    }
    recheck?.();
    // Of Cursor only the login comes this far.
    if (login || provider === "cursor") {
      // A Mac keeps one sign-in for the whole account: a new one would replace the person's own.
      const saved = provider === "antigravity" && process.platform === "darwin" ? await antigravityLoginStatus(io.home) : "not-configured";
      if (saved !== "not-configured") {
        io.out(saved === "configured" ? "This Mac is already signed in to Antigravity, and Zeros uses that sign-in." : "Zeros can't tell whether this Mac is signed in to Antigravity. Sign in with agy.");
        return saved === "configured" ? 0 : 1;
      }
      if (provider === "cursor") io.out("This signs in to Cursor CLI only. The Zeros SDK connection is separate.");
      return await new Promise<number>(resolve => {
        const child = spawn(executable, args, { cwd: scratch, env, stdio: "inherit", shell: false });
        child.once("error", () => resolve(1));
        child.once("exit", code => resolve(code === 0 ? 0 : 1));
      });
    }
    const target = { executable, home: io.home, homes };
    const status = provider === "antigravity" ? await antigravityLoginStatus(io.home)
      : (await discoverHostCliLogin(provider === "opencode" ? { ...target, provider, version } : { ...target, provider })).status;
    io.out(provider + " " + status);
    return ["unverified","unavailable"].includes(status) ? 1 : 0;
  } catch (error) {
    if (!isProgram(provider)) throw error;
    io.out(`${AGENT_PROVIDERS[provider].name} could not be verified. Check the selected CLI and the managed installation.`);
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
  if (command === "install" && name && isInstallableAgent(name) && args.length === 2) return install(name, io);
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
