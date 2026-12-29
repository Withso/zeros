import { createPrivateDirectory } from "../env/private-directory";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { linuxWorkload } from "./linux-workload";
import { spawnPty } from "./host-pty";
import type {
  RemoteAgentSignIn, RemoteAgentSignInOutcome, RemoteAgentSignInState, RemoteAgentsList,
} from "@zeros/protocol/remote-agents";
import type { TerminalChange, TerminalQuery } from "../../../shared/remote-terminal-contract";
import { knowsOpenCode } from "./agent-releases";
import { HOST_LOGIN_COMMANDS } from "./agent-cli";
import type { HostSignInTarget } from "./agent-inventory";
import { HOST_LINK_SIGN_INS, type LinkCeremony, type LinkDriver } from "./agent-link-sign-in";
import { verifiedRuntime } from "./installed-files";
import { inspectWindowsManagedFile } from "./windows-managed-runtime";
import type { HostLinkSignInProvider, HostSignInProvider } from "./operation-params";
import { HostTerminals, type HostTerminalScope, type IsolatedShell } from "./terminals";

/**
 * Each provider's own login, chosen to need no browser on the host. Checked
 * against the pinned versions' `--help`: Claude Code 2.1.341 `auth login`
 * prints a link and asks for the code that page shows; Codex 0.175.0
 * `login --device-auth` prints a code to enter at its address; OpenCode
 * 2.4.4 `auth login --standalone` asks for a provider and its key or code,
 * without starting OpenCode's background service. Nothing a controller sends
 * becomes an argument.
 */
export const HOST_SIGN_IN_ARGS: Readonly<Record<HostSignInProvider, readonly string[]>> = Object.freeze({
  claude: Object.freeze(HOST_LOGIN_COMMANDS.claude.slice(1)),
  codex: Object.freeze([...HOST_LOGIN_COMMANDS.codex.slice(1), "--device-auth"]),
  opencode: Object.freeze(HOST_LOGIN_COMMANDS.opencode.slice(1)),
});

/** A sign-in terminal ends after this long, finished or not. */
export const HOST_SIGN_IN_LIFETIME_MS = 10 * 60_000;

/**
 * Programs that do nothing, for BROWSER: a provider that would open a browser
 * on the host runs one instead. Claude Code opens its link through BROWSER on
 * macOS as on Linux, and doesn't look `open` up on PATH.
 */
const NO_BROWSER = ["/usr/bin/true", "/bin/true"];

/**
 * The first of `NO_BROWSER` this host has, or else a script that does nothing,
 * written to the sign-in's private folder (some minimal and NixOS hosts have
 * neither).
 */
export async function noBrowserProgram(directory: string, exists: (file: string) => boolean = existsSync): Promise<string> {
  const found = NO_BROWSER.find(file => exists(file));
  if (found) return found;
  const script = join(directory, "no-browser");
  await writeFile(script, "#!/bin/sh\nexit 0\n", { mode: 0o700, flag: "wx" });
  return script;
}

/**
 * Terminal escapes, so output is matched as text: OSC such as an OSC 8 link
 * (ended by BEL or ST), CSI such as colors, and the rest (a charset
 * selection, a keypad mode).
 */
// eslint-disable-next-line no-control-regex
const ESCAPES = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[ -/]*[0-~]/g;
export const withoutEscapes = (text: string) => text.replace(ESCAPES, "");

/**
 * Output that means a provider refused this way of signing in, rather than
 * being unreachable, matched as text in the last 1 KiB a login printed. Codex
 * prints these when its device-code request or exchange is refused.
 */
export const HOST_SIGN_IN_REFUSALS: Readonly<Partial<Record<HostSignInProvider, RegExp>>> = Object.freeze({
  codex: /device code request failed with status|device auth failed with status/,
});

/**
 * The environment a sign-in runs with, and nothing else of the host's: the
 * provider homes a session reads, the PATH a session gets, and BROWSER set to
 * a program that does nothing. No DISPLAY or WAYLAND_DISPLAY and no provider
 * key or token, so a provider prints its link instead of opening a browser
 * here, and signs in to the account a session uses. Null on Windows, which
 * needs the native terminal helper.
 */
export function hostSignInEnvironment(target: Pick<HostSignInTarget, "path" | "homes">, browser: string, directory: string,
  platform: NodeJS.Platform = process.platform): Record<string, string> | null {
  if (platform === "win32" || !isAbsolute(browser)) return null;
  return {
    ...target.homes, PATH: target.path, TMPDIR: directory,
    TERM: "xterm-256color", LANG: "C", BROWSER: browser,
    DISABLE_AUTOUPDATER: "1", DISABLE_UPDATES: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
  };
}

/**
 * A new private folder for one sign-in to run in, and the environment it runs
 * with; null on a host that can't run one (Windows, for now). The caller
 * removes the folder once the login has exited.
 */
async function signInFolder(target: HostSignInTarget, platform: NodeJS.Platform, exists?: (file: string) => boolean):
  Promise<{ directory: string; env: Record<string, string>; cleanup(): Promise<void> } | null> {
  if (platform === "win32") return null;
  const directory = createPrivateDirectory("sign-in-");
  const cleanup = () => rm(directory, { recursive: true, force: true, maxRetries: 4 });
  let env: Record<string, string> | null;
  try {
    env = hostSignInEnvironment(target, await noBrowserProgram(directory, exists), directory, platform);
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
  if (!env) {
    await cleanup().catch(() => undefined);
    return null;
  }
  return { directory, env, cleanup };
}

export interface SignInPty {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal: string): void;
  onData(cb: (data: string) => void): void;
  onExit(cb: (exitCode: number) => void): void;
}
export type SignInSpawn = (file: string, args: string[], options: { cwd: string; env: Record<string, string>; cols: number; rows: number }) => SignInPty;

const ptySpawn: SignInSpawn = (file, args, options) => {
  const pty = spawnPty(file, args, { name: "xterm-256color", ...options });
  return {
    write: data => pty.write(data), resize: (cols, rows) => pty.resize(cols, rows), kill: signal => pty.kill(signal),
    onData: cb => { pty.onData(cb); },
    // A process ended by a signal has no exit code of its own.
    onExit: cb => { pty.onExit(({ exitCode, signal }) => cb(signal ? -1 : exitCode)); },
  };
};

/** What the host saw of a sign-in, kept in memory only: whether it started, how it exited, and whether it printed its provider's refusal. */
export type Observed = { started: boolean; exitCode?: number; refused: boolean };

export type HostSignIn = { directory: string; shell: IsolatedShell; observed(): Observed; cleanup(): Promise<void> };

export type SignInOptions = {
  spawn?: SignInSpawn;
  verify?: (file: { executable: string; sha256: string }) => void;
  windowsStorage?: (base: string, file: string) => Promise<void>;
  platform?: NodeJS.Platform;
  /** Whether a file exists, for the BROWSER program: `existsSync` unless a test injects one. */
  exists?: (file: string) => boolean;
  /** How each provider gives a link: `HOST_LINK_SIGN_INS` unless a test injects one. */
  links?: Partial<Record<HostLinkSignInProvider, LinkDriver>>;
  now?: () => number;
};

/**
 * Prepares one sign-in: a new private folder to run in, and the terminal to
 * open there. The pinned runtime (and the interpreter a script runs under) is
 * checked again just before it starts. It runs as the host account outside
 * any workspace sandbox and without a shell. "unsupported" for an OpenCode
 * other than the version whose login command the host knows; null when this
 * host can't run one.
 */
export async function prepareHostSignIn(provider: HostSignInProvider, target: HostSignInTarget, options: SignInOptions = {}):
  Promise<HostSignIn | "unsupported" | null> {
  const { runtime } = target;
  if (runtime.provider !== provider) return null;
  if (provider === "opencode" && !knowsOpenCode(runtime.version)) return "unsupported";
  if (runtime.windowsStore && !await (options.windowsStorage ?? inspectWindowsManagedFile)(runtime.windowsStore, runtime.executable)
    .then(() => true, () => false)) return null;
  const folder = await signInFolder(target, options.platform ?? process.platform, options.exists);
  if (!folder) return null;
  const { directory, env, cleanup } = folder;
  const verify = options.verify ?? verifiedRuntime;
  const spawn = options.spawn ?? ptySpawn;
  const args = [...HOST_SIGN_IN_ARGS[provider]];
  const observed: Observed = { started: false, refused: false };
  const refusal = HOST_SIGN_IN_REFUSALS[provider];
  const shell: IsolatedShell = (cwd, size) => {
    verify(runtime);
    if (runtime.interpreter) verify(runtime.interpreter);
    const command = runtime.interpreter?.executable ?? runtime.executable;
    const argv = runtime.interpreter ? [runtime.executable, ...args] : args;
    const pty = spawn(...linuxWorkload(command, argv, options.platform), { cwd, env, ...size });
    observed.started = true;
    let tail = "";
    return {
      write: data => pty.write(data), resize: (cols, rows) => pty.resize(cols, rows), kill: signal => pty.kill(signal),
      onData: cb => pty.onData(chunk => {
        if (refusal && !observed.refused) {
          tail = (tail + chunk).slice(-1024);
          observed.refused = refusal.test(withoutEscapes(tail));
        }
        cb(chunk);
      }),
      onExit: cb => pty.onExit(exitCode => {
        observed.exitCode = exitCode;
        tail = "";
        cb();
      }),
    };
  };
  return { directory, shell, observed: () => ({ ...observed }), cleanup };
}

/**
 * What a login that found no account afterwards met, by provider; null for
 * plain `signed-out`. A Claude Code on macOS that exits cleanly without one
 * met a locked login Keychain; a Codex that printed a refused device code met
 * a workspace that turned it off.
 */
export const HOST_SIGN_IN_FAILURES: Readonly<Record<HostSignInProvider,
  (observed: Observed, platform: NodeJS.Platform) => RemoteAgentSignInOutcome | null>> = Object.freeze({
  claude: (observed, platform) => platform === "darwin" && observed.exitCode === 0 ? "keychain-locked" : null,
  codex: observed => observed.refused ? "device-code-unavailable" : null,
  opencode: () => null,
});

/** How a sign-in ended, from the inventory's check after it: signed in only when that check finds the login. */
export function signInOutcome(provider: HostSignInProvider, signIn: RemoteAgentSignIn | undefined, observed: Observed,
  platform: NodeJS.Platform): RemoteAgentSignInOutcome {
  if (signIn === "signed-in" || signIn === "configured") return "signed-in";
  return HOST_SIGN_IN_FAILURES[provider](observed, platform) ?? "signed-out";
}

/** The inventory a sign-in runs from and reports to. */
export interface SignInInventory {
  list(params?: { refresh?: boolean; forLaunch?: boolean }): Promise<RemoteAgentsList>;
  signInTarget(provider: HostSignInProvider | HostLinkSignInProvider): HostSignInTarget | undefined;
  invalidate(): void;
  recordSignIn(provider: HostSignInProvider | HostLinkSignInProvider, outcome: RemoteAgentSignInOutcome): void;
}

const ownerOf = (scope: HostTerminalScope) => JSON.stringify([scope.controllerId, scope.grantEpoch, scope.workspaceId, scope.bindingGeneration]);
/** Sign-in terminals this host issued and still recognizes, for terminal writes a controller sends or retries after one ends. */
const ISSUED_LIMIT = 4096;
/** Link sign-ins this host still answers for after they end, so their controller reads how. */
const ENDED_LINK_LIMIT = 64;

/** `over` settles once its login has exited and been checked. `cancelled`: its controller ended it, and may start the next. */
type Running = { owner: string; over: Promise<void>; release(): void; terminalId?: string; linkId?: string; cancelled?: true };
/** A login that was stopped ends sooner than this. */
const STOPPED_WAIT_MS = 5_000;
type LinkSignIn = { id: string; owner: string; expiresAt: number; state: RemoteAgentSignInState; stop(): void };

/**
 * Provider sign-ins on this host: at most one per provider at a time, each a
 * terminal only the controller that opened it can read, write, resize or
 * close, under the grant, workspace and binding it opened with. It isn't
 * listed with the workspace's terminals. Its output stays in memory and is
 * dropped when it exits; nothing of it is written to disk or the host log,
 * which names only the provider, the controller and the outcome. It ends
 * when its login exits, after ten minutes, or when the controller's access
 * or the host stops. The outcome comes from the inventory's next check.
 */
export class HostSignIns {
  private readonly terminals = new HostTerminals(() => { throw new Error("terminal-unavailable"); });
  /** The sign-in running for each provider, a terminal's or a link's: one at a time, whichever way. */
  private readonly running = new Map<HostSignInProvider | HostLinkSignInProvider, Running>();
  /** Each sign-in terminal this host issued, with when it ended. */
  private readonly issued = new Map<string, Promise<void>>();
  private stopped = false;
  private readonly platform: NodeJS.Platform;
  private readonly log: (line: string) => void;
  /** Settles `ended` for each sign-in whose login hasn't exited. */
  private readonly unended = new Set<() => void>();
  /** Link sign-ins, running and recently ended, by id. */
  private readonly links = new Map<string, LinkSignIn>();
  /** Settles once each running link sign-in's login has exited and been checked. */
  private readonly linkEnds = new Set<Promise<void>>();
  private readonly now: () => number;

  constructor(private readonly inventory: SignInInventory, private readonly options: SignInOptions & { log?: (line: string) => void } = {}) {
    this.platform = options.platform ?? process.platform;
    this.log = options.log ?? (line => console.error(line));
    this.now = options.now ?? Date.now;
  }

  /**
   * Opens a sign-in to `provider` while `authorized` holds. "busy" while
   * another controller's sign-in to it runs; the same controller gets its own
   * terminal again. "unsupported" and null as `prepareHostSignIn`, or when the
   * provider can't be signed in to here now.
   */
  async open(scope: HostTerminalScope, provider: HostSignInProvider, size: { cols: number; rows: number }, authorized: () => boolean):
    Promise<{ terminalId: string } | "busy" | "unsupported" | null> {
    const owner = ownerOf(scope);
    const current = this.running.get(provider);
    if (current) {
      if (current.owner === owner && current.terminalId && this.terminals.has(current.terminalId)) return { terminalId: current.terminalId };
      return await this.stoppedOne(current, owner) ? this.open(scope, provider, size, authorized) : "busy";
    }
    const entry = this.enter(provider, owner), { release } = entry;
    let prepared: Awaited<ReturnType<typeof prepareHostSignIn>> = null;
    try {
      await this.inventory.list({ forLaunch: true });
      const target = this.inventory.signInTarget(provider);
      if (target && authorized()) prepared = await prepareHostSignIn(provider, target, this.options);
    } catch {
      prepared = null;
    }
    if (prepared === null || prepared === "unsupported" || !authorized()) {
      if (prepared && prepared !== "unsupported") await prepared.cleanup().catch(() => undefined);
      release();
      return prepared === "unsupported" ? "unsupported" : null;
    }
    const signIn = prepared;
    this.log(`Host sign-in started: ${provider}, controller ${scope.controllerId}`);
    let ended = false;
    let markEnded!: () => void;
    const end = new Promise<void>(resolve => { markEnded = resolve; });
    this.unended.add(markEnded);
    const exited = () => {
      if (ended) return;
      ended = true;
      this.unended.delete(markEnded);
      markEnded();
      void this.finish(provider, signIn, scope.controllerId).finally(release);
    };
    try {
      const { terminalId } = await this.terminals.open(scope, signIn.directory, size, authorized,
        { spawn: signIn.shell, lifetimeMs: HOST_SIGN_IN_LIFETIME_MS, exited });
      entry.terminalId = terminalId;
      this.issued.set(terminalId, end);
      if (this.issued.size > ISSUED_LIMIT) this.issued.delete(this.issued.keys().next().value!);
      return { terminalId };
    } catch {
      return null;
    }
  }

  /**
   * Starts a link sign-in to `provider` while `authorized` holds: the
   * provider's own login, run as a terminal's is (`prepareHostSignIn`) but
   * with no terminal, gives a link and code that `linkState` answers. "busy"
   * while another sign-in to it runs, a terminal or another controller's; the
   * same controller gets its own link sign-in again. It ends when the login
   * does, after ten minutes, on `cancelLink`, or when the controller's access
   * or the host stops; the outcome comes from the inventory's next check.
   * Null when the provider can't be signed in to this way here now.
   */
  async openLink(scope: HostTerminalScope, provider: HostLinkSignInProvider, authorized: () => boolean):
    Promise<{ signInId: string; expiresAt: number } | "busy" | null> {
    const owner = ownerOf(scope);
    const current = this.running.get(provider);
    if (current) {
      const link = current.linkId ? this.links.get(current.linkId) : undefined;
      if (link && current.owner === owner && (link.state.state === "starting" || link.state.state === "waiting")) return { signInId: link.id, expiresAt: link.expiresAt };
      return await this.stoppedOne(current, owner) ? this.openLink(scope, provider, authorized) : "busy";
    }
    if (this.stopped) return null;
    const entry = this.enter(provider, owner), { release } = entry;
    let folder: Awaited<ReturnType<typeof signInFolder>> = null;
    let ceremony: LinkCeremony | null = null;
    try {
      await this.inventory.list({ forLaunch: true });
      const found = this.inventory.signInTarget(provider);
      const target = found?.runtime.provider === provider ? found : undefined;
      if (target && authorized() && !this.stopped) folder = await signInFolder(target, this.platform, this.options.exists);
      if (target && folder && authorized() && !this.stopped) {
        const verify = this.options.verify ?? verifiedRuntime;
        ceremony = (this.options.links?.[provider] ?? HOST_LINK_SIGN_INS[provider])({ target, directory: folder.directory, env: folder.env, verify });
      }
    } catch {
      ceremony = null;
    }
    if (!ceremony) {
      await folder?.cleanup().catch(() => undefined);
      release();
      return null;
    }
    const login = ceremony;
    const cleanup = folder!.cleanup;
    const expiresAt = this.now() + HOST_SIGN_IN_LIFETIME_MS;
    const link: LinkSignIn = { id: randomUUID(), owner, expiresAt, state: { state: "starting", expiresAt }, stop: login.stop };
    entry.linkId = link.id;
    this.remember(link);
    this.log(`Host sign-in started: ${provider}, controller ${scope.controllerId}, link`);
    const deadline = performance.now() + HOST_SIGN_IN_LIFETIME_MS;
    const monitor = setInterval(() => {
      if (this.stopped || performance.now() >= deadline || !authorized()) login.stop();
    }, 1000);
    monitor.unref?.();
    void login.link.then(found => {
      if (found && link.state.state === "starting") link.state = { state: "waiting", expiresAt, link: found };
    });
    const ended: Promise<void> = login.ended.catch(() => ({ failure: null })).then(async ({ failure }) => {
      clearInterval(monitor);
      // The link and code are dropped as soon as the login is over.
      link.state = { state: "checking" };
      await cleanup().catch(() => undefined);
      this.inventory.invalidate();
      let outcome: RemoteAgentSignInOutcome | null = null;
      if (!this.stopped) {
        const list = await this.inventory.list().catch(() => null);
        const signIn = list?.agents.find(row => row.provider === provider)?.signIn;
        outcome = signIn === "signed-in" || signIn === "configured" ? "signed-in" : failure ?? "signed-out";
        this.inventory.recordSignIn(provider, outcome);
      }
      link.state = { state: "ended", outcome };
      this.log(`Host sign-in ended: ${provider}, controller ${scope.controllerId}, ${outcome ?? "host stopped"}`);
    }).finally(() => {
      release();
      this.linkEnds.delete(ended);
    });
    this.linkEnds.add(ended);
    return { signInId: link.id, expiresAt };
  }

  private enter(provider: HostSignInProvider | HostLinkSignInProvider, owner: string): Running {
    let settle!: () => void;
    const entry: Running = { owner, over: new Promise(resolve => { settle = resolve; }), release: () => {
      if (this.running.get(provider) === entry) this.running.delete(provider);
      settle();
    } };
    this.running.set(provider, entry);
    return entry;
  }

  /** Whether `entry` was this owner's own and is now over. One that runs is not waited for, one still starting is: its dialog was closed before it had an id. */
  private async stoppedOne(entry: Running, owner: string): Promise<boolean> {
    const link = entry.linkId && this.links.get(entry.linkId)?.state.state;
    if (entry.owner !== owner || (entry.terminalId ? this.terminals.has(entry.terminalId) : link === "starting" || link === "waiting")) return false;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([entry.over.then(() => true), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), STOPPED_WAIT_MS); })]);
    } finally { clearTimeout(timer); }
  }

  /** Keeps a link sign-in, dropping the oldest ended ones past the limit. */
  private remember(link: LinkSignIn): void {
    this.links.set(link.id, link);
    const ended = [...this.links.values()].filter(row => row.state.state === "ended");
    while (ended.length > ENDED_LINK_LIMIT) this.links.delete(ended.shift()!.id);
  }

  /** A link sign-in as the controller that started it sees it; any other is one the host doesn't know. */
  linkState(scope: HostTerminalScope, signInId: string): RemoteAgentSignInState {
    const link = this.links.get(signInId);
    return link && link.owner === ownerOf(scope) ? link.state : { state: "ended", outcome: null };
  }

  /** Ends a link sign-in its controller started that still waits; false for any other. */
  cancelLink(scope: HostTerminalScope, signInId: string): boolean {
    const link = this.links.get(signInId);
    if (!link || link.owner !== ownerOf(scope) || (link.state.state !== "starting" && link.state.state !== "waiting")) return false;
    // Its code is dropped at once, so pressing Sign in again never shows it.
    link.state = { state: "checking" };
    this.cancelled(({ linkId }) => linkId === signInId);
    link.stop();
    return true;
  }

  private cancelled(which: (entry: Running) => boolean): void {
    for (const entry of this.running.values()) if (which(entry)) entry.cancelled = true;
  }

  /** Windows runs no sign-in from another device yet. */
  get available(): boolean {
    return this.platform !== "win32";
  }

  /** The sign-in running for `provider`: by its id for the scope that started it, for any other only that it runs. */
  runningFor(scope: HostTerminalScope, provider: HostSignInProvider | HostLinkSignInProvider): { signInId: string } | { terminalId: string } | "another" | null {
    const entry = this.running.get(provider);
    if (!entry || entry.cancelled) return null;
    if (entry.owner !== ownerOf(scope)) return "another";
    return entry.linkId ? { signInId: entry.linkId } : entry.terminalId ? { terminalId: entry.terminalId } : null;
  }

  private async finish(provider: HostSignInProvider, signIn: HostSignIn, controllerId: string) {
    await signIn.cleanup().catch(() => undefined);
    const observed = signIn.observed();
    this.inventory.invalidate();
    if (!observed.started || this.stopped) {
      this.log(`Host sign-in ended: ${provider}, controller ${controllerId}, ${observed.started ? "host stopped" : "not started"}`);
      return;
    }
    const list = await this.inventory.list().catch(() => null);
    const outcome = signInOutcome(provider, list?.agents.find(row => row.provider === provider)?.signIn, observed, this.platform);
    this.inventory.recordSignIn(provider, outcome);
    this.log(`Host sign-in ended: ${provider}, controller ${controllerId}, ${outcome}`);
  }

  /** A sign-in terminal this host issued, open, exiting or ended. */
  issuedTerminal(terminalId: string): boolean {
    return this.issued.has(terminalId);
  }

  /** For a sign-in terminal this host issued, settles once its login has exited; otherwise null. */
  ended(terminalId: string): Promise<void> | null {
    return this.issued.get(terminalId) ?? null;
  }

  /** This registry holds the terminal, open or still exiting. */
  has(terminalId: string): boolean {
    return this.terminals.has(terminalId);
  }

  list(scope: HostTerminalScope, query: Extract<TerminalQuery, { terminalId: string }>) {
    return this.terminals.list(scope, query);
  }

  control(scope: HostTerminalScope, command: Exclude<TerminalChange, { operation: "PTY_CREATE" }>) {
    const answer = this.terminals.control(scope, command);
    if (command.operation === "PTY_KILL") this.cancelled(({ terminalId }) => terminalId === command.params.terminalId);
    return answer;
  }

  get activeForUpdate(): boolean { return this.updateCount > 0; }

  get updateCount(): number {
    // The same sign-in can be in the provider map and awaiting its terminal or link exit.
    return Math.max(this.running.size, this.unended.size + this.linkEnds.size);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const link of this.links.values()) link.stop();
    try {
      await Promise.all([this.terminals.stop(), Promise.allSettled([...this.linkEnds])]);
    } finally {
      // A login that outlived the stop's wait is over for every controller all the same.
      for (const end of this.unended) end();
      this.unended.clear();
    }
  }
}
