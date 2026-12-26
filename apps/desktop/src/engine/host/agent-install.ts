import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, statfs, unlink } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { acquireExclusiveLock, LockBusyError, ownerAlive } from "../../../../../scripts/exclusive-file-lock.mjs";
import { agentReleases, claudeLibraries, githubCliReleases, installedCursorRipgrep, type AgentDownload, type AgentRelease, type InstallableAgent, type InstalledPart } from "./agent-releases";
import { hostAgentSettingsFile } from "./agent-settings";
import { renameReadOnlyFolder } from "../agents/rename-folder";
import { renamePatiently } from "./move-folder";
import { filesDigest, type HostAgentFiles } from "./installed-files";
import { trustedExecutable, trustedPath } from "./trusted-executable";
import { prepareWindowsManagedFolder, windowsTar } from "./windows-managed-runtime";

/** Why an agent isn't there afterwards. `not-started`: the new program didn't run, or could no longer read the sign-in. */
export type InstallFailure = "cancelled" | "no-space" | "download-failed" | "not-started" | "failed";
export class AgentInstallError extends Error {
  constructor(readonly failure: InstallFailure) { super(`The agent was not installed (${failure}).`); }
}

const windows = process.platform === "win32";
/** A download that sends nothing for this long is given up. How long it takes in total doesn't matter. */
const SILENT_MS = 60_000;
/** Kept free beside what the download and the program need. */
const SPARE_BYTES = 64 * 1024 * 1024;
const SCRATCH = ".install-";
const run = promisify(execFile);
/** The disk is full, or what this account may use of it. */
const noRoom = (error: unknown) => ["ENOSPC", "EDQUOT"].includes((error as NodeJS.ErrnoException).code ?? "");

export interface InstallOptions {
  home: string;
  signal?: AbortSignal;
  /** Whole percents of the download. Null while there is nothing to count. */
  progress?(percent: number | null): void;
  /** Whether the program at `executable` may take over, once it ran and gave its version. */
  check?(executable: string, release: AgentRelease): Promise<boolean>;
  /** Waited for right before the new copy takes its place. */
  settled?(): Promise<void>;
  /** The programs that run on this computer now, by path. One in use keeps its folder. */
  running?(): Promise<readonly string[]>;
  releases?: readonly AgentRelease[];
  silentMs?: number;
  freeBytes?(folder: string): Promise<number>;
}

const releasesOf = (part: InstalledPart) => part === "claude-library" ? claudeLibraries : part === "gh" ? githubCliReleases() : agentReleases(part);
const runtimes = (home: string) => join(dirname(hostAgentSettingsFile(home)), "agent-runtimes");
/** One folder per version, as earlier versions of Zeros made them: one that went back finds its own again. */
export const agentFolder = (home: string, provider: InstalledPart, release: AgentRelease) => join(runtimes(home), provider, release.version, release.system);
export const agentExecutable = (home: string, provider: InstalledPart, release: AgentRelease) => join(agentFolder(home, provider, release), ...release.executable.split("/"));

/** Zeros' own copies on this computer, the newest first. Whether one is still what was installed is checked before each use. */
export async function installedReleases(home: string, provider: InstalledPart, releases = releasesOf(provider)): Promise<AgentRelease[]> {
  const there = await Promise.all(releases.map(release => lstat(agentExecutable(home, provider, release)).then(info => info.isFile(), () => false)));
  return releases.filter((_, index) => there[index]);
}

/** The copy of Zeros' own that this host uses: the newest whose folder is there, whatever became of its content. */
export async function managedAgent(home: string, provider: InstallableAgent): Promise<{ executable: string; sha256: string; files?: HostAgentFiles; release: AgentRelease } | undefined> {
  for (const release of agentReleases(provider)) {
    const there = await lstat(agentFolder(home, provider, release)).then(() => true, (error: NodeJS.ErrnoException) => error.code !== "ENOENT");
    if (there) return { executable: agentExecutable(home, provider, release), sha256: release.executableSha256, release,
      ...(release.filesSha256 && { files: { folder: agentFolder(home, provider, release), sha256: release.filesSha256 } }) };
  }
  return undefined;
}

export async function digestOf(file: string, algorithm = "sha256"): Promise<string | null> {
  const hash = createHash(algorithm);
  try { await pipeline(createReadStream(file), hash); } catch { return null; }
  return hash.digest("hex");
}

/** Whether only this account or root can change the program. Cursor's is a file that Node loads, with a search beside it that is started. */
export async function trustedAgentFile(executable: string, provider: InstalledPart): Promise<boolean> {
  if (provider === "claude-library") return trustedPath(executable).catch(() => false);
  return provider === "cursor" ? await trustedPath(executable).catch(() => false) && await trustedExecutable(installedCursorRipgrep(executable), "rg")
    : trustedExecutable(executable, provider);
}

/** Whether `folder` holds exactly what the release names. */
async function isRelease(folder: string, release: AgentRelease): Promise<boolean> {
  return await digestOf(join(folder, ...release.executable.split("/"))) === release.executableSha256 &&
    (!release.filesSha256 || filesDigest(folder) === release.filesSha256);
}

/** Installs the newest version Zeros has, or replaces a damaged copy of it. What was there stays until the new one runs. */
export async function installAgent(provider: InstalledPart, options: InstallOptions): Promise<{ release: AgentRelease; replaced: string | null }> {
  const { home, signal, releases = releasesOf(provider) } = options, release = releases[0];
  if (!release) throw new AgentInstallError("failed");
  const root = agentFolder(home, provider, release), executable = agentExecutable(home, provider, release);
  let unlock: (() => void) | undefined;
  try {
    await prepareFolder(home, dirname(root));
    unlock = await turn(join(runtimes(home), `${provider}.lock`), signal);
    const before = (await installedReleases(home, provider, releases)).find(({ version }) => version !== release.version)?.version ?? null;
    const whole = await trustedAgentFile(executable, provider) && await isRelease(root, release);
    if (!whole) await place(provider, release, root, options);
    await removeOthers(provider, releases, options);
    return { release, replaced: before };
  } catch (error) {
    if (signal?.aborted) throw new AgentInstallError("cancelled");
    if (error instanceof AgentInstallError) throw error;
    throw new AgentInstallError(noRoom(error) ? "no-space" : "failed");
  } finally {
    options.progress?.(null);
    unlock?.();
  }
}

/** Waits for as long as another installation of this agent lives. */
async function turn(file: string, signal?: AbortSignal): Promise<() => void> {
  for (;;) {
    signal?.throwIfAborted();
    try {
      // A process number alone outlives a restart; `ownerAlive` also checks the run it names.
      return acquireExclusiveLock({ file, classify: ({ owner }) => owner && ownerAlive(owner) ? "live" : "stale" });
    } catch (error) { if (!(error instanceof LockBusyError)) throw error; }
    await sleep(100, undefined, { signal });
  }
}

/** Every folder from the home down is this account's alone. */
async function prepareFolder(home: string, target: string): Promise<void> {
  if (!await trustedPath(home)) throw new Error("Invalid home");
  if (windows) return prepareWindowsManagedFolder(dirname(hostAgentSettingsFile(home)), target);
  let folder = home;
  for (const part of relative(home, target).split(sep)) {
    folder = join(folder, part);
    await mkdir(folder, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
    const info = await lstat(folder);
    if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o022)) throw new Error("Unsafe folder");
  }
}

async function place(provider: InstalledPart, release: AgentRelease, root: string, options: InstallOptions): Promise<void> {
  const parent = dirname(root);
  // Only the holder of the lock works here, so any other scratch folder was left by a run that was killed.
  for (const name of await readdir(parent)) if (name.startsWith(SCRATCH)) await discard(join(parent, name));
  const free = async () => options.freeBytes ? options.freeBytes(parent) : statfs(parent).then(({ bavail, bsize }) => bavail * bsize);
  const downloads = [release, ...release.also ?? []], bytes = downloads.reduce((sum, one) => sum + one.bytes, 0);
  if (await free() < bytes + release.unpackedBytes + SPARE_BYTES) throw new AgentInstallError("no-space");
  // Renamed as a whole at the end. A folder made read-only can still be renamed inside the same parent.
  const stage = await mkdtemp(join(parent, SCRATCH)), executable = join(stage, ...release.executable.split("/"));
  try {
    let before = 0;
    for (const one of downloads) {
      const download = join(stage, one.members || one.npm ? ".download" : release.executable);
      await fetchTo(download, one, release.hosts, { ...options, progress: percent => options.progress?.(percent === null ? null : Math.floor((before + one.bytes * percent / 100) / bytes * 100)) });
      before += one.bytes;
      if (one === downloads.at(-1)) options.progress?.(null);
      if (one.members || one.npm) {
        await unpack(download, stage, one, options.signal);
        await unlink(download);
      }
    }
    if (!await isRelease(stage, release)) throw new AgentInstallError("download-failed");
    if (process.platform === "darwin" && release.macosTeamId) await signedBy(executable, release.macosTeamId);
    if (!windows) await readOnly(stage, !!release.filesSha256);
    if (!await starts(provider, executable, release, parent, options.signal) || !await (options.check?.(executable, release) ?? true)) throw new AgentInstallError("not-started");
    await options.settled?.();
    options.signal?.throwIfAborted();
    const damaged = await lstat(root).then(() => join(parent, SCRATCH + randomUUID()), () => null);
    const move = async (from: string, to: string) => windows ? renamePatiently(from, to) : renameReadOnlyFolder(from, to);
    if (damaged) await move(root, damaged);
    await move(stage, root);
    if (damaged) await discard(damaged);
  } catch (error) {
    // Neither `tar` nor a program that can't write says that somebody else filled the disk meanwhile.
    if ((!(error instanceof AgentInstallError) || error.failure === "not-started") && await free() < SPARE_BYTES) throw new AgentInstallError("no-space");
    throw error;
  } finally { await discard(stage); }
}

async function fetchTo(file: string, release: AgentDownload, hosts: readonly string[], { signal, progress, silentMs = SILENT_MS }: InstallOptions): Promise<void> {
  const silent = new AbortController(), either = signal ? AbortSignal.any([signal, silent.signal]) : silent.signal;
  let timer = setTimeout(() => silent.abort(), silentMs);
  const heard = () => { clearTimeout(timer); timer = setTimeout(() => silent.abort(), silentMs); };
  const [algorithm, digest] = release.digest, hash = createHash(algorithm);
  try {
    const response = await followed(release.url, hosts, either);
    heard();
    let bytes = 0, told = -1;
    await pipeline(Readable.fromWeb(response.body as never), async function* (chunks: AsyncIterable<Buffer>) {
      for await (const chunk of chunks) {
        heard();
        bytes += chunk.length;
        if (bytes > release.bytes) throw new AgentInstallError("download-failed");
        hash.update(chunk);
        const percent = Math.floor(bytes / release.bytes * 100);
        if (percent !== told) progress?.(told = percent);
        yield chunk;
      }
    }, createWriteStream(file, { flags: "wx", mode: 0o600 }), { signal: either });
    if (bytes !== release.bytes || hash.digest("hex") !== digest) throw new AgentInstallError("download-failed");
  } catch (error) {
    if (signal?.aborted || error instanceof AgentInstallError || noRoom(error)) throw error;
    throw new AgentInstallError("download-failed");
  } finally { clearTimeout(timer); }
}

/** A redirect leads only to addresses the maker itself uses. */
async function followed(address: string, hosts: readonly string[], signal: AbortSignal): Promise<Response> {
  for (let url = new URL(address), hops = 0; hops < 6; hops++) {
    if (url.protocol !== "https:" || !hosts.includes(url.hostname) || url.username || url.port) break;
    const response = await fetch(url.href, { signal, redirect: "manual" });
    const next = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
    if (!next) {
      if (response.ok && response.body) return response;
      await response.body?.cancel().catch(() => undefined);
      break;
    }
    await response.body?.cancel().catch(() => undefined);
    url = new URL(next, url);
  }
  throw new AgentInstallError("download-failed");
}

/** Only the members named here, from an archive whose digest was already checked. */
async function unpack(archive: string, stage: string, { members, npm }: AgentDownload, signal?: AbortSignal): Promise<void> {
  const { tar, env } = windows ? windowsTar() : { tar: "/usr/bin/tar", env: { PATH: "/usr/bin:/bin" } }, folder = npm ? join(stage, ...npm.into.split("/")) : stage;
  const call = (args: string[]) => run(tar, args, { cwd: stage, env, signal, killSignal: "SIGKILL", windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
  if (npm) {
    // npm puts everything into one folder of its own, which is taken off again.
    members = (await call(["-tzf", archive])).stdout.split(/\r?\n/).filter(name => name.startsWith("package/") && npm.files.test(name.slice("package/".length)));
    await mkdir(folder, { recursive: true, mode: 0o700 });
  }
  if (!members?.length) throw new AgentInstallError("download-failed");
  await call(["-xzf", archive, "-C", folder, ...(windows ? [] : ["--no-same-owner"]), ...(npm ? ["--strip-components=1"] : []), ...members]);
  for (const member of members) {
    const file = await lstat(join(folder, ...member.split("/").slice(npm ? 1 : 0)));
    if (!file.isFile() || file.nlink !== 1) throw new AgentInstallError("download-failed");
  }
}

async function signedBy(file: string, team: string): Promise<void> {
  if (!/^[A-Z0-9]{10}$/.test(team)) throw new Error("Invalid signing team");
  await run("/usr/bin/codesign", ["--verify", "--strict", "-R", `=anchor apple generic and certificate leaf[subject.OU] = "${team}"`, file])
    .catch(() => { throw new AgentInstallError("download-failed"); });
}

/** `marked`: only what its maker marked can be started. */
async function readOnly(folder: string, marked: boolean): Promise<void> {
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) await readOnly(path, marked);
    else await chmod(path, marked && !((await lstat(path)).mode & 0o100) ? 0o444 : 0o555);
  }
  await chmod(folder, 0o555);
}

/** Cursor is a package for Node: it has to load, and says its version in its own file. */
const CURSOR_VERSION = `if (typeof require(process.argv[1]).Agent.create === "function") console.log(require(require("node:path").join(process.argv[1], "../../../package.json")).version)`;

/** Claude's library is a module for Node: the same for it. */
const LIBRARY_VERSION = `import { readFileSync } from "node:fs"; import { dirname, join } from "node:path"; import { pathToFileURL } from "node:url";
const file = process.argv[1]; if (typeof (await import(pathToFileURL(file))).query === "function") console.log(JSON.parse(readFileSync(join(dirname(file), "package.json"), "utf8")).version)`;

/**
 * Its own version check, with nothing of this host's environment, no login and no update of itself. What it writes on the way
 * goes into a folder that is removed. A virus scanner can read all of it before it starts.
 */
async function starts(provider: InstalledPart, executable: string, { version }: AgentRelease, parent: string, signal?: AbortSignal): Promise<boolean> {
  const own = await mkdtemp(join(parent, SCRATCH));
  // Codex and Claude Code ask Windows for the real profile unless their own folder is named.
  const folders = Object.fromEntries(["HOME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "TMPDIR", "TEMP", "TMP", "CODEX_HOME", "CLAUDE_CONFIG_DIR"].map(name => [name, own]));
  const env = { ...folders, ...(windows ? { SystemRoot: process.env.SystemRoot ?? "" } : { PATH: "/usr/bin:/bin" }), DISABLE_UPDATES: "1", GH_TELEMETRY: "false", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1" };
  const [program, ...args] = provider === "claude-library" ? [process.execPath, "--no-global-search-paths", "--input-type=module", "-e", LIBRARY_VERSION, executable] : provider === "cursor" ? [process.execPath, "--no-global-search-paths", "-e", CURSOR_VERSION, executable] : [executable, "--version"];
  const said = await run(program!, args, { cwd: dirname(executable), env, signal, timeout: 60_000, killSignal: "SIGKILL", maxBuffer: 32_768, windowsHide: true })
    .then(({ stdout }) => stdout, () => "");
  await discard(own).catch(() => undefined);
  return said.split(/\s+/).some(word => word.replace(/^v/, "") === version);
}

/** At most the version in use before this one is kept beside it. */
async function removeOthers(provider: InstalledPart, releases: readonly AgentRelease[], { home, running }: InstallOptions): Promise<void> {
  const parent = join(runtimes(home), provider), kept = new Set((await installedReleases(home, provider, releases)).slice(0, 2).map(({ version }) => version));
  const others = (await readdir(parent)).filter(name => !kept.has(name));
  if (!others.length) return;
  // Claude Code reads its own program while it works. Without knowing what runs, everything stays.
  const inUse = await running?.().catch(() => null);
  if (!inUse) return;
  for (const name of others) if (!inUse.some(program => program.startsWith(join(parent, name) + sep))) await discard(join(parent, name)).catch(() => undefined);
}

async function discard(folder: string): Promise<void> {
  const info = await lstat(folder).catch(() => null);
  if (!info) return;
  if (!windows && info.isDirectory()) await writable(folder);
  await rm(folder, { recursive: true, force: true, maxRetries: 3 });
}
async function writable(folder: string): Promise<void> {
  await chmod(folder, 0o700);
  for (const entry of await readdir(folder, { withFileTypes: true })) if (entry.isDirectory()) await writable(join(folder, entry.name));
}

/** The programs running on this computer, by path, for {@link InstallOptions.running}. */
export async function runningPrograms(): Promise<string[]> {
  if (process.platform === "linux") {
    const { readlink } = await import("node:fs/promises");
    const found = await Promise.all((await readdir("/proc")).filter(name => /^\d+$/.test(name)).map(pid => readlink(`/proc/${pid}/exe`).catch(() => "")));
    return found.filter(Boolean).map(path => path.replace(/ \(deleted\)$/, ""));
  }
  if (process.platform === "darwin") return (await run("/bin/ps", ["-axo", "comm="], { maxBuffer: 4 * 1024 * 1024 })).stdout.split("\n").map(line => line.trim()).filter(line => line.startsWith("/"));
  // Windows itself refuses to delete a program that runs.
  return [];
}
