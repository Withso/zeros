import { isGitErrorShape } from "./git";

export interface PlainGitFailure {
  /** One sentence: what went wrong and what to do next. */
  summary: string;
  /** The raw text (it can name workspace ids and paths): for the log and Copy details. */
  detail: string;
  /** Whether the summary came from the engine or a recognised failure. */
  known: boolean;
}

/** Common Git and engine failures, most specific first. */
const KNOWN: ReadonlyArray<readonly [RegExp, string]> = [
  [/dubious ownership/i, "Git doesn't trust this folder's owner. Allow it with git config --global --add safe.directory, then refresh."],
  [/not a git repository/i, "This folder is no longer a Git repository. Locate the workspace again or remove it."],
  [/index\.lock|another git process/i, "Another Git process is using this repository. Wait a moment, then refresh."],
  [/spawn git ENOENT|git: command not found|git is not installed/i, "Git isn't available. Install Git (on a Mac, the Xcode Command Line Tools), then restart Zeros."],
  [/ENOENT|no such file or directory|cannot change to/i, "The workspace folder can't be found. Locate it or restore it from Archived."],
  [/EACCES|EPERM|permission denied|operation not permitted/i, "Zeros doesn't have permission to read this folder. Check its permissions, then refresh."],
  [/engine disconnected|not connected|ECONNREFUSED|socket hang up/i, "Zeros lost its connection to its engine. Restart Zeros if this keeps happening."],
  [/timed? ?out|timeout/i, "Git took too long to answer. Refresh to try again."],
];

function rawText(err: unknown): string {
  if (isGitErrorShape(err)) {
    const cause = err.causeMessage && err.causeMessage !== err.message ? `\n${err.causeMessage}` : "";
    return `${err.message ?? err.code}${cause}`;
  }
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err) ?? String(err);
  } catch {
    return String(err);
  }
}

/** Turn a Git or engine failure into a sentence people can act on. The
 * engine's remediation wins; known failures get their own next step; anything
 * else reads as `fallback`, with the raw text kept as `detail`. */
export function plainGitFailure(err: unknown, fallback: string): PlainGitFailure {
  const detail = rawText(err);
  if (isGitErrorShape(err) && err.remediation) return { summary: err.remediation, detail, known: true };
  for (const [pattern, summary] of KNOWN) if (pattern.test(detail)) return { summary, detail, known: true };
  return { summary: fallback, detail, known: false };
}
