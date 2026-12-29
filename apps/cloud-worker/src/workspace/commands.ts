import { snapshotObstacle } from "@zeros/protocol/turns";
import { execFile, spawn } from "node:child_process";
import { workerChildEnvironment, mergeGitEnvironment } from "../drivers/shared/agent-environment";
import { WorkspaceError } from "./scope";
import { operationEnvironment } from "../sharing/operation-environment";
import { gitReadSettings } from "@zeros/protocol/git-read-settings";
import type { CloudGithubUnavailableReason } from "@zeros/protocol/cloud-github-connection";
import { githubAuthenticationError, githubAuthenticationMessage, githubFailureReasonIn } from "../credentials/github-failure";

export interface CommandOptions {
  input?: string | Uint8Array;
  readOnly?: boolean;
  maxBuffer?: number;
  timeout?: number;
  allowExitCodes?: number[];
  onSnapshotObstacle?: (path: string) => void;
  /** Keep stdout as bytes (`bytes`), for a blob that is not text. */
  binary?: boolean;
  signal?: AbortSignal;
}
export interface CommandResult { stdout: string; code: number; bytes?: Buffer }
export type CommandRunner = (program: "git" | "gh", args: string[], options?: CommandOptions) => Promise<CommandResult>;

/** Why a Git command failed, as a closed detail. Raw Git output never leaves the worker. */
export const GIT_FAILURE_DETAILS = ["credential_missing", "auth_rejected", "permission_denied", "repository_not_found", "protected_branch",
  "hook_declined", "remote_rejected", "network", "timeout", "other"] as const;
export type GitFailureDetail = typeof GIT_FAILURE_DETAILS[number];
const GIT_FAILURE_PATTERNS: Array<[RegExp, GitFailureDetail]> = [
  [/could not read (?:Username|Password)|terminal prompts disabled|credential helper .* told us to quit/i, "credential_missing"],
  [/Authentication failed|Invalid username or password|HTTP Basic: Access denied/i, "auth_rejected"],
  [/Permission to \S+ denied|Write access to repository not granted|returned error: 403/i, "permission_denied"],
  [/Repository not found|returned error: 404/i, "repository_not_found"],
  [/GH006|GH013|protected branch/i, "protected_branch"],
  [/pre-receive hook declined/i, "hook_declined"],
  [/\[rejected\]|\[remote rejected\]|non-fast-forward|fetch first/i, "remote_rejected"],
  [/Could not resolve host|Failed to connect|Connection (?:timed out|refused|reset)|Operation timed out|SSL|TLS/i, "network"],
];
export function gitFailureDetail(stderr: string, error: { killed?: boolean; signal?: string | null } | null): GitFailureDetail {
  if (error?.killed) return "timeout";
  return GIT_FAILURE_PATTERNS.find(([pattern]) => pattern.test(stderr))?.[1] ?? "other";
}
/** GIT_COMMAND_FAILED with its closed detail, and our own fixed copy when the credential broker refused. */
export class GitCommandError extends WorkspaceError {
  constructor(readonly detail: GitFailureDetail, message = "The Git command could not be completed. Check the repository state and try again.",
    /** A push Git refused because the remote branch moved (not a server rule's `[remote rejected]`). Stays in the worker. */
    readonly remoteMoved = false) { super("GIT_COMMAND_FAILED", message); }
}

const DETAIL_FOR_REASON: Record<CloudGithubUnavailableReason, GitFailureDetail> = {
  "connection-required": "credential_missing", "connection-expired": "credential_missing", "connection-changed": "credential_missing",
  "access-denied": "permission_denied", "installation-required": "permission_denied", "installation-suspended": "permission_denied",
  "sso-required": "permission_denied", "source-review-required": "permission_denied", "rate-limited": "network", unavailable: "network",
};
/** A failed Git command's error: a broker refusal (the credential helper printed one of our fixed messages before telling
 * Git to quit) keeps that reason and its copy; anything else is classified from stderr, which never leaves. */
export function gitCommandError(stderr: string, error: { killed?: boolean; signal?: string | null } | null, porcelain = ""): GitCommandError {
  const reason = githubFailureReasonIn(stderr);
  if (reason) return new GitCommandError(DETAIL_FOR_REASON[reason], githubAuthenticationMessage(githubAuthenticationError(reason)));
  // Porcelain puts per-ref rejections on stdout. Classify only their summaries, without URLs or ref names.
  const rejections = [...porcelain.matchAll(/^!\t[^\t\r\n]+\t([^\r\n]+)$/gm)].map(match => match[1]).join("\n");
  const classified = rejections ? `${stderr}\n${rejections}` : stderr;
  return new GitCommandError(gitFailureDetail(classified, error), undefined, /\[rejected\]|non-fast-forward|fetch first|stale info/i.test(classified));
}

/** No shell interpolation and no ambient provider/worker credentials. stderr
 * can contain remote URLs and credentials, so it never crosses the bridge. */
export function commandRunner(cwd: string, wiring: NodeJS.ProcessEnv = {}): CommandRunner {
  return (program, args, options = {}) => new Promise((resolve, reject) => {
    const env = commandEnvironment(wiring, options.readOnly);
    const settings = program === "git" ? gitReadSettings(args).flatMap(([key, value]) => ["-c", `${key}=${value}`]) : [];
    const child = execFile(program, [...settings, ...args], { cwd, env, encoding: "buffer", timeout: options.timeout ?? 30_000, signal: options.signal,
      maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024 }, (error, output, errorOutput) => {
      const code = error && typeof error.code === "number" ? error.code : error ? -1 : 0;
      const stdout = options.binary ? "" : output.toString("utf8"), stderr = errorOutput.toString("utf8");
      if (error && options.onSnapshotObstacle && program === "git" && code > 0 && !error.killed) {
        const path = snapshotObstacle(stderr);
        if (path) options.onSnapshotObstacle(path);
      }
      if (!error || options.allowExitCodes?.includes(code)) resolve({ stdout, code, ...(options.binary ? { bytes: output } : {}) });
      else if (program === "git" && /^(?:Author|Committer) identity unknown$|^fatal: (?:empty ident name|no email was given|unable to auto-detect email address)/m.test(stderr))
        reject(new WorkspaceError("GIT_IDENTITY_REQUIRED", "Reconnect GitHub in Zeros to configure your commit identity, or set a repository-local Git identity."));
      else if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") reject(new WorkspaceError("GIT_OUTPUT_TOO_LARGE", "This result is too large. Select a file to view its changes."));
      else reject(program === "git" ? gitCommandError(stderr, error, args[0] === "push" && args.includes("--porcelain") ? stdout : "")
        : new WorkspaceError("GIT_COMMAND_FAILED", "The Git command could not be completed. Check the repository state and try again."));
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input);
  });
}

export function commandEnvironment(wiring: NodeJS.ProcessEnv, readOnly?: boolean): NodeJS.ProcessEnv {
  const operation = operationEnvironment.getStore();
  const env = operation ? workerChildEnvironment(undefined, mergeGitEnvironment(wiring, operation.git), {}, operation.zeros) : workerChildEnvironment(undefined, wiring);
  env.GIT_TERMINAL_PROMPT = "0"; env.GIT_EDITOR = "true";
  if (readOnly) env.GIT_OPTIONAL_LOCKS = "0";
  return env;
}

/** The NUL-separated records of one reading Git command that `counts` keeps, or null once there are more than `max`: Git
 * is ended there. */
export function gitRecords(cwd: string, args: string[], max: number, counts: (record: Buffer) => boolean, timeoutMs = 30_000): Promise<Buffer[] | null> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, env: commandEnvironment({}, true), stdio: ["ignore", "pipe", "ignore"], timeout: timeoutMs });
    const records: Buffer[] = [];
    let rest = Buffer.alloc(0), over = false;
    child.stdout.on("data", (chunk: Buffer) => {
      if (over) return;
      rest = Buffer.concat([rest, chunk]);
      for (let end = rest.indexOf(0); end >= 0; end = rest.indexOf(0)) {
        const record = Buffer.from(rest.subarray(0, end)); rest = rest.subarray(end + 1);
        if (counts(record)) records.push(record);
        if (records.length > max) { over = true; child.kill("SIGKILL"); return; }
      }
    });
    child.once("error", () => reject(gitCommandError("", null)));
    child.once("close", (code, signal) => over ? resolve(null) : code === 0 ? resolve(records) : reject(gitCommandError("", { signal, killed: signal !== null })));
  });
}

export function safeRef(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 1024 || value.startsWith("-") || /[\0\r\n]/.test(value)) throw new WorkspaceError("VALIDATION_FAILED", "Invalid Git reference.");
  return value;
}

export function boundedInteger(value: unknown, fallback: number, maximum: number, minimum = 0): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) throw new WorkspaceError("VALIDATION_FAILED", "Invalid result limit.");
  return value;
}
