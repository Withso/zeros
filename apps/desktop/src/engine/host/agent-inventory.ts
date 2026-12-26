import { createPrivateDirectory } from "../env/private-directory";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import {
  REMOTE_AGENT_PROVIDERS, RemoteAgentsListResultSchema, RemoteAgentVersionSchema,
  type RemoteAgentProvider, type RemoteAgentRow, type RemoteAgentSignIn, type RemoteAgentSignInOutcome, type RemoteAgentsList,
} from "@zeros/protocol/remote-agents";
import { OPEN_CODE_MINIMUM_VERSION } from "@zeros/protocol/opencode-providers";
import { ANTIGRAVITY_HOST_MINIMUM_VERSION, antigravityRuntime } from "../agents/adapters/antigravity/runtime";
import { acpRuntimeLocation } from "../agents/adapters/acp/runtime";
import { openCodeRuntime } from "../agents/adapters/opencode/runtime";
import { cliVersionIn, compareVersions } from "../agents/probes";
import { internalHostCursorFiles, internalHostRuntimeFile } from "../../../../../scripts/internal-host-runtimes.mjs";
import { getLoginShellPath } from "../agents/adapters/shared/login-shell-path";
import { hostSessionPath } from "../agents/host-policy";
import { sanitizeProbedPath } from "../env/launcher-env";
import { managedAgent, trustedAgentFile } from "./agent-install";
import { agentReleases, isInstallableAgent, knowsOpenCode } from "./agent-releases";
import { searchExecutable, standardExecutableDirs, trustedExecutable } from "./agent-cli";
import { resolveAgentLaunch, windowsNpmShimTarget, type AgentLaunch } from "./agent-launch";
import { hostAgentRulesVersion, hostAgentSettingsFile, readForbiddenAgents, readHostAgentSettings, type HostAgentSettings } from "./agent-settings";
import { antigravityLoginStatus, cursorSdkLoginStatus, discoverHostCliLogin } from "./host-cli-login";
import { filesDigest, type HostAgentFiles } from "./installed-files";
import { hostProviderHomes } from "./provider-homes";
import type { HostRepositories } from "./repositories";
import { isHostSessionProvider } from "./operation-params";
import { inspectWindowsManagedFile } from "./windows-managed-runtime";
import { windowsProviderEnvironment } from "./windows-provider-env";

type Provider = RemoteAgentProvider;
type Source = "override" | "packaged" | "managed" | "installed";

/**
 * The oldest CLI each Local adapter accepts (the agent registry's `minCliVersion` and ACP runtime minimums). For Claude
 * Code the first that knows `auth status --json`: without it a host can't tell whether it is signed in. For Antigravity
 * the first the host's own limits were tried with.
 */
export const HOST_AGENT_MINIMUM_VERSIONS = Object.freeze({
  claude: "2.1.40", codex: "0.131.0", opencode: OPEN_CODE_MINIMUM_VERSION, antigravity: ANTIGRAVITY_HOST_MINIMUM_VERSION,
});

/** The CLI each provider installs in the host account. Cursor's runs only its own sign-in; sessions use its SDK. */
const CLI_NAMES: Record<Provider, string> = {
  claude: "claude", codex: "codex", cursor: "cursor-agent", opencode: "opencode", antigravity: "agy",
};
const MANAGED = { opencode: { id: "opencode", runtime: openCodeRuntime }, antigravity: { id: "antigravity", runtime: antigravityRuntime } };

/** How long a list is answered from cache, and how often a refresh may check again. One that couldn't check an agent counts no longer than that. */
export const AGENT_INVENTORY_TTL_MS = 5 * 60_000;
export const AGENT_INVENTORY_REFRESH_MS = 30_000;
const PROBE_TIMEOUT_MS = 8_000;
const MAX_RUNTIME_BYTES = 1024n * 1024n * 1024n;

export type HostAgentPolicy = { allowed?: Partial<Record<Provider, boolean>> };

/** What a session would start, for the host only: never sent to a controller. */
export type HostAgentRuntime = {
  provider: Provider; source: Source; executable: string; sha256: string; version: string | null;
  /** The interpreter a script runs under, pinned with it. */
  interpreter?: { executable: string; sha256: string };
  /** For one that is many files, all of them. */
  files?: HostAgentFiles;
  /** For a managed Windows runtime, the host folder whose private storage must still hold it when it starts. */
  windowsStore?: string;
};

/** What a sign-in runs, for the host only: the pinned runtime, the PATH a session gets, and where its logins are kept. */
export type HostSignInTarget = { runtime: HostAgentRuntime; path: string; homes: Record<string, string> };

export type HostAgentInventoryOptions = {
  /** The host account's home folder, which holds every provider login. */
  home: string;
  /** Where a session's providers keep their logins. Default: as the session launch resolves them. HOME is always `home`. */
  homes?: () => Record<string, string>;
  now?: () => number;
  /** Runtimes this host package ships, as absolute paths. */
  packaged?: Partial<Record<Provider, string>>;
  /** The pinned download in the host profile, for providers the Local engine manages. */
  managed?: (provider: Provider) => string | undefined;
  policy?: () => HostAgentPolicy | Promise<HostAgentPolicy>;
  /** Differs once the policy does, which a command at this computer can change at any time. */
  policyVersion?: () => string;
  /** Folders no PATH entry searched may be inside: the host profile and approved repositories. */
  privateRoots?: () => readonly string[];
  /** The PATH a session gets, searched after the standard folders. Default: the host account's login-shell PATH, filtered. */
  searchPath?: () => Promise<string>;
  settings?: () => Promise<HostAgentSettings>;
  /** The host log. Lines name only a provider and a source. */
  log?: (line: string) => void;
  platform?: NodeJS.Platform;
  search?: (name: string, dirs: readonly string[]) => Promise<{ filename: string | null; untrusted: boolean }>;
  trusted?: (filename: string, name: string) => Promise<boolean>;
  version?: (provider: Provider, executable: string) => Promise<string | null>;
  signIn?: (provider: Provider, executable: string, version: string | null) => Promise<RemoteAgentSignIn>;
  windowsStorage?: (base: string, file: string) => Promise<void>;
};

type Pin = { identity: string; sha256: string; interpreterSha256?: string; version: string | null };
/** One file as last seen: pinned, changed since its pin and not trusted, refused before any pin, or absent (null). */
type Observed =
  | { pin: Omit<Pin, "identity">; launch: AgentLaunch; changed: false; repinned: boolean }
  | { changed: true }
  | { refused: "untrusted-location" | "not-installed" }
  | null;
const usable = (observed: Observed): observed is Extract<Observed, { pin: unknown }> => !!observed && "pin" in observed;

function defaultManaged(provider: Provider) {
  if (provider !== "opencode" && provider !== "antigravity") return undefined;
  try { return acpRuntimeLocation(MANAGED[provider]).executable; } catch { return undefined; }
}

/** The Local probe's version match, kept only when it fits the wire format. */
export function parseAgentVersion(stdout: string): string | null {
  const match = cliVersionIn(stdout.trim());
  return match && RemoteAgentVersionSchema.safeParse(match).success ? match : null;
}

/** The PATH detection runs under: a session's, or the system folders when there is none. */
function probePath(searchPath: string) {
  const nodeDir = dirname(process.execPath);
  return searchPath || (basename(process.execPath) === "node" && !nodeDir.includes(":") ? nodeDir + ":" : "") + "/usr/bin:/bin";
}

/** `--version` from a private scratch folder with no inherited environment or provider keys. */
async function probeVersion(home: string, executable: string, searchPath: string): Promise<string | null> {
  const scratch = createPrivateDirectory("agent-version-");
  try {
    const paths = process.platform === "win32" ? windowsProviderEnvironment(home, scratch, process.env.SystemRoot)
      : { PATH: probePath(searchPath) };
    if (!paths) return null;
    const { stdout } = await promisify(execFile)(executable, ["--version"], {
      cwd: scratch, encoding: "utf8", timeout: PROBE_TIMEOUT_MS, maxBuffer: 4096, windowsHide: true, killSignal: "SIGKILL",
      // On Windows Codex and Claude Code find the real profile unless their own folder is named, and Codex writes there.
      env: { ...paths, HOME: home, TMPDIR: scratch, CODEX_HOME: scratch, CLAUDE_CONFIG_DIR: scratch, LANG: "C", AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1" },
    });
    return parseAgentVersion(stdout);
  } catch {
    return null;
  } finally {
    await rm(scratch, { recursive: true, force: true, maxRetries: 4 });
  }
}

async function identityOf(filename: string) {
  const info = await lstat(filename, { bigint: true });
  if (!info.isFile() || info.size > MAX_RUNTIME_BYTES) return null;
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.uid, info.mode].join(":");
}

async function digest(filename: string) {
  const file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk as Buffer);
    return hash.digest("hex");
  } finally { await file.close(); }
}

function signInStatus(provider: Provider, home: string, searchPath: string, homes: Record<string, string>) {
  return async (_: Provider, executable: string, version: string | null): Promise<RemoteAgentSignIn> => {
    if (provider === "cursor") return cursorSdkLoginStatus(home);
    if (provider === "antigravity") return antigravityLoginStatus(home);
    const path = probePath(searchPath);
    if (provider === "claude" || provider === "codex") return (await discoverHostCliLogin({ provider, executable, home, path, homes })).status;
    if (!version) return "unverified";
    const { status } = await discoverHostCliLogin({ provider, executable, home, version, path, homes });
    // An older OpenCode has no status command the host may run.
    return status === "unavailable" ? "unverified" : status;
  };
}

/** Zeros' own copy of Cursor: every file of it as released, and only for this account or root to change. */
async function installedCursor({ executable, sha256, files, release }: NonNullable<Awaited<ReturnType<typeof managedAgent>>>): Promise<Observed> {
  const whole = await trustedAgentFile(executable, "cursor") && !!files && filesDigest(files.folder) === files.sha256;
  return whole ? { pin: { sha256, version: release.version }, launch: { executable }, changed: false, repinned: false } : { changed: true };
}

const bareName = (filename: string) => basename(filename).replace(/\.exe$/i, "");

/**
 * The agents this host can run for a controller. A CLI the host owner chose
 * with `zeros agents use` comes first and alone. Next comes the copy Zeros
 * installed for this account, then packaged and profile runtimes, then
 * standard folders and the session PATH. The PATH excludes relative entries
 * and folders inside the host profile or a repository.
 * A script is pinned with the interpreter it runs under; an npm Codex wrapper
 * is replaced by its native binary; a Windows npm shim is never run.
 *
 * A copy Zeros installed must keep its release's digest. Other
 * runtimes are pinned by SHA-256 when first seen and hashed again only
 * when their files change. A change at the same path is pinned again only when
 * the file is still the host account's or root's, nothing else can write it
 * or its folders, and it still reports a version; otherwise the provider is
 * `changed` until the file there passes those checks. A CLI found only where
 * others could change it is `untrusted-location`. Rows never carry a path,
 * digest or account.
 */
export class HostAgentInventory {
  private readonly pins = new Map<string, Pin>();
  private readonly repinnedAt = new Map<Provider, number>();
  private readonly untrusted = new Set<Provider>();
  private readonly installedAt = new Map<Provider, string>();
  private runtimes = new Map<Provider, HostAgentRuntime>();
  /** Providers whose runtime is pinned, trusted, supported and allowed, signed in or not. */
  private signable = new Set<Provider>();
  private cached: RemoteAgentsList | null = null;
  /** Told after {@link invalidate}. What this finds out by itself isn't told: whoever hears it looks again. */
  changed?: () => void;
  /** Set after a sign-in: the next list checks again. */
  private stale = false;
  /** The PATH the last check searched, which a sign-in runs with. */
  private searched = "";
  get searchedPath(): string { return this.searched; }
  private checkedHomes?: Record<string, string>;
  private policy: HostAgentPolicy = {};
  private checkedPolicy?: string;
  private readonly lastSignIn = new Map<Provider, { outcome: RemoteAgentSignInOutcome; at: number }>();
  /** The packaged Cursor SDK entry as last hashed, by its file's identity. */
  private cursorPin: { path: string; identity: string; sha256: string } | null = null;
  private inflight: Promise<RemoteAgentsList> | null = null;
  private readonly now: () => number;

  private get windowsStore() {
    return (this.options.platform ?? process.platform) === "win32" ? dirname(hostAgentSettingsFile(this.options.home)) : undefined;
  }

  constructor(private readonly options: HostAgentInventoryOptions) {
    this.now = options.now ?? Date.now;
  }

  /** The current list. `refresh` checks again unless it last did within the refresh interval. */
  async list(params: { refresh?: boolean; forLaunch?: boolean } = {}): Promise<RemoteAgentsList> {
    if (params.forLaunch) {
      // A different provider may finish signing in while this launch waits.
      // Join the replacement check once. Further changes fail closed.
      await this.list({ refresh: params.refresh });
      return this.cached ?? this.list();
    }
    if (this.cached) this.checkCurrent();
    // A check that started before a sign-in changed a login doesn't answer for after it.
    for (let run = this.inflight; run; run = this.inflight) {
      if (!this.stale) return run;
      await run.catch(() => undefined);
      if (this.inflight === run) break;
    }
    const age = this.cached ? this.now() - this.cached.checkedAt : Infinity;
    const again = params.refresh || this.cached?.agents.some(row => row.allowed && row.unavailable.includes("unverified"));
    if (this.cached && !this.stale && age >= 0 && age < (again ? AGENT_INVENTORY_REFRESH_MS : AGENT_INVENTORY_TTL_MS)) return this.cached;
    this.stale = false;
    const run = this.detect().catch(error => {
      this.forget();
      throw error;
    }).finally(() => { if (this.inflight === run) this.inflight = null; });
    this.inflight = run;
    return run;
  }

  /** The runtime a session for `provider` would start, as last pinned, when the provider may start one. */
  runtime(provider: Provider): HostAgentRuntime | undefined {
    this.checkCurrent();
    const row = this.cached?.agents.find(agent => agent.provider === provider);
    return row && row.unavailable.length === 0 ? this.runtimes.get(provider) : undefined;
  }

  /** The agent when no session of it can start now, for as long as the last check counts. */
  lacking(provider: Provider): RemoteAgentRow | undefined {
    this.checkCurrent();
    const { cached } = this;
    if (!cached || this.now() - cached.checkedAt >= AGENT_INVENTORY_TTL_MS || this.runtime(provider)) return undefined;
    return cached.agents.find(agent => agent.provider === provider);
  }

  /**
   * What a sign-in to `provider` would run, as last checked: the runtime a
   * session would start, signed in or not, with the PATH the check searched
   * and the provider homes it read.
   */
  signInTarget(provider: Provider): HostSignInTarget | undefined {
    this.checkCurrent();
    const runtime = this.signable.has(provider) ? this.runtimes.get(provider) : undefined;
    return runtime && { runtime, path: probePath(this.searched), homes: { ...this.checkedHomes } };
  }

  get home(): string {
    return this.options.home;
  }

  /** The owner's own rule, whether or not this host runs the provider's sessions. */
  ownerAllows(provider: Provider): boolean {
    return this.policy.allowed?.[provider] ?? true;
  }

  /** A login, a rule or a program changed: the next list checks every provider again. */
  invalidate(): void {
    this.forget();
    this.changed?.();
  }

  private forget(): void {
    this.stale = true;
    this.cached = null;
    this.checkedHomes = undefined;
    this.runtimes.clear();
    this.signable.clear();
  }

  /** How a sign-in to `provider` ended, reported on its row until the next one. */
  recordSignIn(provider: Provider, outcome: RemoteAgentSignInOutcome): void {
    const lastSignIn = { outcome, at: this.now() };
    this.lastSignIn.set(provider, lastSignIn);
    if (this.cached) this.cached = { ...this.cached, agents: this.cached.agents.map(row => row.provider === provider ? { ...row, lastSignIn } : row) };
  }

  private homes(): Record<string, string> {
    return { ...(this.options.homes ?? hostProviderHomes)(), HOME: this.options.home };
  }

  private checkCurrent(): void {
    if (!this.checkedHomes) return;
    try { if (this.checkedPolicy === this.options.policyVersion?.() && isDeepStrictEqual(this.checkedHomes, this.homes())) return; }
    catch { /* The login location can no longer be verified. */ }
    this.forget();
  }

  private async searchPath() {
    const { options } = this;
    try {
      if (options.searchPath) return await options.searchPath();
      return hostSessionPath(sanitizeProbedPath(await getLoginShellPath()), options.privateRoots?.() ?? []);
    } catch { return ""; }
  }

  private async detect(): Promise<RemoteAgentsList> {
    const checkedAt = this.now();
    const searchPath = await this.searchPath();
    // Keep paths and launch authority private to this probe until every
    // login has settled. Never pair a new binary with a previous login.
    const runtimes = new Map<Provider, HostAgentRuntime>();
    const signable = new Set<Provider>();
    let settings: HostAgentSettings | null;
    try { settings = await (this.options.settings ?? (() => readHostAgentSettings(this.options.home)))(); } catch {
      settings = null;
      this.options.log?.("Host agent settings are not private or not readable; no provider can start until they are fixed");
    }
    const policyVersion = this.options.policyVersion?.();
    let policy: HostAgentPolicy;
    try { policy = await this.options.policy?.() ?? {}; } catch (error) {
      this.options.log?.("Host agent rules are not private or not readable; no provider can start until they are fixed");
      throw error;
    }
    const homes = this.homes();
    const results = await Promise.allSettled(REMOTE_AGENT_PROVIDERS.map(provider =>
      this.row(provider, searchPath, settings, policy, runtimes, signable, homes)));
    const agents = results.map(result => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
    const list = RemoteAgentsListResultSchema.parse({ agents, checkedAt });
    if (!this.stale) {
      this.policy = policy;
      this.checkedPolicy = policyVersion;
      this.checkedHomes = homes;
      this.searched = searchPath;
      this.runtimes = runtimes;
      this.signable = signable;
      this.cached = list;
    }
    return list;
  }

  private async row(
    provider: Provider, searchPath: string, settings: HostAgentSettings | null, policy: HostAgentPolicy,
    runtimes: Map<Provider, HostAgentRuntime>, signable: Set<Provider>, homes: Record<string, string>,
  ): Promise<RemoteAgentRow> {
    const { options } = this;
    const ownerAllows = policy.allowed?.[provider] ?? true;
    const allowed = ownerAllows && isHostSessionProvider(provider);
    const platform = options.platform ?? process.platform;
    const dirs = searchPath.split(delimiter).filter(Boolean);
    const name = CLI_NAMES[provider];

    const extra = provider === "claude" ? [join(options.home, ".claude", "local")] : [];
    const found = await (options.search ?? searchExecutable)(name, [...standardExecutableDirs(options.home, name), ...extra, ...dirs])
      .catch(() => ({ filename: null, untrusted: false }));
    let located = found.filename;
    if (!located && platform === "win32" && provider !== "cursor") {
      const native = await windowsNpmShimTarget(options.home, name, provider).catch(() => null);
      if (native && await (options.trusted ?? trustedExecutable)(native, name)) located = native;
    }
    // Standard folders skip a CLI that became writable by others; the one pinned before is still checked, and refused.
    const previous = this.installedAt.get(provider);
    const installedPath = located ?? (previous && await identityOf(previous).catch(() => null) ? previous : null);
    if (located) this.installedAt.set(provider, located);
    const installed = installedPath ? await this.observe(provider, installedPath, dirs, searchPath) : null;

    // The selected path can also be on PATH. A second observation would
    // see the pin we just wrote and lose the change notice.
    const observe = (file: string) => file === installedPath && installed ? installed : this.observe(provider, file, dirs, searchPath);

    let runtime: { source: Source; path: string; observed: Observed } | null = null;
    const chosen = settings?.executables[provider];
    const managed = isInstallableAgent(provider) && !chosen ? await managedAgent(options.home, provider) : undefined;
    if (provider === "cursor") {
      // Its SDK is no program of its own: one that a host package was built with is part of that package.
      const packaged = options.packaged?.cursor;
      if (managed) runtime = { source: "managed", path: managed.executable, observed: await installedCursor(managed) };
      else if (packaged && await identityOf(packaged).catch(() => null)) runtime = { source: "packaged", path: packaged, observed: null };
    } else if (chosen) {
      runtime = { source: "override", path: chosen, observed: await observe(chosen) ?? { refused: "not-installed" } };
    } else if (managed) {
      runtime = { source: "managed", path: managed.executable, observed: await observe(managed.executable) ?? { changed: true } };
    } else {
      const candidates: [Source, string | undefined][] = [
        ["packaged", options.packaged?.[provider]], ["managed", (options.managed ?? defaultManaged)(provider)],
      ];
      for (const [source, path] of candidates) {
        if (!path) continue;
        const observed = await observe(path);
        if (!observed || "refused" in observed) continue;
        runtime = { source, path, observed };
        break;
      }
      if (!runtime && installedPath) runtime = { source: "installed", path: installedPath, observed: installed };
    }
    const observed = runtime?.observed ?? null;
    const changed = !!observed && "changed" in observed && observed.changed;
    const refused = observed && "refused" in observed ? observed.refused : null;
    if (usable(observed) && observed.repinned) {
      this.repinnedAt.set(provider, this.now());
      options.log?.(`Host agent ${provider}: its ${runtime!.source} runtime changed and was pinned again`);
    }
    if (changed !== this.untrusted.has(provider)) {
      if (changed) this.untrusted.add(provider); else this.untrusted.delete(provider);
      if (changed) options.log?.(`Host agent ${provider}: its ${runtime?.source} runtime changed and is not trusted`);
    }

    const version = usable(observed) ? observed.pin.version : null;
    // OpenCode's commands are known for the versions Zeros installs alone, so a newer one can't run here either.
    const supported = (value: string | null) => provider === "cursor" || (provider === "opencode" ? knowsOpenCode(value)
      : value !== null && compareVersions(value, HOST_AGENT_MINIMUM_VERSIONS[provider]) >= 0);
    const installedVersion = usable(installed) ? installed.pin.version : null;
    // Where Zeros has no Cursor for this system or this Node, nothing a person installs would change that.
    const platformRefused = ((provider === "antigravity" || provider === "cursor") && platform === "win32") ||
      (provider === "cursor" && !runtime && !agentReleases(provider).length);

    // The packaged Cursor SDK entry runs under the host's own Node: it is pinned alone, with no version of its own.
    const cursorSha256 = provider === "cursor" && runtime && !observed ? await this.packagedDigest(runtime.path) : null;
    if (usable(observed)) runtimes.set(provider, {
      provider, source: runtime!.source, executable: observed.launch.executable, sha256: observed.pin.sha256, version,
      ...(observed.launch.interpreter && observed.pin.interpreterSha256
        ? { interpreter: { executable: observed.launch.interpreter, sha256: observed.pin.interpreterSha256 } } : {}),
      ...(provider === "cursor" && managed?.files ? { files: managed.files } : {}),
      ...(this.windowsStore && isInstallableAgent(provider) && observed.launch.executable === (await managedAgent(options.home, provider))?.executable
        ? { windowsStore: this.windowsStore } : {}),
    });
    else if (cursorSha256) runtimes.set(provider, { provider, source: runtime!.source, executable: runtime!.path, sha256: cursorSha256, version: null });

    const present = usable(observed) || !!cursorSha256;
    const startable = present && !platformRefused && supported(version);
    const signIn: RemoteAgentSignIn = !present ? "unavailable" : !startable ? "unverified"
      : await (options.signIn ?? signInStatus(provider, options.home, searchPath, homes))(provider, usable(observed) ? observed.launch.executable : runtime!.path, version)
        .catch(() => "unverified" as const);

    const unavailable: RemoteAgentRow["unavailable"] = [];
    if (settings === null) unavailable.push("unverified");
    else if (platformRefused) unavailable.push("unsupported-platform");
    else if (!runtime) unavailable.push(found.untrusted && provider !== "cursor" ? "untrusted-location" : "not-installed");
    else if (changed) unavailable.push("changed");
    else if (refused) unavailable.push(refused);
    else if (!supported(version)) unavailable.push("unsupported-version");
    else if (signIn === "signed-out" || signIn === "not-configured") unavailable.push("signed-out");
    else if (signIn !== "signed-in" && signIn !== "configured") unavailable.push("unverified");
    if (!allowed) unavailable.push("not-allowed");
    // The owner can permit a login even when this host has no coding session adapter.
    if (settings !== null && startable && !changed && !refused && ownerAllows) signable.add(provider);
    const repinnedAt = this.repinnedAt.get(provider);
    const lastSignIn = this.lastSignIn.get(provider);

    return {
      provider,
      installed: installedPath ? { version: installedVersion, supported: usable(installed) && supported(installedVersion) } : null,
      runtime: runtime ? { source: runtime.source, version, supported: ((provider === "cursor" && !changed) || usable(observed)) && supported(version) } : null,
      signIn, allowed, unavailable,
      ...(repinnedAt !== undefined ? { repinnedAt } : {}),
      ...(lastSignIn ? { lastSignIn } : {}),
    };
  }

  /** The packaged Cursor SDK entry's SHA-256, hashed again only when its file changed; null when it can't be read now. */
  private async packagedDigest(filename: string): Promise<string | null> {
    const identity = await identityOf(filename).catch(() => null);
    if (identity === null) return null;
    const pinned = this.cursorPin;
    if (pinned && pinned.path === filename && pinned.identity === identity) return pinned.sha256;
    const sha256 = await digest(filename).catch(() => null);
    if (!sha256 || await identityOf(filename).catch(() => null) !== identity) return null;
    this.cursorPin = { path: filename, identity, sha256 };
    return sha256;
  }

  /**
   * A file's pin, with the interpreter it runs under, hashed and probed again
   * only when either changed. Null when no file is there.
   */
  private async observe(provider: Provider, filename: string, dirs: readonly string[], searchPath: string): Promise<Observed> {
    if (await identityOf(filename).catch(() => null) === null) {
      for (const key of this.pins.keys()) if (key.split("\0")[0] === filename) this.pins.delete(key);
      return null;
    }
    const trusted = this.options.trusted ?? trustedExecutable;
    const priorKey = [...this.pins.keys()].find(key => key.split("\0")[0] === filename);
    const before = priorKey ? this.pins.get(priorKey) : undefined;
    if (!await trusted(filename, bareName(filename))) return before ? { changed: true } : { refused: "untrusted-location" };
    const launch = await resolveAgentLaunch(provider, filename, dirs).catch(() => "untrusted" as const);
    if (typeof launch === "string") return before ? { changed: true } : { refused: launch === "missing" ? "not-installed" : "untrusted-location" };
    const files = [launch.executable, ...(launch.interpreter ? [launch.interpreter] : [])];
    const key = [filename, ...files].join("\0");
    const identities = async () => (await Promise.all(files.map(file => identityOf(file).catch(() => null)))).join("\n");
    const identity = await identities();
    const pinned = this.pins.get(key);
    const managed = isInstallableAgent(provider) ? await managedAgent(this.options.home, provider) : undefined;
    const fixed = managed?.executable === filename;
    if (fixed && this.windowsStore) {
      try { await (this.options.windowsStorage ?? inspectWindowsManagedFile)(this.windowsStore, filename); }
      catch { return before ? { changed: true } : { refused: "untrusted-location" }; }
    }
    if (pinned && identity === pinned.identity) {
      if (fixed && pinned.sha256 !== managed.sha256) return { changed: true };
      return { pin: pinned, launch, changed: false, repinned: false };
    }
    // The launcher was already checked; a native target or interpreter is checked as well.
    for (const file of files) if (file !== filename && !await trusted(file, bareName(file)))
      return before ? { changed: true } : { refused: "untrusted-location" };
    const sha256 = await digest(launch.executable).catch(() => null);
    // A managed file can also appear on PATH or as an explicit choice. Never probe or repin a different build there.
    if (fixed && sha256 !== managed.sha256) return { changed: true };
    const interpreterSha256 = launch.interpreter ? await digest(launch.interpreter).catch(() => null) : undefined;
    const version = sha256 && interpreterSha256 !== null
      ? await (this.options.version ?? ((_, path) => probeVersion(this.options.home, path, searchPath)))(provider, launch.executable) : null;
    // The files must still be the ones hashed and run.
    if (!sha256 || interpreterSha256 === null || await identities() !== identity) return before ? { changed: true } : null;
    if (before && version === null) return { changed: true };
    if (priorKey) this.pins.delete(priorKey);
    const pin: Pin = { identity, sha256, version, ...(interpreterSha256 ? { interpreterSha256 } : {}) };
    this.pins.set(key, pin);
    return { pin, launch, changed: false, repinned: before !== undefined };
  }
}

declare const __ZEROS_INTERNAL_CODEX__: boolean;
declare const __ZEROS_INTERNAL_CLAUDE__: boolean;
declare const __ZEROS_INTERNAL_CURSOR__: boolean;

/** Provider runtimes this host package was built with, beside the launcher. */
export function packagedAgentRuntimes(): HostAgentInventoryOptions["packaged"] {
  return {
    ...(typeof __ZEROS_INTERNAL_CLAUDE__ !== "undefined" && __ZEROS_INTERNAL_CLAUDE__ ? { claude: join(__dirname, internalHostRuntimeFile("claude")) } : {}),
    ...(typeof __ZEROS_INTERNAL_CODEX__ !== "undefined" && __ZEROS_INTERNAL_CODEX__ ? { codex: join(__dirname, internalHostRuntimeFile("codex")) } : {}),
    ...(typeof __ZEROS_INTERNAL_CURSOR__ !== "undefined" && __ZEROS_INTERNAL_CURSOR__ ? { cursor: join(__dirname, internalHostCursorFiles().sdkEntry) } : {}),
  };
}

/** The host profile and every recorded repository: no PATH entry searched for agents may be inside them. */
export function hostPrivateRoots(repositories: Pick<HostRepositories, "profileRoot" | "list">): () => readonly string[] {
  return () => {
    try { return [repositories.profileRoot, ...repositories.list().map(row => row.root)]; } catch { return [repositories.profileRoot]; }
  };
}

/** The inventory a running host serves: the host account's own logins and the runtimes its package ships. */
export function hostAgentInventory(privateRoots: () => readonly string[] = () => [], packaged = packagedAgentRuntimes(), home = homedir()) {
  const policy = async () => ({ allowed: Object.fromEntries((await readForbiddenAgents(home)).map(provider => [provider, false])) });
  return new HostAgentInventory({ home, packaged, privateRoots, policy, policyVersion: () => hostAgentRulesVersion(home), log: line => console.error(line) });
}

/** Whether any agent has a sign-in on this computer. */
export const agentSignedIn = async (home: string): Promise<boolean> => (await new HostAgentInventory({ home }).list()).agents.some(({ signIn }) => signIn === "signed-in" || signIn === "configured");
