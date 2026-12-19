import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { spawn as spawnPty } from "node-pty";
import type { RemoteAgentSignIn, RemoteAgentSignInOutcome, RemoteAgentsList } from "@zeros/protocol/remote-agents";
import type { TerminalChange, TerminalQuery } from "../../../shared/remote-terminal-contract";
import { openCodeRuntime } from "../agents/adapters/opencode/runtime";
import { HOST_LOGIN_COMMANDS } from "./agent-cli";
import type { HostSignInTarget } from "./agent-inventory";
import { verifiedExecutable } from "./pinned-executable";
import type { HostSignInProvider } from "./operation-params";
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
export function hostSignInEnvironment(target: Pick<HostSignInTarget, "path" | "homes">, browser: string,
  platform: NodeJS.Platform = process.platform, ambient: NodeJS.ProcessEnv = process.env): Record<string, string> | null {
  if (platform === "win32" || !isAbsolute(browser)) return null;
  return {
    ...target.homes, PATH: target.path,
    ...(ambient.TMPDIR && isAbsolute(ambient.TMPDIR) ? { TMPDIR: ambient.TMPDIR } : {}),
    TERM: "xterm-256color", LANG: "C", BROWSER: browser,
    DISABLE_AUTOUPDATER: "1", OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_DEFAULT_PLUGINS: "1",
  };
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
  platform?: NodeJS.Platform;
  /** Whether a file exists, for the BROWSER program: `existsSync` unless a test injects one. */
  exists?: (file: string) => boolean;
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
  if (provider === "opencode" && runtime.version !== openCodeRuntime.version) return "unsupported";
  const platform = options.platform ?? process.platform;
  if (platform === "win32") return null;
  const directory = await mkdtemp(join(await realpath(tmpdir()), "zeros-sign-in-"));
  const cleanup = () => rm(directory, { recursive: true, force: true, maxRetries: 4 });
  let env: Record<string, string> | null;
  try {
    env = hostSignInEnvironment(target, await noBrowserProgram(directory, options.exists), platform);
  } catch (error) {
    await cleanup().catch(() => undefined);
    throw error;
  }
  if (!env) {
    await cleanup().catch(() => undefined);
    return null;
  }
  const verify = options.verify ?? (file => { verifiedExecutable(file); });
  const spawn = options.spawn ?? ptySpawn;
  const args = [...HOST_SIGN_IN_ARGS[provider]];
  const observed: Observed = { started: false, refused: false };
  const refusal = HOST_SIGN_IN_REFUSALS[provider];
  const shell: IsolatedShell = (cwd, size) => {
    verify(runtime);
    if (runtime.interpreter) verify(runtime.interpreter);
    const pty = runtime.interpreter
      ? spawn(runtime.interpreter.executable, [runtime.executable, ...args], { cwd, env, ...size })
      : spawn(runtime.executable, args, { cwd, env, ...size });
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
  list(params?: { refresh?: boolean }): Promise<RemoteAgentsList>;
  signInTarget(provider: HostSignInProvider): HostSignInTarget | undefined;
  invalidate(): void;
  recordSignIn(provider: HostSignInProvider, outcome: RemoteAgentSignInOutcome): void;
}

const ownerOf = (scope: HostTerminalScope) => JSON.stringify([scope.controllerId, scope.grantEpoch, scope.workspaceId, scope.bindingGeneration]);
/** Sign-in terminals this host issued and still recognizes, for terminal writes a controller sends or retries after one ends. */
const ISSUED_LIMIT = 4096;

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
  private readonly running = new Map<HostSignInProvider, { owner: string; terminalId?: string }>();
  /** Each sign-in terminal this host issued, with when it ended. */
  private readonly issued = new Map<string, Promise<void>>();
  private stopped = false;
  private readonly platform: NodeJS.Platform;
  private readonly log: (line: string) => void;
  /** Settles `ended` for each sign-in whose login hasn't exited. */
  private readonly unended = new Set<() => void>();

  constructor(private readonly inventory: SignInInventory, private readonly options: SignInOptions & { log?: (line: string) => void } = {}) {
    this.platform = options.platform ?? process.platform;
    this.log = options.log ?? (line => console.error(line));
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
    if (current) return current.owner === owner && current.terminalId && this.terminals.has(current.terminalId) ? { terminalId: current.terminalId } : "busy";
    const entry: { owner: string; terminalId?: string } = { owner };
    this.running.set(provider, entry);
    const release = () => { if (this.running.get(provider) === entry) this.running.delete(provider); };
    let prepared: Awaited<ReturnType<typeof prepareHostSignIn>> = null;
    try {
      await this.inventory.list().catch(() => undefined);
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
    return this.terminals.control(scope, command);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    try {
      await this.terminals.stop();
    } finally {
      // A login that outlived the stop's wait is over for every controller all the same.
      for (const end of this.unended) end();
      this.unended.clear();
    }
  }
}
