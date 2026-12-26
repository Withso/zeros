// "Write with agent" and "Fix with agent" in the Setup tab. These COMPOSE a
// brief that lands in the composer (ENQUEUE_COMPOSER_APPEND); the person
// reviews, edits and sends it. Nothing is sent automatically.
//
// Setup commands, run actions and files to copy resolve from the repository's
// settings on the main checkout, which an agent in a workspace does not edit.
// The brief asks for a committed script file, the same on this Mac and in the
// cloud, and for the values the person then saves in the project's settings.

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

/** `cloud`: a cloud machine clones the repository, so Settings has no files to copy for it. */
export function buildWriteSetupPrompt({ cloud }: { cloud: boolean }): string {
  return [
    "This repository has no setup script in Zeros yet. Work out what every new workspace needs to run, try it here, then tell me what to save.",
    "1. A setup script. It runs in every new workspace to get it ready: install dependencies, prepare env files, fetch submodules. Inspect the repository (lockfiles and package managers, `.env` examples, submodules, the README and contributing docs) and write an idempotent script, for example `scripts/setup.sh`. It must be safe to run more than once, need no prompts, and fail with a clear message. Run it in this workspace to check it works.",
    "2. Run actions. Find the commands that start the app, such as its dev server. Start each one, check that it comes up, then stop only what you started.",
    cloud
      ? null
      : "3. Files to copy. By default, Zeros copies the ignored `.env*` files from the main checkout into each new workspace. Check whether the app needs other ignored files too. This workspace may lack them, so look in the main checkout (the first entry of `git worktree list`), without changing anything there. Pick only files the app can't run without and the setup script doesn't create. Go by their names and the code that reads them: don't open files that may hold secrets.",
    "Never put a secret in the script, in a command or in your answer. If something needs a password, an account or a service you don't have, say what is missing. Don't guess.",
    [
      "End with one list for me to save in this project's settings in Zeros. I may have saved some of it already, so remind me to keep what I still need.",
      "- Setup: one command, for example `bash scripts/setup.sh`",
      "- Run actions: a name and a command for each",
      cloud
        ? null
        : "- Files to copy: one path per line, starting with `/` for the top of the repository. A list replaces the default and anything saved before, so name the `.env` files in it too. If the `.env*` files are enough, leave this line out and say so. If the repository has a `.worktreeinclude`, that file decides instead: give me the lines to add to it",
    ].filter(Boolean).join("\n"),
    cloud
      ? "If this workspace holds several repositories, do this for each one, keep its script inside it, and say which repository each line is for."
      : null,
    "Don't edit Zeros settings files yourself.",
  ]
    .filter(Boolean)
    .join("\n\n");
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
    "If the command itself has to change, tell me the new command to save as the repository's setup command in Zeros (the project's settings, under Setup). Don't edit Zeros settings files yourself.",
  ]
    .filter(Boolean)
    .join("\n\n");
}
