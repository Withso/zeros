import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  REMOTE_AGENT_PROVIDERS, RemoteAgentsListResultSchema, RemoteAgentVersionSchema,
  type RemoteAgentProvider, type RemoteAgentRow, type RemoteAgentSignIn, type RemoteAgentsList,
} from "@zeros/protocol/remote-agents";
import { OPEN_CODE_MINIMUM_VERSION } from "@zeros/protocol/opencode-providers";
import { antigravityRuntime } from "../agents/adapters/antigravity/runtime";
import { acpRuntimeLocation } from "../agents/adapters/acp/runtime";
import { openCodeRuntime } from "../agents/adapters/opencode/runtime";
import { compareVersions } from "../agents/probes";
import { locate, trustedExecutable } from "./agent-cli";
import { discoverHostCliLogin } from "./host-cli-login";
import { windowsProviderEnvironment } from "./windows-provider-env";

type Provider = RemoteAgentProvider;
type Source = "packaged" | "managed" | "installed";

/** The oldest CLI each Local adapter accepts (the agent registry's `minCliVersion` and ACP runtime minimums). */
export const HOST_AGENT_MINIMUM_VERSIONS = Object.freeze({
  claude: "1.0.0", codex: "0.131.0", opencode: OPEN_CODE_MINIMUM_VERSION, antigravity: antigravityRuntime.minimumVersion,
});

/** The CLI each provider installs in the host account. Cursor's runs only its own sign-in; sessions use its SDK. */
const CLI_NAMES: Record<Provider, string> = {
  claude: "claude", codex: "codex", cursor: "cursor-agent", opencode: "opencode", antigravity: "agy",
};
const MANAGED = { opencode: { id: "opencode", runtime: openCodeRuntime }, antigravity: { id: "antigravity", runtime: antigravityRuntime } };

/** How long a list is answered from cache, and how often a refresh may check again. */
export const AGENT_INVENTORY_TTL_MS = 5 * 60_000;
export const AGENT_INVENTORY_REFRESH_MS = 30_000;
const PROBE_TIMEOUT_MS = 8_000;
const MAX_RUNTIME_BYTES = 1024n * 1024n * 1024n;

/** The host owner's choices. Detected providers are allowed unless turned off; Cursor needs explicit acceptance. */
export type HostAgentPolicy = { allowed?: Partial<Record<Provider, boolean>>; cursorActsWithoutAsking?: boolean };

/** What a session would start, for the host only: never sent to a controller. */
export type HostAgentRuntime = { provider: Provider; source: Source; executable: string; sha256: string; version: string | null };

export type HostAgentInventoryOptions = {
  /** The host account's home folder, which holds every provider login. */
  home: string;
  now?: () => number;
  /** Runtimes this host package ships, as absolute paths. */
  packaged?: Partial<Record<Provider, string>>;
  /** The pinned download in the host profile, for providers the Local engine manages. */
  managed?: (provider: Provider) => string | undefined;
  policy?: () => HostAgentPolicy;
  /** The host log. Lines name only a provider and a source. */
  log?: (line: string) => void;
  platform?: NodeJS.Platform;
  locate?: (name: string) => Promise<string | null>;
  trusted?: (filename: string, name: string) => Promise<boolean>;
  version?: (provider: Provider, executable: string) => Promise<string | null>;
  signIn?: (provider: Provider, executable: string, version: string | null) => Promise<RemoteAgentSignIn>;
};

type Pin = { identity: string; sha256: string; version: string | null };
type Observed = { pin: Pin; changed: false; repinned: boolean } | { changed: true } | null;

function defaultManaged(provider: Provider) {
  if (provider !== "opencode" && provider !== "antigravity") return undefined;
  try { return acpRuntimeLocation(MANAGED[provider]).executable; } catch { return undefined; }
}

/** The Local probe's version match, kept only when it fits the wire format. */
export function parseAgentVersion(stdout: string): string | null {
  const match = stdout.trim().match(/\b\d+\.\d+(?:\.\d+)?(?:-[\w.]+)?\b/)?.[0];
  return match && RemoteAgentVersionSchema.safeParse(match).success ? match : null;
}

/** `--version` from a private scratch folder with no inherited environment, PATH or provider keys. */
async function probeVersion(home: string, executable: string): Promise<string | null> {
  const scratch = await mkdtemp(join(await realpath(tmpdir()), "zeros-agent-version-"));
  try {
    const nodeDir = dirname(process.execPath);
    const paths = process.platform === "win32" ? windowsProviderEnvironment(home, scratch, process.env.SystemRoot)
      : { PATH: (basename(process.execPath) === "node" && !nodeDir.includes(":") ? nodeDir + ":" : "") + "/usr/bin:/bin" };
    if (!paths) return null;
    const { stdout } = await promisify(execFile)(executable, ["--version"], {
      cwd: scratch, encoding: "utf8", timeout: PROBE_TIMEOUT_MS, maxBuffer: 4096, windowsHide: true, killSignal: "SIGKILL",
      env: { ...paths, HOME: home, TMPDIR: scratch, LANG: "C", AGY_CLI_DISABLE_AUTO_UPDATE: "true",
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

function signInStatus(provider: Provider, home: string) {
  return async (_: Provider, executable: string, version: string | null): Promise<RemoteAgentSignIn> => {
    if (provider === "cursor") return "unverified";
    if (provider === "claude" || provider === "codex") return (await discoverHostCliLogin({ provider, executable, home })).status;
    if (!version) return "unverified";
    const { status } = await discoverHostCliLogin({ provider, executable, home, version });
    // An older OpenCode or Antigravity has no status command the host may run.
    return status === "unavailable" ? "unverified" : status;
  };
}

/**
 * The agents this host can run for a controller, found the way the Local
 * engine finds them: a runtime the host package ships, then the pinned
 * download in the host profile, then the CLI in the host account's standard
 * folders. Never PATH, a login shell or anything under a checkout.
 *
 * Each runtime is pinned by SHA-256 when first seen and hashed again only
 * when its file changes. A change at the same path is pinned again only when
 * the file is still the host account's or root's, nothing else can write it
 * or its folders, and it still reports a version; otherwise the provider is
 * `changed` until the file there passes those checks. Rows never carry a path, digest or account.
 */
export class HostAgentInventory {
  private readonly pins = new Map<string, Pin>();
  private readonly repinnedAt = new Map<Provider, number>();
  private readonly untrusted = new Set<Provider>();
  private readonly installedAt = new Map<Provider, string>();
  private readonly runtimes = new Map<Provider, HostAgentRuntime>();
  private cached: RemoteAgentsList | null = null;
  private inflight: Promise<RemoteAgentsList> | null = null;
  private readonly now: () => number;

  constructor(private readonly options: HostAgentInventoryOptions) {
    this.now = options.now ?? Date.now;
  }

  /** The current list. `refresh` checks again unless it last did within the refresh interval. */
  async list(params: { refresh?: boolean } = {}): Promise<RemoteAgentsList> {
    if (this.inflight) return this.inflight;
    const age = this.cached ? this.now() - this.cached.checkedAt : Infinity;
    if (this.cached && age >= 0 && age < (params.refresh ? AGENT_INVENTORY_REFRESH_MS : AGENT_INVENTORY_TTL_MS)) return this.cached;
    const run = this.detect().finally(() => { if (this.inflight === run) this.inflight = null; });
    this.inflight = run;
    return run;
  }

  /** The runtime a session for `provider` would start, as last pinned, when the provider may start one. */
  runtime(provider: Provider): HostAgentRuntime | undefined {
    const row = this.cached?.agents.find(agent => agent.provider === provider);
    return row && row.unavailable.length === 0 ? this.runtimes.get(provider) : undefined;
  }

  private async detect(): Promise<RemoteAgentsList> {
    const checkedAt = this.now();
    const agents = await Promise.all(REMOTE_AGENT_PROVIDERS.map(provider => this.row(provider)));
    const list = RemoteAgentsListResultSchema.parse({ agents, checkedAt });
    this.cached = list;
    return list;
  }

  private async row(provider: Provider): Promise<RemoteAgentRow> {
    const { options } = this;
    const policy = options.policy?.() ?? {};
    const allowed = policy.allowed?.[provider] ?? true;
    const name = CLI_NAMES[provider];
    // Standard folders skip a CLI that became writable by others; the one pinned before is still checked, and refused.
    const located = await (options.locate ?? (cli => locate(options.home, cli)))(name).catch(() => null);
    const previous = this.installedAt.get(provider);
    const installedPath = located ?? (previous && await identityOf(previous).catch(() => null) ? previous : null);
    if (located) this.installedAt.set(provider, located);
    const installed = installedPath ? await this.observe(provider, installedPath, name) : null;
    let runtime: { source: Source; path: string; observed: Observed } | null = null;
    if (provider === "cursor") {
      // The Cursor SDK runs inside the host process: a packaged copy is part of the host package itself.
      const packaged = options.packaged?.cursor;
      if (packaged && await identityOf(packaged).catch(() => null)) runtime = { source: "packaged", path: packaged, observed: null };
    } else {
      const candidates: [Source, string | undefined][] = [
        ["packaged", options.packaged?.[provider]], ["managed", (options.managed ?? defaultManaged)(provider)],
      ];
      for (const [source, path] of candidates) {
        if (!path) continue;
        const observed = await this.observe(provider, path, basename(path));
        if (!observed) continue;
        runtime = { source, path, observed };
        break;
      }
      if (!runtime && installedPath) runtime = { source: "installed", path: installedPath, observed: installed };
    }
    const changed = runtime?.observed?.changed === true;
    if (runtime?.observed && !runtime.observed.changed && runtime.observed.repinned) {
      this.repinnedAt.set(provider, this.now());
      options.log?.(`Host agent ${provider}: its ${runtime.source} runtime changed and was pinned again`);
    }
    if (changed !== this.untrusted.has(provider)) {
      if (changed) this.untrusted.add(provider); else this.untrusted.delete(provider);
      if (changed) options.log?.(`Host agent ${provider}: its ${runtime?.source} runtime changed and is not trusted`);
    }

    const version = runtime?.observed && !runtime.observed.changed ? runtime.observed.pin.version : null;
    const supported = (value: string | null) => provider === "cursor" ||
      (value !== null && compareVersions(value, HOST_AGENT_MINIMUM_VERSIONS[provider]) >= 0);
    const installedVersion = installed && !installed.changed ? installed.pin.version : null;
    const platformRefused = provider === "antigravity" && (options.platform ?? process.platform) === "win32";

    if (runtime?.observed && !runtime.observed.changed)
      this.runtimes.set(provider, { provider, source: runtime.source, executable: runtime.path, sha256: runtime.observed.pin.sha256, version });
    else this.runtimes.delete(provider);

    const usable = runtime && !changed && !platformRefused && supported(version);
    const signIn: RemoteAgentSignIn = !runtime || changed ? "unavailable" : !usable ? "unverified"
      : await (options.signIn ?? signInStatus(provider, options.home))(provider, runtime.path, version).catch(() => "unverified" as const);

    const unavailable: RemoteAgentRow["unavailable"] = [];
    if (!runtime) unavailable.push("not-installed");
    else if (changed) unavailable.push("changed");
    else if (platformRefused) unavailable.push("unsupported-platform");
    else if (!supported(version)) unavailable.push("unsupported-version");
    else if (signIn === "signed-out" || signIn === "not-configured") unavailable.push("signed-out");
    else if (signIn !== "signed-in" && signIn !== "configured") unavailable.push("unverified");
    if (!allowed) unavailable.push("not-allowed");
    const actsWithoutAsking = provider === "cursor" ? policy.cursorActsWithoutAsking === true : undefined;
    if (actsWithoutAsking === false) unavailable.push("needs-opt-in");
    const repinnedAt = this.repinnedAt.get(provider);

    return {
      provider,
      installed: installedPath ? { version: installedVersion, supported: !installed?.changed && supported(installedVersion) } : null,
      runtime: runtime ? { source: runtime.source, version, supported: !changed && supported(version) } : null,
      signIn, allowed, unavailable,
      ...(actsWithoutAsking !== undefined ? { actsWithoutAsking } : {}),
      ...(repinnedAt !== undefined ? { repinnedAt } : {}),
    };
  }

  /**
   * The file's pin, hashed and probed again only when it changed. Null when
   * no file is there, or an untrusted one that was never pinned.
   */
  private async observe(provider: Provider, filename: string, name: string): Promise<Observed> {
    const before = this.pins.get(filename);
    const identity = await identityOf(filename).catch(() => null);
    if (identity === null) {
      this.pins.delete(filename);
      return null;
    }
    if (before && identity === before.identity) return { pin: before, changed: false, repinned: false };
    const trusted = await (this.options.trusted ?? trustedExecutable)(filename, name);
    if (!trusted) return before ? { changed: true } : null;
    const sha256 = await digest(filename).catch(() => null);
    const version = sha256 ? await (this.options.version ?? ((_, path) => probeVersion(this.options.home, path)))(provider, filename) : null;
    // The file must still be the one hashed and run.
    if (!sha256 || await identityOf(filename).catch(() => null) !== identity) return before ? { changed: true } : null;
    if (before && version === null) return { changed: true };
    const pin = { identity, sha256, version };
    this.pins.set(filename, pin);
    return { pin, changed: false, repinned: before !== undefined };
  }
}

declare const __ZEROS_INTERNAL_CODEX__: boolean;
declare const __ZEROS_INTERNAL_CLAUDE__: boolean;
declare const __ZEROS_INTERNAL_CURSOR__: boolean;

/** Provider runtimes this host package was built with, beside the launcher. */
export function packagedAgentRuntimes(): HostAgentInventoryOptions["packaged"] {
  return {
    ...(typeof __ZEROS_INTERNAL_CLAUDE__ !== "undefined" && __ZEROS_INTERNAL_CLAUDE__ ? { claude: join(__dirname, "claude") } : {}),
    ...(typeof __ZEROS_INTERNAL_CODEX__ !== "undefined" && __ZEROS_INTERNAL_CODEX__ ? { codex: join(__dirname, "codex") } : {}),
    ...(typeof __ZEROS_INTERNAL_CURSOR__ !== "undefined" && __ZEROS_INTERNAL_CURSOR__ ? { cursor: join(__dirname, "cursor.cjs") } : {}),
  };
}

/** The inventory a running host serves: the host account's own logins and the runtimes its package ships. */
export function hostAgentInventory(packaged = packagedAgentRuntimes(), home = homedir()) {
  return new HostAgentInventory({ home, packaged, log: line => console.error(line) });
}
