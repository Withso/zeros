import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { FILE_SEARCH_PATTERN_CODE, fileSearchCovers, type FileSearchHit, type FileSearchParams } from "@zeros/protocol/file-search";
import { fileSearchHit } from "@zeros/protocol/file-search-hit";
import { GitError } from "../git/errors";
import { repoIgnoresCase } from "../git/files-to-copy";
import { runGitRead } from "../git/git-exec";
import { SKIP_DIRS } from "../git/workspace-files";
import { isSensitiveRepoPath, MAX_TEXT_BYTES } from "./read-file";
import { ripgrepPathFromEnvironment, sourceRipgrepPath } from "./ripgrep";

/** Ripgrep repeats each match beside its line, and JSON writes a control character as six. A longer record has more
 * matches than a line can show, so what is cut from it is only missing in the count. */
const MAX_RECORD = 13 * MAX_TEXT_BYTES;
/** `foo|` matches between all letters of all files: gigabytes of records without one thing to show. */
const MAX_EMPTY_LINES = 100_000;

/** Ripgrep writes what isn't valid UTF-8 as base64. */
const bytesOf = ({ text, bytes }: { text?: string; bytes?: string }) =>
  text === undefined ? Buffer.from(bytes ?? "", "base64") : Buffer.from(text);

/** The files a search leaves out where ripgrep needs to be told: it knows Git's ignore files, and nothing else of Git. */
async function leftOut(cwd: string): Promise<string[]> {
  const not = (glob: string) => ["--glob", `!${glob}`];
  try {
    const [{ stdout }, ignoresCase, root] = await Promise.all([
      runGitRead(cwd, ["worktree", "list", "--porcelain"]), repoIgnoresCase(cwd), realpath(cwd),
    ]);
    // Agents keep other checkouts of the project below it, in .claude/worktrees for example: every line once more.
    const checkouts = [...stdout.matchAll(/^worktree (.+)$/gm)].map(([, folder]) => path.relative(root, folder!))
      .filter((folder) => folder && !path.isAbsolute(folder) && folder.split(path.sep)[0] !== "..")
      .map((folder) => folder.split(path.sep).join("/").replace(/[\\*?[\]{}]/g, "\\$&"));
    return ["--hidden", ...not(".git"), ...checkouts.flatMap((folder) => not(`/${folder}`)), ...(ignoresCase ? ["--ignore-file-case-insensitive"] : [])];
  } catch {
    // Without Git, as the file list: no hidden files, and none of the folders that tools fill.
    return [...SKIP_DIRS].flatMap((name) => not(`${name}/`));
  }
}

/** Searches a folder with ripgrep and pushes each line that matches, in folder order. */
export async function searchFiles(
  cwd: string, request: Pick<FileSearchParams, "query" | "matchCase" | "wholeWord" | "regex" | "folders" | "endings">,
  push: (path: string, hit: FileSearchHit) => void, signal: AbortSignal,
): Promise<void> {
  const [ripgrep, exclusions] = await Promise.all([ripgrepPathFromEnvironment(process.env) ?? sourceRipgrepPath(), leftOut(cwd)]);
  if (!ripgrep) throw new Error("The program that searches files is missing.");
  if (signal.aborted) return;
  const child = spawn(ripgrep, [
    "--json", "--no-config", "--no-messages", ...exclusions, "--no-ignore-dot", "--sort", "path",
    "--crlf", "--max-filesize", String(MAX_TEXT_BYTES), request.matchCase ? "-s" : "-i",
    ...(request.wholeWord ? ["-w"] : []), ...(request.regex ? [] : ["-F"]), "-e", request.query, "--", ".",
  ], { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  signal.addEventListener("abort", () => child.kill(), { once: true });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.on("close", resolve).on("error", (error) => reject(existsSync(cwd) ? error
      : new GitError({ code: "WORKTREE_MISSING", message: "This workspace's folder is missing.", cause: error })));
  });
  let problem = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => { problem = (problem + text).slice(0, 2_000); });

  /** Answers how many files were searched. */
  const read = async () => {
    let rest = "", searched = 0, empty = 0;
    for await (const chunk of child.stdout.setEncoding("utf8") as AsyncIterable<string>) {
      const records = chunk.split("\n");
      records[0] = rest.length < MAX_RECORD ? rest + records[0] : rest;
      rest = records.pop()!;
      for (const record of records) {
        if (signal.aborted) return searched;
        const { type, data } = JSON.parse(record.length < MAX_RECORD ? record
          : `${record.slice(0, record.lastIndexOf(',{"match":'))}]}}`);
        if (type === "summary") searched = data.stats.searches;
        // A name that isn't UTF-8 has no `text`, and nothing can open it.
        if (type !== "match" || data.path.text === undefined) continue;
        const file = data.path.text.split(path.sep).slice(1).join("/");
        if (!fileSearchCovers(request, file) || isSensitiveRepoPath(file)) continue;
        const hit = fileSearchHit({ line: data.line_number, bytes: bytesOf(data.lines), matches: data.submatches });
        if (hit) push(file, hit);
        else if (++empty > MAX_EMPTY_LINES) throw patternError("This pattern matches every line, also without any text.");
      }
    }
    return searched;
  };
  try {
    const [code, searched] = await Promise.all([closed, read()]);
    // 1: nothing found. 2 with files searched: one of them could not be read.
    if (signal.aborted || code === 0 || code === 1 || searched) return;
  } finally {
    child.kill();
  }
  if (request.regex && /regex|pattern/i.test(problem)) {
    const reason = /^error: (.+)$/m.exec(problem)?.[1];
    throw patternError(`This pattern can't be read${reason ? `: ${reason}` : ""}.`);
  }
  throw new Error(problem.trim() || "The files of this workspace could not be read.");
}

const patternError = (message: string) => new GitError({ code: FILE_SEARCH_PATTERN_CODE, message });
