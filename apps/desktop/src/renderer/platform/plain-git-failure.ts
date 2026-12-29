import { isGitErrorShape } from "./git";

export interface PlainGitFailure {
  /** One sentence: what went wrong and what to do next. */
  summary: string;
  /** The raw text (it can name workspace ids and paths): for the log and the error toast's Copy icon. */
  detail: string;
  /** Whether the summary came from the engine or a recognised failure. */
  known: boolean;
}

export interface PlainGitFailureOptions {
  /** Cloud workspaces run on their own machine: advice about this Mac's
   *  folders, permissions or Git installation does not apply there. */
  cloud?: boolean;
}

type Known = readonly [pattern: RegExp, summary: string, localOnly: boolean];

/** Signatures of common Git, OS and engine failures, most specific first.
 * They match error wording, not names: a branch called `fix/timeout` or a
 * deleted file's path must not read as a timeout or a missing folder. */
const KNOWN: readonly Known[] = [
  [/detected dubious ownership|\bdubious_ownership\b/i, "Git doesn't trust this folder's owner. Allow it with git config --global --add safe.directory, then refresh.", true],
  [/fatal: (?:not a git repository|gitfile does not point to a valid repository)|\bnot_a_repository\b/i, "This folder is no longer a Git repository. Locate the workspace again or remove it.", false],
  [/index\.lock'?: File exists|another git process seems to be running/i, "Another Git process is using this repository. Wait a moment, then refresh.", false],
  [/spawn git ENOENT|git: command not found/i, "Git isn't available. Install Git (on a Mac, the Xcode Command Line Tools), then restart Zeros.", true],
  [/ENOENT[^\n]*\b(?:chdir|uv_cwd)\b|\bcannot change to '/i, "The workspace folder can't be found. Locate it or restore it from Archived.", true],
  [/\bEACCES\b|\bEPERM\b|Permission denied\b/i, "Zeros doesn't have permission to read this folder. Check its permissions, then refresh.", true],
  [/Request timeout: engine disconnected|\bECONNREFUSED\b|\bsocket hang up\b/i, "Zeros lost its connection to its engine. Restart Zeros if this keeps happening.", true],
  [/\bETIMEDOUT\b|\btimed out\b/i, "Git took too long to answer. Refresh to try again.", false],
];

/** Engine GitError codes that already say what went wrong. */
const CODES: Readonly<Record<string, readonly [summary: string, localOnly: boolean]>> = {
  NOT_A_REPO: ["This folder is no longer a Git repository. Locate the workspace again or remove it.", false],
  WORKTREE_MISSING: ["The workspace folder can't be found. Locate it or restore it from Archived.", true],
  WORKTREE_NOT_FOUND: ["The workspace folder can't be found. Locate it or restore it from Archived.", true],
  MERGE_IN_PROGRESS: ["A merge is in progress in this workspace. Finish or abort it, then try again.", false],
  REBASE_IN_PROGRESS: ["A rebase is in progress in this workspace. Finish or abort it, then try again.", false],
  NETWORK_ERROR: ["Zeros couldn't reach the remote. Check your connection, then try again.", false],
  NOT_AUTHENTICATED: ["Git needs you to sign in to the remote. Sign in, then try again.", false],
};

/** Credentials in a remote URL never reach the log or the clipboard. */
function redact(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1***@");
}

function rawText(err: unknown): string {
  if (isGitErrorShape(err)) {
    // The engine's redacted stderr, not the cause's raw message.
    const stderr = typeof err.context?.stderr === "string" ? err.context.stderr.trim() : "";
    return redact(`${err.message ?? err.code}${stderr && !err.message?.includes(stderr) ? `\n${stderr}` : ""}`);
  }
  if (err instanceof Error) return redact(err.message);
  if (typeof err === "string") return redact(err);
  try {
    return redact(JSON.stringify(err) ?? String(err));
  } catch {
    return String(err);
  }
}

/** Signs of raw tool or program output rather than a sentence for people. */
const RAW = [
  /\b(?:fatal|error|usage|hint|warning):/i,
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\bws[_-][0-9a-z]{3,}\b|\b[0-9a-f]{40}\b/i,
  /^[A-Z][A-Z0-9_]{3,}(?::|$)/,
  /^Request timeout:/,
  /^git\s|\bCommand failed\b|\bfailed with exit\b|\bexit(?:ed)? (?:code|status)?\s*\d+/i,
  /(?:^|[\s'"`(=])(?:\/|~\/)[\w.@-]+\//,
  /\b[a-z]+_[a-z0-9_]+\b/,
  /\b(?:undefined|null|NaN)\b|Cannot read propert|is not a function|is not defined/,
  /\bBridge\b/,
];

/** Engine and cloud messages that are already a readable sentence: one line,
 * short, with no raw output, paths, ids or code tokens. Shown as written. */
function readable(message: string): boolean {
  return message.length > 0 && message.length <= 200 && !message.includes("\n") && !RAW.some((pattern) => pattern.test(message));
}

/** Turn a Git or engine failure into a sentence people can act on. The
 * engine's remediation wins; known failures get their own next step; a
 * message that is already a readable sentence is kept; anything else reads as
 * `fallback`, with the raw text kept as `detail`. */
export function plainGitFailure(err: unknown, fallback: string, options: PlainGitFailureOptions = {}): PlainGitFailure {
  const detail = rawText(err);
  if (isGitErrorShape(err) && err.remediation) return { summary: err.remediation, detail, known: true };
  const coded = isGitErrorShape(err) ? CODES[err.code] : undefined;
  if (coded && !(coded[1] && options.cloud)) return { summary: coded[0], detail, known: true };
  for (const [pattern, summary, localOnly] of KNOWN) {
    if (localOnly && options.cloud) continue;
    if (pattern.test(detail)) return { summary, detail, known: true };
  }
  const message = isGitErrorShape(err) ? err.message : err instanceof Error ? err.message : typeof err === "string" ? err : "";
  if (message && readable(message)) return { summary: redact(message), detail, known: true };
  return { summary: fallback, detail, known: false };
}
