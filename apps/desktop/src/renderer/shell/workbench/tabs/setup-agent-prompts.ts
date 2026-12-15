// "Write with agent" and "Fix with agent" in the Setup tab. These COMPOSE a
// brief that lands in the composer (ENQUEUE_COMPOSER_APPEND); the person
// reviews, edits and sends it. Nothing is sent automatically.
//
// Setup commands resolve from the repository's settings on the main checkout,
// which an agent in a workspace does not edit. The brief asks for a committed
// script file instead, the same on this Mac and in the cloud, and for the one
// command the person then saves in the repository's Setup settings.

/** Enough of a failed log to show the error without flooding the composer. */
export const SETUP_LOG_TAIL_LINES = 200;

// Terminal escape sequences are the input being stripped here.
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;

/** The last `limit` lines of a terminal log as plain text, trailing blanks dropped. */
export function setupLogTail(log: string, limit = SETUP_LOG_TAIL_LINES): string {
  const lines = log.replace(ANSI, "").replace(/\r\n?/g, "\n").split("\n");
  while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
  return lines.slice(-limit).join("\n");
}

function fence(text: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const ticks = "`".repeat(longest + 1);
  return `${ticks}\n${text}\n${ticks}`;
}

const SAVE_STEP =
  "Then tell me the one command to save as the repository's setup command in Zeros (Settings, the project's Scripts section), for example `bash scripts/setup.sh`. Don't edit Zeros settings files yourself.";

export function buildWriteSetupPrompt(): string {
  return [
    "This repository has no setup script. A setup script runs in every new workspace to get it ready: install dependencies, prepare env files, fetch submodules.",
    "Inspect the repository (lockfiles and package managers, `.env` examples, submodules, the README and contributing docs) and write an idempotent setup script, for example `scripts/setup.sh`. It must be safe to run more than once, need no prompts, and fail with a clear message.",
    "Run it in this workspace to check it works.",
    SAVE_STEP,
  ].join("\n\n");
}

export function buildFixSetupPrompt(args: {
  command: string | null;
  log: string;
}): string {
  const tail = setupLogTail(args.log);
  const lines = tail ? tail.split("\n").length : 0;
  return [
    "This workspace's setup failed.",
    args.command ? `Setup command:\n${fence(args.command)}` : null,
    tail
      ? `Last ${lines} line${lines === 1 ? "" : "s"} of the setup log:\n${fence(tail)}`
      : "The setup log is no longer available; rerun the setup command to see the error.",
    "Find the cause and fix it, in the repository's files (such as the script the command runs) or the environment. Run the setup command again in this workspace to check it passes.",
    "If the command itself has to change, tell me the new command to save as the repository's setup command in Zeros (Settings, the project's Scripts section). Don't edit Zeros settings files yourself.",
  ]
    .filter(Boolean)
    .join("\n\n");
}
