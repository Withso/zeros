// Zeros-owned git credential broker.
//
// Git receives credentials through its native credential-helper protocol. The
// helper is host-scoped on each invocation and reads the current credential
// from this same-user unix socket, so for GIT no token is written into a remote
// URL, process argument, git config file, or child-process environment.
//
// `gh` is the documented exception: the GitHub CLI has no credential-helper or
// askpass equivalent, so the only way to hand it a token is `GH_TOKEN` in its
// environment — which any child of that process can read. The `gh` shim below
// therefore fetches the token per invocation and exports it only for gh's own
// API subcommands, excluding the ones that execute arbitrary scripts
// (extensions, aliases, completions) and gh's own auth management.

import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { createServer, type Server, type ServerResponse } from "node:http";
import { accessSync, constants as fsConstants, realpathSync, statSync } from "node:fs";
import { chmod, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { assertPrivateDirectory, createPrivateDirectory, createRunDirectory } from "../env/private-directory";
import { withoutZshFolder, withZshFolder, writeZshFolder } from "../env/shell-path-front";

export interface GitCredentialRequest {
  contextId: string;
  protocol: "http" | "https";
  /** Lowercase hostname without a port. */
  host: string;
  /** Hostname plus an optional port, exactly as Git supplied it. */
  authority: string;
  /** Optional URL username and path used by host helpers with useHttpPath. */
  username?: string;
  path?: string;
}

export interface GitCredential {
  username: string;
  password: string;
  /** Unix epoch seconds, understood by Git 2.40+. */
  passwordExpiryUtc?: number;
}

export interface GitCredentialSource {
  /** A synchronous, secret-free routing decision. */
  supports(request: GitCredentialRequest): boolean;
  /** Optional async ownership check. Returning true keeps the request
   * fail-closed even when the selected method has no usable credential yet;
   * returning false preserves the user's ambient helper chain. */
  shouldHandle?(request: GitCredentialRequest): Promise<boolean>;
  getCredential(request: GitCredentialRequest): Promise<GitCredential | null>;
  /** Non-secret identity of the credential used when an invocation starts. */
  credentialFingerprint?(request: GitCredentialRequest): Promise<string | null>;
  /** Rotate a credential after the remote explicitly rejects that exact
   * fingerprint. Returns true only when retrying can read a different value. */
  refreshAfterAuthenticationFailure?(
    request: GitCredentialRequest,
    rejectedFingerprint: string,
  ): Promise<boolean>;
}

export interface GitCredentialInvocation {
  gitConfigArgs: string[];
  env: Record<string, string>;
  request: GitCredentialRequest;
  credentialFingerprint: string | null;
  /** Releases an invocation-scoped credential grant. */
  release?(): void;
  /** Extends a live grant during a clone or before an authentication retry. */
  renew?(): void;
}

/** Whose GitHub login Local agents and terminals use. `zeros` routes them
 * through the selected Zeros method; `own` leaves them on the person's own
 * Git and GitHub CLI login, and the broker then serves only engine-issued
 * grants. */
export type AgentGitCredentials = "own" | "zeros";

export interface AmbientGitCredentialOptions {
  /** Trusted, absolute Git executable selected before agent admission. */
  gitBinary: string;
  /** Canonical host HOME whose human-owned credential helpers are consulted. */
  home: string;
  xdgConfigHome?: string;
}

export interface GitCredentialShellEnvironment {
  env: Record<string, string>;
}

let credentialSource: GitCredentialSource | null = null;
let broker: GitCredentialBroker | null = null;
let brokerStart: Promise<GitCredentialBroker> | null = null;
let agentGitCredentials: AgentGitCredentials = "zeros";

const GRANT_LIFETIME_MS = 5 * 60_000;
const MAX_ACTIVE_GRANTS = 256;

export function setAgentGitCredentials(mode: AgentGitCredentials): void {
  agentGitCredentials = mode;
}

export function agentGitCredentialsMode(): AgentGitCredentials {
  return agentGitCredentials;
}

function isCredentialBrokerEnvName(name: string): boolean {
  return name.startsWith("ZEROS_GIT_AUTH_") || name.startsWith("ZEROS_REAL_");
}

/** In `own` mode, an agent or terminal environment without broker
 * coordinates or a shim directory on PATH. Unchanged in `zeros` mode. */
export function withoutAgentGitCredentialBroker(
  env: Record<string, string>,
): Record<string, string> {
  if (agentGitCredentials !== "own") return env;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(withoutZshFolder(env))) {
    if (!isCredentialBrokerEnvName(name)) out[name] = value;
  }
  if (out.PATH !== undefined) out.PATH = withoutCredentialShimDirectories(out.PATH);
  return out;
}

/** Codex runs commands in a login shell, which puts the system's folders in front of the shims. With zsh, a folder of its
 * own puts them first again after the person's files. Unchanged without the shims. */
export function withLoginShellShims(env: Record<string, string>): Record<string, string> {
  const helper = env.ZEROS_GIT_AUTH_HELPER;
  return helper && process.platform !== "win32" ? withZshFolder(env, path.dirname(helper)) : env;
}

/** Install the process-local source used by the engine's broker. No credential
 *  is read until Git invokes the helper. */
export function setGitCredentialSource(
  source: GitCredentialSource | null,
): void {
  credentialSource = source;
}

export function setGitCredentialSourceForTesting(
  source: GitCredentialSource | null,
): void {
  setGitCredentialSource(source);
}

function safeProtocol(value: string | null): "http" | "https" | null {
  return value === "http" || value === "https" ? value : null;
}

function parseAuthority(
  protocol: "http" | "https",
  authority: string,
): { host: string; authority: string } | null {
  if (
    !authority ||
    authority.length > 300 ||
    /[\s/\\@?#\0\r\n]/.test(authority)
  ) {
    return null;
  }
  try {
    const parsed = new URL(`${protocol}://${authority}`);
    if (!parsed.hostname || parsed.username || parsed.password) return null;
    return {
      host: parsed.hostname.toLowerCase(),
      authority: parsed.host.toLowerCase(),
    };
  } catch {
    return null;
  }
}

function safeCredentialValue(value: string): boolean {
  return value.length > 0 && !/[\0\r\n]/.test(value);
}

function optionalCredentialField(
  value: string | null,
  maximum: number,
): string | undefined {
  if (!value) return undefined;
  if (value.length > maximum || /[\0\r\n]/.test(value)) return undefined;
  return value;
}

function sameCredentialRequest(
  left: GitCredentialRequest,
  right: GitCredentialRequest,
): boolean {
  return (
    left.contextId === right.contextId &&
    left.protocol === right.protocol &&
    left.host === right.host &&
    left.authority === right.authority &&
    (left.username ?? "") === (right.username ?? "") &&
    (left.path ?? "") === (right.path ?? "")
  );
}

/** Git runs a `credential.*.helper` value through `sh -c` as soon as it contains
 *  whitespace, so an unquoted path under a TMPDIR with a space silently became
 *  two words — and the URL-scoped reset beside it then left the host with NO
 *  helper at all, turning a working credential into a hard auth failure. The `!`
 *  prefix makes the shell form explicit and the quoting unambiguous. */
function shellQuotedHelper(helperPath: string): string {
  return `!'${helperPath.replaceAll("'", `'\\''`)}'`;
}

async function ensureBroker(): Promise<GitCredentialBroker> {
  if (broker) return broker;
  if (!brokerStart) {
    brokerStart = GitCredentialBroker.start().then(
      (started) => {
        broker = started;
        return started;
      },
      (error) => {
        brokerStart = null;
        throw error;
      },
    );
  }
  return brokerStart;
}

/** Prepare one network git invocation. The source decides whether Zeros owns
 *  this host/method; unsupported hosts retain the user's normal helper chain. */
export async function prepareGitCredentialInvocation(
  request: GitCredentialRequest,
  options: {
    ambient?: AmbientGitCredentialOptions;
  } = {},
): Promise<GitCredentialInvocation | null> {
  const source = credentialSource;
  const sourceOwns =
    source?.supports(request) &&
    (!source.shouldHandle || (await source.shouldHandle(request)));
  if (!sourceOwns && !options.ambient) return null;
  const activeBroker = await ensureBroker();
  assertPrivateDirectory(activeBroker.helpersDir);
  if (sourceOwns && source) {
    const credentialFingerprint = source.credentialFingerprint
      ? await source.credentialFingerprint(request)
      : null;
    return agentGitCredentials === "own"
      ? activeBroker.sourceGrantInvocation(request, credentialFingerprint)
      : activeBroker.invocation(request, credentialFingerprint);
  }
  if (!options.ambient) return null;
  const credential = await readAmbientGitCredential(
    request,
    options.ambient,
    activeBroker.helpersDir,
  );
  if (!credential) return null;
  return activeBroker.grantInvocation(request, credential);
}

/** Whether the person's Zeros sign-in currently has a credential for this
 * host. Ambient helpers are not consulted. The value never leaves here. */
export async function hasZerosGitCredential(
  request: GitCredentialRequest,
): Promise<boolean> {
  const source = credentialSource;
  try {
    if (!source?.supports(request)) return false;
    if (source.shouldHandle && !(await source.shouldHandle(request))) return false;
    return (await source.getCredential(request)) !== null;
  } catch {
    return false;
  }
}

/** Give the same source that owns the broker a chance to replace a rejected
 * credential. The fingerprint is safe to retain in an invocation; raw secrets
 * never enter command arguments, errors, or the child environment. */
export async function refreshGitCredentialAfterAuthenticationFailure(
  invocation: GitCredentialInvocation,
): Promise<boolean> {
  const source = credentialSource;
  if (
    !source?.refreshAfterAuthenticationFailure ||
    !invocation.credentialFingerprint ||
    !source.supports(invocation.request)
  ) {
    return false;
  }
  try {
    const refreshed = await source.refreshAfterAuthenticationFailure(
      invocation.request,
      invocation.credentialFingerprint,
    );
    if (refreshed) invocation.renew?.();
    return refreshed;
  } catch {
    return false;
  }
}

function isCredentialShimDirectory(directory: string): boolean {
  return path.basename(directory).startsWith("zeros-git-auth-");
}

export function withoutCredentialShimDirectories(pathValue: string): string {
  return pathValue.split(path.delimiter).filter((directory) => {
    if (isCredentialShimDirectory(directory)) return false;
    try {
      return !isCredentialShimDirectory(realpathSync(directory));
    } catch {
      return true;
    }
  }).join(path.delimiter);
}

/** A terminal may inherit an older broker's shim directly, through a
 * symlinked directory or executable, or as a copy. Resolve it and recognize
 * the broker's own directory, or a regular file of exactly a shim script's
 * size (Git binaries are megabytes). Nothing is opened, so a FIFO or device on
 * PATH cannot block this synchronous check; a shim this misses is still
 * refused by its own recursion guard. */
function isCredentialShim(candidate: string): boolean {
  const resolved = realpathSync(candidate);
  if (isCredentialShimDirectory(path.dirname(resolved))) return true;
  const info = statSync(resolved);
  return info.isFile() && credentialShimSizes().has(info.size);
}

/** Test seam: the exact shim scripts this engine version writes. */
export function credentialShimScriptsForTesting(): { git: string; gh: string } {
  return { git: GIT_SHIM_SCRIPT, gh: GH_SHIM_SCRIPT };
}

let shimSizes: ReadonlySet<number> | undefined;
function credentialShimSizes(): ReadonlySet<number> {
  return (shimSizes ??= new Set([
    Buffer.byteLength(GIT_SHIM_SCRIPT, "utf8"),
    Buffer.byteLength(GH_SHIM_SCRIPT, "utf8"),
  ]));
}

function findExecutable(name: string, pathValue: string, skipCredentialShims = false): string | null {
  for (const directory of pathValue.split(path.delimiter)) {
    if (!directory) continue;
    const candidate = path.join(directory, name);
    try {
      accessSync(candidate, fsConstants.X_OK);
      if (skipCredentialShims && isCredentialShim(candidate)) continue;
      return candidate;
    } catch {
      /* next PATH entry */
    }
  }
  return null;
}

/** Engine-owned Local processes already apply their credential policy. They
 * must reach the binary directly even when launched inside an agent shell. */
export function findLocalGitExecutable(pathValue: string): string | null {
  return findExecutable(process.platform === "win32" ? "git.exe" : "git", withoutCredentialShimDirectories(pathValue), true);
}

const AMBIENT_CREDENTIAL_OUTPUT_LIMIT = 1024 * 1024;

function ambientCredentialEnvironment(
  options: AmbientGitCredentialOptions,
  cwd: string,
): Record<string, string> {
  if (
    !path.isAbsolute(options.gitBinary) ||
    options.gitBinary.includes("\0") ||
    !path.isAbsolute(options.home) ||
    options.home.includes("\0") ||
    (options.xdgConfigHome !== undefined &&
      (!path.isAbsolute(options.xdgConfigHome) ||
        options.xdgConfigHome.includes("\0")))
  ) {
    throw new Error("ambient Git credential configuration is invalid");
  }
  const allowed = [
    "DBUS_SESSION_BUS_ADDRESS",
    "DISPLAY",
    "LANG",
    "LC_ALL",
    "LOGNAME",
    "TMPDIR",
    "USER",
    "WAYLAND_DISPLAY",
    "XDG_DATA_HOME",
    "XDG_RUNTIME_DIR",
  ] as const;
  const env: Record<string, string> = {
    HOME: options.home,
    PATH:
      process.env.PATH ??
      "/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    GCM_INTERACTIVE: "Never",
    // Only the person's own settings count, not those of a repository around this folder.
    GIT_CEILING_DIRECTORIES: path.dirname(cwd),
    GIT_ASKPASS: "/usr/bin/false",
    GIT_TERMINAL_PROMPT: "0",
    SSH_ASKPASS: "/usr/bin/false",
  };
  if (options.xdgConfigHome) env.XDG_CONFIG_HOME = options.xdgConfigHome;
  for (const name of allowed) {
    const value = process.env[name];
    if (value && !value.includes("\0")) env[name] = value;
  }
  return env;
}

function parseAmbientCredential(
  stdout: string,
  request: GitCredentialRequest,
): GitCredential | null {
  if (Buffer.byteLength(stdout) > AMBIENT_CREDENTIAL_OUTPUT_LIMIT) return null;
  const fields = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    if (!line) continue;
    const separator = line.indexOf("=");
    if (separator <= 0) return null;
    const key = line.slice(0, separator);
    const value = line.slice(separator + 1);
    if (!/^[a-z_][a-z0-9_]{0,63}$/i.test(key) || /[\0\r\n]/.test(value)) {
      return null;
    }
    fields.set(key, value);
  }
  const username = fields.get("username") ?? request.username ?? "";
  const password = fields.get("password") ?? "";
  if (!safeCredentialValue(username) || !safeCredentialValue(password)) {
    return null;
  }
  const rawExpiry = fields.get("password_expiry_utc");
  const passwordExpiryUtc =
    rawExpiry === undefined ? undefined : Number(rawExpiry);
  if (
    passwordExpiryUtc !== undefined &&
    (!Number.isSafeInteger(passwordExpiryUtc) || passwordExpiryUtc <= 0)
  ) {
    return null;
  }
  return {
    username,
    password,
    ...(passwordExpiryUtc !== undefined ? { passwordExpiryUtc } : {}),
  };
}

/** Resolve the user's ordinary global/system helper chain outside any
 * repository. The remote must already have been admitted by the caller. This
 * keeps repository-local helpers and includes from becoming an engine
 * confused deputy while retaining Keychain/libsecret/GCM parity. */
async function readAmbientGitCredential(
  request: GitCredentialRequest,
  options: AmbientGitCredentialOptions,
  cwd: string,
): Promise<GitCredential | null> {
  const input = [
    `protocol=${request.protocol}`,
    `host=${request.authority}`,
    ...(request.username ? [`username=${request.username}`] : []),
    ...(request.path ? [`path=${request.path}`] : []),
    "",
  ].join("\n");
  return new Promise((resolve) => {
    const child = execFile(
      options.gitBinary,
      ["credential", "fill"],
      {
        cwd,
        encoding: "utf8",
        env: ambientCredentialEnvironment(options, cwd),
        timeout: 10_000,
        killSignal: "SIGKILL",
        maxBuffer: AMBIENT_CREDENTIAL_OUTPUT_LIMIT,
      },
      (error, stdout) => {
        // Credential helper diagnostics can contain secrets. Treat every
        // failure as an unavailable ambient credential and never propagate or
        // log its stderr across the broker boundary.
        resolve(error ? null : parseAmbientCredential(stdout, request));
      },
    );
    child.stdin?.end(input);
  });
}

/** Non-interactive check for the person's own GitHub login in their global
 * and system Git helpers. Runs outside any repository and discards the
 * credential it reads. */
export async function hasAmbientGitHubCredential(
  options: AmbientGitCredentialOptions,
): Promise<boolean> {
  let cwd: string | null = null;
  try {
    cwd = createPrivateDirectory("zeros-git-login-");
    const credential = await readAmbientGitCredential(
      {
        contextId: "probe:own-login",
        protocol: "https",
        host: "github.com",
        authority: "github.com",
      },
      options,
      cwd,
    );
    return credential !== null;
  } catch {
    return false;
  } finally {
    if (cwd) await rm(cwd, { recursive: true, force: true }).catch(() => {});
  }
}

/** Prepare a workspace shell/agent PATH shim.
 *
 * The parent shell receives socket coordinates and real binary paths, never a
 * credential. The shims fetch the current selected credential only for one
 * `git`/`gh` invocation, allowing later method changes without respawning the
 * terminal.
 */
export async function prepareGitCredentialShellEnvironment(
  contextId: string,
  pathValue: string,
): Promise<GitCredentialShellEnvironment | null> {
  const request: GitCredentialRequest = {
    contextId,
    protocol: "https",
    host: "github.com",
    authority: "github.com",
  };
  // Install the shims even while the selected method is temporarily missing a
  // credential. A terminal can outlive a browser/CLI login or a method switch;
  // fetching from the broker on each invocation lets that existing terminal
  // observe the new selection without being respawned.
  if (!credentialSource?.supports(request)) return null;
  const activeBroker = await ensureBroker();
  // A Local engine may itself be started inside a terminal whose PATH already
  // contains a different broker. Never make that shim our "real" executable,
  // or its inherited ZEROS_REAL_* path would exec itself indefinitely.
  const shellPath = withoutCredentialShimDirectories(pathValue);
  const realGit = findExecutable("git", shellPath, true);
  if (!realGit) return null;
  const realGh = findExecutable("gh", shellPath, true);
  return {
    env: {
      ZEROS_GIT_AUTH_CONTEXT: contextId,
      ZEROS_GIT_AUTH_SOCKET: activeBroker.socketPath,
      // A plain path: consumers may spawn it directly. The git shim adds the
      // shell quoting itself, because only git re-parses the value.
      ZEROS_GIT_AUTH_HELPER: activeBroker.helperPath,
      ZEROS_GIT_AUTH_ASKPASS: activeBroker.askpassPath,
      ZEROS_REAL_GIT_PATH: realGit,
      // Same-host native shells can prove a hard-killed engine cheaply with
      // kill(0).
      ZEROS_GIT_AUTH_BROKER_PID: String(process.pid),
      ZEROS_REAL_GH_PATH: realGh ?? "",
      PATH: `${activeBroker.helpersDir}${path.delimiter}${shellPath}`,
    },
  };
}

/** A Local terminal's environment: the Zeros shims in `zeros` mode, the
 * person's own login in `own` mode. */
export async function terminalGitCredentialEnvironment(
  contextId: string,
  baseEnv: Record<string, string>,
): Promise<Record<string, string>> {
  if (agentGitCredentials === "own") return withoutAgentGitCredentialBroker(baseEnv);
  const prepared = await prepareGitCredentialShellEnvironment(contextId, baseEnv.PATH ?? "");
  return prepared ? { ...baseEnv, ...prepared.env } : baseEnv;
}

export async function closeGitCredentialBroker(): Promise<void> {
  const active =
    broker ?? (brokerStart ? await brokerStart.catch(() => null) : null);
  broker = null;
  brokerStart = null;
  if (active) await active.close();
}

export async function closeGitCredentialBrokerForTesting(): Promise<void> {
  await closeGitCredentialBroker();
}

interface CredentialGrant {
  request: GitCredentialRequest;
  expiresAt: number;
  /** Absent for a source-backed grant, which reads the current source when
   * Git asks so a rotation or the retry after a rejection sees the
   * replacement. */
  credential?: GitCredential;
}

function writeCredential(res: ServerResponse, credential: GitCredential): void {
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(
    [
      `username=${credential.username}`,
      `password=${credential.password}`,
      ...(credential.passwordExpiryUtc !== undefined
        ? [`password_expiry_utc=${credential.passwordExpiryUtc}`]
        : []),
      "",
    ].join("\n"),
  );
}

async function respondFromSource(
  request: GitCredentialRequest,
  res: ServerResponse,
): Promise<void> {
  const source = credentialSource;
  if (!source?.supports(request)) {
    res.statusCode = 204;
    res.end();
    return;
  }
  try {
    const owned = source.shouldHandle
      ? await source.shouldHandle(request)
      : false;
    if (source.shouldHandle && !owned) {
      res.statusCode = 204;
      res.end();
      return;
    }
    const credential = await source.getCredential(request);
    if (!credential) {
      if (owned) {
        // Git's credential protocol recognizes `quit=1` as an instruction
        // to stop the helper chain. This is the terminal-shim equivalent
        // of the URL-scoped empty-helper reset used by direct engine Git:
        // a selected-but-refreshing App/PAT must never borrow a different
        // account from the user's ambient macOS credential helper.
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        res.end("quit=1\n");
      } else {
        res.statusCode = 204;
        res.end();
      }
      return;
    }
    if (
      !safeCredentialValue(credential.username) ||
      !safeCredentialValue(credential.password)
    ) {
      res.statusCode = 500;
      res.end();
      return;
    }
    writeCredential(res, credential);
  } catch {
    // A source error is intentionally opaque. The exception may contain an
    // upstream response or credential metadata and must not cross the
    // same-user helper boundary.
    res.statusCode = 503;
    res.end();
  }
}

class GitCredentialBroker {
  private readonly ambientGrants = new Map<string, CredentialGrant>();

  private constructor(
    private readonly server: Server,
    readonly socketPath: string,
    readonly helpersDir: string,
    readonly helperPath: string,
    readonly askpassPath: string,
  ) {}

  invocation(
    request: GitCredentialRequest,
    credentialFingerprint: string | null,
    grant?: string,
  ): GitCredentialInvocation {
    return {
      // The empty URL-scoped value resets every inherited helper for this host
      // before the Zeros helper is installed. Keeping the reset URL-scoped is
      // important for commands such as `git fetch --all`: one credential must
      // not disable the user's helper for a second authority.
      gitConfigArgs: [
        "-c",
        `credential.${request.protocol}://${request.authority}.helper=`,
        "-c",
        `credential.${request.protocol}://${request.authority}.helper=${shellQuotedHelper(
          this.helperPath,
        )}`,
      ],
      env: {
        ZEROS_GIT_AUTH_CONTEXT: request.contextId,
        ZEROS_GIT_AUTH_SOCKET: this.socketPath,
        ZEROS_GIT_AUTH_PROTOCOL: request.protocol,
        ZEROS_GIT_AUTH_HOST: request.authority,
        ...(request.username
          ? { ZEROS_GIT_AUTH_USERNAME: request.username }
          : {}),
        ...(request.path ? { ZEROS_GIT_AUTH_PATH: request.path } : {}),
        ...(grant ? { ZEROS_GIT_AUTH_GRANT: grant } : {}),
        GIT_ASKPASS: this.askpassPath,
        GIT_TERMINAL_PROMPT: "0",
      },
      request,
      credentialFingerprint,
      ...(grant
        ? {
            renew: () => {
              const current = this.ambientGrants.get(grant);
              if (current) current.expiresAt = Date.now() + GRANT_LIFETIME_MS;
            },
            release: () => {
              this.ambientGrants.delete(grant);
            },
          }
        : {}),
    };
  }

  private issueGrant(
    request: GitCredentialRequest,
    credential?: GitCredential,
  ): string {
    const now = Date.now();
    for (const [grant, value] of this.ambientGrants) {
      if (value.expiresAt <= now) this.ambientGrants.delete(grant);
    }
    if (this.ambientGrants.size >= MAX_ACTIVE_GRANTS) {
      throw new Error("too many Git credential grants are active");
    }
    const grant = randomBytes(32).toString("hex");
    this.ambientGrants.set(grant, {
      request: { ...request },
      ...(credential ? { credential: { ...credential } } : {}),
      expiresAt: now + GRANT_LIFETIME_MS,
    });
    return grant;
  }

  sourceGrantInvocation(
    request: GitCredentialRequest,
    credentialFingerprint: string | null,
  ): GitCredentialInvocation {
    const grant = this.issueGrant(request);
    return this.invocation(request, credentialFingerprint, grant);
  }

  grantInvocation(
    request: GitCredentialRequest,
    credential: GitCredential,
  ): GitCredentialInvocation {
    if (
      !safeCredentialValue(credential.username) ||
      !safeCredentialValue(credential.password) ||
      (credential.passwordExpiryUtc !== undefined &&
        (!Number.isSafeInteger(credential.passwordExpiryUtc) ||
          credential.passwordExpiryUtc <= 0))
    ) {
      throw new Error("ambient Git credential is invalid");
    }
    return this.invocation(request, null, this.issueGrant(request, credential));
  }

  static async start(): Promise<GitCredentialBroker> {
    const helpersDir = createRunDirectory("zeros-git-auth-", "s");
    const helperPath = path.join(helpersDir, "git-credential-zeros");
    const askpassPath = path.join(helpersDir, "git-askpass-zeros");
    const gitShimPath = path.join(helpersDir, "git");
    const ghShimPath = path.join(helpersDir, "gh");
    // The socket lies beside them in that 0700 directory, because `listen()`
    // creates it with `0777 & ~umask` and the chmod to 0600 lands only
    // afterwards. An unreachable parent closes that window without depending
    // on the umask.
    const socketPath = path.join(helpersDir, "s");

    await writeFile(helperPath, CREDENTIAL_HELPER_SCRIPT, {
      encoding: "utf8",
      mode: 0o700,
    });
    await writeFile(askpassPath, ASKPASS_SCRIPT, {
      encoding: "utf8",
      mode: 0o700,
    });
    await writeFile(gitShimPath, GIT_SHIM_SCRIPT, {
      encoding: "utf8",
      mode: 0o700,
    });
    await writeFile(ghShimPath, GH_SHIM_SCRIPT, {
      encoding: "utf8",
      mode: 0o700,
    });
    await writeZshFolder(helpersDir);

    let owner: GitCredentialBroker | null = null;
    const server = createServer(async (req, res) => {
      if (req.method !== "GET" || !req.url) {
        res.statusCode = 404;
        res.end();
        return;
      }
      const url = new URL(req.url, "http://localhost");
      if (url.pathname === "/health") {
        res.setHeader("Cache-Control", "no-store");
        // A shim in a shell opened before the switch then runs the real Git
        // with the person's own helpers instead of resetting them.
        if (agentGitCredentials === "own") {
          res.setHeader("Content-Type", "text/plain; charset=utf-8");
          res.end("ambient");
          return;
        }
        res.statusCode = 204;
        res.end();
        return;
      }
      if (url.pathname !== "/credential") {
        res.statusCode = 404;
        res.end();
        return;
      }

      const protocol = safeProtocol(url.searchParams.get("protocol"));
      const parsedAuthority = protocol
        ? parseAuthority(protocol, url.searchParams.get("host") ?? "")
        : null;
      const contextId = url.searchParams.get("context") ?? "";
      const rawUsername = url.searchParams.get("username");
      const rawCredentialPath = url.searchParams.get("path");
      const username = optionalCredentialField(rawUsername, 1_024);
      const credentialPath = optionalCredentialField(rawCredentialPath, 16_384);
      const grant = url.searchParams.get("grant") ?? "";
      if (
        !protocol ||
        !parsedAuthority ||
        contextId.length === 0 ||
        contextId.length > 500 ||
        /[\0\r\n]/.test(contextId) ||
        (Boolean(rawUsername) && !username) ||
        (Boolean(rawCredentialPath) && !credentialPath) ||
        (grant !== "" && !/^[0-9a-f]{64}$/.test(grant))
      ) {
        res.statusCode = 400;
        res.end();
        return;
      }

      const request: GitCredentialRequest = {
        contextId,
        protocol,
        ...parsedAuthority,
        ...(username ? { username } : {}),
        ...(credentialPath ? { path: credentialPath } : {}),
      };
      if (grant) {
        const scoped = owner?.ambientGrants.get(grant);
        if (
          !scoped ||
          scoped.expiresAt <= Date.now() ||
          !sameCredentialRequest(scoped.request, request)
        ) {
          owner?.ambientGrants.delete(grant);
          res.statusCode = 403;
          res.end();
          return;
        }
        if (scoped.credential) writeCredential(res, scoped.credential);
        else await respondFromSource(request, res);
        return;
      }
      // In `own` mode agents and terminals use the person's own login; only
      // the engine's own Git invocations hold a grant.
      if (agentGitCredentials === "own") {
        res.statusCode = 403;
        res.end();
        return;
      }
      await respondFromSource(request, res);
    });
    owner = new GitCredentialBroker(
      server,
      socketPath,
      helpersDir,
      helperPath,
      askpassPath,
    );

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
      });
      await chmod(socketPath, 0o600);
      server.unref();
      return owner;
    } catch (error) {
      server.close();
      await rm(helpersDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  async close(): Promise<void> {
    this.ambientGrants.clear();
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
    });
    await rm(this.helpersDir, { recursive: true, force: true }).catch(() => {});
  }
}

const CREDENTIAL_HELPER_SCRIPT = `#!/bin/sh
set -eu

[ "\${1:-}" = "get" ] || exit 0

protocol=""
host=""
username="\${ZEROS_GIT_AUTH_USERNAME:-}"
path="\${ZEROS_GIT_AUTH_PATH:-}"
while IFS='=' read -r key value; do
  [ -n "$key" ] || break
  case "$key" in
    protocol) protocol="$value" ;;
    host) host="$value" ;;
    username) username="$value" ;;
    path) path="$value" ;;
  esac
done

case "$protocol" in
  http|https) ;;
  *) exit 0 ;;
esac
[ -n "$host" ] || exit 0

exec curl --silent --show-error --fail \\
  --connect-timeout 1 \\
  --max-time 5 \\
  --unix-socket "$ZEROS_GIT_AUTH_SOCKET" \\
  --get \\
  --data-urlencode "context=$ZEROS_GIT_AUTH_CONTEXT" \\
  --data-urlencode "protocol=$protocol" \\
  --data-urlencode "host=$host" \\
  --data-urlencode "username=$username" \\
  --data-urlencode "path=$path" \\
  --data-urlencode "grant=\${ZEROS_GIT_AUTH_GRANT:-}" \\
  "http://localhost/credential"
`;

const ASKPASS_SCRIPT = `#!/bin/sh
set -eu

# Git conveys the host it wants ONLY inside the prompt text, e.g.
# "Password for 'https://x-access-token@github.com'". Unlike the URL-scoped
# credential helper, GIT_ASKPASS is process-global and is inherited by every
# child git — so a redirect target, a submodule, or an LFS remote on ANOTHER
# host would otherwise be handed this invocation's GitHub credential. Answer
# only for the authority this invocation was scoped to.
case "\${1:-}" in
  *"://$ZEROS_GIT_AUTH_HOST'"*|*"://$ZEROS_GIT_AUTH_HOST/"*) ;;
  *"@$ZEROS_GIT_AUTH_HOST'"*|*"@$ZEROS_GIT_AUTH_HOST/"*) ;;
  *) exit 1 ;;
esac

credential="$(
  curl --silent --show-error --fail \\
    --connect-timeout 1 \\
    --max-time 5 \\
    --unix-socket "$ZEROS_GIT_AUTH_SOCKET" \\
    --get \\
    --data-urlencode "context=$ZEROS_GIT_AUTH_CONTEXT" \\
    --data-urlencode "protocol=$ZEROS_GIT_AUTH_PROTOCOL" \\
    --data-urlencode "host=$ZEROS_GIT_AUTH_HOST" \\
    --data-urlencode "username=\${ZEROS_GIT_AUTH_USERNAME:-}" \\
    --data-urlencode "path=\${ZEROS_GIT_AUTH_PATH:-}" \\
    --data-urlencode "grant=\${ZEROS_GIT_AUTH_GRANT:-}" \\
    "http://localhost/credential"
)"

case "\${1:-}" in
  *Username*|*username*) printf '%s\\n' "$credential" | sed -n 's/^username=//p' ;;
  *Password*|*password*) printf '%s\\n' "$credential" | sed -n 's/^password=//p' ;;
  *) exit 1 ;;
esac
`;

// Every shim version keeps this exact line: it is how a shim recognises
// another one, wherever it lives and whatever its version.
const SHIM_MARKER = "# Zeros credential shim: shims skip any PATH entry containing this line.";

// A child that keeps PATH but not the broker variables still reaches a shim:
// MCP SDKs, Codex and Cursor start stdio servers with only a few basics. The
// shim then acts as the executable it shadows, the next one on PATH that is
// not a Zeros shim, so two shims on PATH can never exec each other.
const SHIM_PATH_LOOKUP = `zeros_real_on_path() {
  IFS=:
  set -f
  for dir in \${PATH:-}; do
    case "$dir" in
      */zeros-git-auth-*) continue ;;
      /*) ;;
      *) continue ;;
    esac
    candidate="$dir/$1"
    if [ -f "$candidate" ] && [ -x "$candidate" ] &&
      ! LC_ALL=C command -p grep -qxF '${SHIM_MARKER}' "$candidate" 2>/dev/null; then
      printf '%s\\n' "$candidate"
      return 0
    fi
  done
  return 1
}`;

const GIT_SHIM_SCRIPT = `#!/bin/sh
${SHIM_MARKER}
set -eu

${SHIM_PATH_LOOKUP}

real="\${ZEROS_REAL_GIT_PATH:-}"
helper="\${ZEROS_GIT_AUTH_HELPER:-}"
if [ -z "$real" ]; then
  real="$(zeros_real_on_path git)" || {
    printf '%s\\n' "Git is not installed." >&2
    exit 127
  }
fi

# Check before either broker probe or dead-broker fallback. The inode check
# also catches aliases of this script without spawning another process.
if [ "$real" = "$0" ] || [ "$real" -ef "$0" ]; then
  printf '%s\\n' "Zeros Git shim refused a recursive executable." >&2
  exit 126
fi
case "$real" in
  */zeros-git-auth-*/git)
    printf '%s\\n' "Zeros Git shim refused a recursive executable." >&2
    exit 126
    ;;
esac

# Without the broker variables there is no broker to ask.
if [ -z "$helper" ] || [ -z "\${ZEROS_GIT_AUTH_SOCKET:-}" ]; then
  exec "$real" "$@"
fi

# A hard-killed engine can leave this shim and its unix-socket inode on PATH.
# Native same-host shells use a cheap PID liveness check. Consumers in another
# PID namespace probe the projected socket. Only a dead process or
# connection-refused falls back; a timeout/HTTP error retains fail-closed
# broker behavior so a busy engine cannot select another ambient account.
broker_pid="\${ZEROS_GIT_AUTH_BROKER_PID:-}"
if [ -n "$broker_pid" ]; then
  if ! kill -0 "$broker_pid" 2>/dev/null; then
    exec "$real" "$@"
  fi
fi
#
# A broker that answers "ambient" no longer serves agents and terminals: run
# the real Git with the person's own helpers.
set +e
broker_health="$(curl --silent --fail \\
  --connect-timeout 1 \\
  --max-time 2 \\
  --unix-socket "$ZEROS_GIT_AUTH_SOCKET" \\
  "http://localhost/health" 2>/dev/null)"
broker_status="$?"
set -e
if [ "$broker_status" -eq 7 ] || [ "$broker_health" = "ambient" ]; then
  exec "$real" "$@"
fi

# Apply the reset and broker only to github.com. Git's URL matching means a
# GitLab/Bitbucket/self-hosted request in the same command retains its normal
# helper chain. Injecting this for every invocation also covers network access
# hidden behind git-lfs, submodules, aliases, and future Git subcommands.
exec "$real" \\
  -c credential.https://github.com.helper= \\
  -c "credential.https://github.com.helper=!'$helper'" \\
  "$@"
`;

const GH_SHIM_SCRIPT = `#!/bin/sh
${SHIM_MARKER}
set -eu

${SHIM_PATH_LOOKUP}

real="\${ZEROS_REAL_GH_PATH:-}"
if [ -z "$real" ]; then
  real="$(zeros_real_on_path gh)" || {
    printf '%s\\n' "GitHub CLI is not installed." >&2
    exit 127
  }
fi

if [ "$real" = "$0" ] || [ "$real" -ef "$0" ]; then
  printf '%s\\n' "Zeros GitHub CLI shim refused a recursive executable." >&2
  exit 126
fi
case "$real" in
  */zeros-git-auth-*/gh)
    printf '%s\\n' "Zeros GitHub CLI shim refused a recursive executable." >&2
    exit 126
    ;;
esac

# Without the broker variables there is no broker to ask, and a GH_TOKEN the
# caller set for itself stays.
if [ -z "\${ZEROS_GIT_AUTH_SOCKET:-}" ]; then
  exec "$real" "$@"
fi

# Authentication management belongs to the real gh config store. In
# particular, a selected PAT must not become GH_TOKEN for gh-auth-login,
# which would make gh refuse to start its interactive login flow.
#
# The other exempt subcommands run code rather than call the API: an extension,
# an alias, or a completion script is arbitrary user- or repo-supplied shell,
# and gh has no askpass equivalent — a token can only reach it through the
# environment, where any child can read it from /proc/<pid>/environ. Excluding
# them keeps the exported token to gh's own API calls.
case "\${1:-}" in
  auth | extension | extensions | alias | completion | config | help | version)
    unset GH_TOKEN GITHUB_TOKEN
    exec "$real" "$@"
    ;;
esac

# Never fail the user's command because the broker is gone: an engine that was
# SIGKILLed leaves these shims on PATH with no socket behind them, and a hard
# curl error there would brick gh in every already-open terminal. Fall through
# to the real binary and let gh use its own configured auth.
credential="$(
  curl --silent --fail \\
    --unix-socket "\${ZEROS_GIT_AUTH_SOCKET:-/nonexistent}" \\
    --get \\
    --data-urlencode "context=\${ZEROS_GIT_AUTH_CONTEXT:-}" \\
    --data-urlencode "protocol=https" \\
    --data-urlencode "host=github.com" \\
    "http://localhost/credential" 2>/dev/null
)" || credential=""
token="$(printf '%s\\n' "$credential" | sed -n 's/^password=//p')"
if [ -z "$token" ]; then
  if printf '%s\\n' "$credential" | grep -q '^quit=1$'; then
    printf '%s\\n' "No usable credential is available for the selected GitHub authentication method." >&2
    exit 1
  fi
  exec "$real" "$@"
fi

GH_TOKEN="$token" exec "$real" "$@"
`;
