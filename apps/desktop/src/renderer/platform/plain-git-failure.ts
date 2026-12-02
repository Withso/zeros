import { isGitErrorShape } from "./git";

export interface PlainGitFailure {
  /** One sentence: what went wrong and what to do next. */
  summary: string;
  /** The raw text (it can name workspace ids and paths): for the log and Copy details. */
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
  [/detected dubious ownership/i, "Git doesn't trust this folder's owner. Allow it with git config --global --add safe.directory, then refresh.", true],
  [/fatal: not a git repository/i, "This folder is no longer a Git repository. Locate the workspace again or remove it.", false],
  [/index\.lock'?: File exists|another git process seems to be running/i, "Another Git process is using this repository. Wait a moment, then refresh.", false],
  [/spawn git ENOENT|git: command not found/i, "Git isn't available. Install Git (on a Mac, the Xcode Command Line Tools), then restart Zeros.", true],
  [/ENOENT[^\n]*\b(?:chdir|uv_cwd)\b|\bcannot change to '/i, "The workspace folder can't be found. Locate it or restore it from Archived.", true],
  [/\bEACCES\b|\bEPERM\b|Permission denied\b/i, "Zeros doesn't have permission to read this folder. Check its permissions, then refresh.", true],
  [/Request timeout: engine disconnected|\bECONNREFUSED\b|\bsocket hang up\b/i, "Zeros lost its connection to its engine. Restart Zeros if this keeps happening.", true],
  [/\bETIMEDOUT\b|\btimed out\b/i, "Git took too long to answer. Refresh to try again.", false],
];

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

/** Engine and cloud messages that are already a readable sentence: one line,
 * no Git output prefixes, no internal ids. Shown as written. */
function readable(message: string): boolean {
  return message.length > 0 && message.length <= 200 && !message.includes("\n") &&
    !/\b(?:fatal|error|usage|hint|warning):/i.test(message) &&
    !/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\bws[_-][0-9a-z]{3,}\b|\b[0-9a-f]{40}\b/i.test(message) &&
    !/^[A-Z][A-Z0-9_]{3,}(?::|$)/.test(message) &&
    !/^Request timeout:/.test(message);
}

/** Turn a Git or engine failure into a sentence people can act on. The
 * engine's remediation wins; known failures get their own next step; a
 * message that is already a readable sentence is kept; anything else reads as
 * `fallback`, with the raw text kept as `detail`. */
export function plainGitFailure(err: unknown, fallback: string, options: PlainGitFailureOptions = {}): PlainGitFailure {
  const detail = rawText(err);
  if (isGitErrorShape(err) && err.remediation) return { summary: err.remediation, detail, known: true };
  for (const [pattern, summary, localOnly] of KNOWN) {
    if (localOnly && options.cloud) continue;
    if (pattern.test(detail)) return { summary, detail, known: true };
  }
  const message = isGitErrorShape(err) ? err.message : err instanceof Error ? err.message : typeof err === "string" ? err : "";
  if (message && readable(message)) return { summary: message, detail, known: true };
  return { summary: fallback, detail, known: false };
}
