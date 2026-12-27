import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstatSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { setImmediate } from "node:timers/promises";
import { isCloudEnvironmentPath } from "@zeros/protocol/cloud-v2-relay";
import { FILE_SEARCH_PATTERN_CODE, fileSearchCovers, type FileSearchHit, type FileSearchParams } from "@zeros/protocol/file-search";
import { fileSearchHit } from "@zeros/protocol/file-search-hit";
import { isSensitiveWorkspacePath } from "@zeros/protocol/workspace-paths";
import { commandEnvironment, commandRunner, gitCommandError } from "./commands";
import { WorkspaceError } from "./scope";

type Request = Pick<FileSearchParams, "query" | "matchCase" | "wholeWord" | "regex" | "folders" | "endings">;

/** The largest text file that opens, and that is searched. */
export const TEXT_LIMIT = 2_000_000;
/** Room for any line. A longer record has more matches than a line can show, so what is cut from it is only missing in
 * the count. */
const MAX_RECORD = 4 * TEXT_LIMIT;
const DEADLINE_MS = 60_000;
const ANY_OBJECT = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
/** No configuration may run a program or change what is found. */
const CONFIG = ["core.fsmonitor=false", "core.hooksPath=/dev/null", "core.attributesFile=/dev/null", "core.splitIndex=false",
  "core.ignoreStat=false", "core.protectNTFS=false", "color.grep.filename=", "color.grep.lineNumber="].flatMap(value => ["-c", value]);
const COLOR_END = "\x1b[m";

const patternError = (message: string) => new WorkspaceError(FILE_SEARCH_PATTERN_CODE, message);

/** Searches a repository's files with `git grep` and pushes each line that matches, in folder order. The machines have
 * no ripgrep. Only some patterns answer otherwise than in the Local engine: the two read them by their own rules. */
export async function searchFiles(root: string, request: Request,
  push: (path: string, hit: FileSearchHit) => void, signal: AbortSignal): Promise<void> {
  const late = AbortSignal.timeout(DEADLINE_MS), stop = AbortSignal.any([signal, late]);
  const folder = await mkdtemp(join(tmpdir(), "zeros-file-search-"));
  try {
    // Git reads whole files into memory, so it only gets to know those that may be searched: from an index of its own. A
    // Git folder of its own keeps out the repository's configuration and the attributes that call a file binary.
    await Promise.all(["objects", "refs", "info"].map(name => mkdir(join(folder, name))));
    await writeFile(join(folder, "HEAD"), "ref: refs/heads/none\n");
    await writeFile(join(folder, "info/attributes"), "* !diff\n");
    const git = { GIT_INDEX_FILE: join(folder, "index"), GIT_DIR: folder, GIT_WORK_TREE: root };
    if (!await indexFiles(root, request, git, stop)) return;
    let pushed = 0, again = 0;
    const end = await grep(root, request, git, (path, hit) => { pushed += 1; push(path, hit); }, stop);
    if (end === "complete") return;
    // It finds the lines that are already pushed first.
    await grep(root, request, git, (path, hit) => { if (++again > pushed) push(path, hit); }, stop, true);
    if (end === "empty" && !again) throw patternError("This pattern only matches where there is no text.");
  } catch (error) {
    if (signal.aborted) return;
    throw late.aborted ? patternError("This search takes too long. Make it more exact.") : error;
  } finally { await rm(folder, { recursive: true, force: true }); }
}

/** Fills the index with the files to search, and answers whether there are any. */
async function indexFiles(root: string, request: Request, git: { GIT_INDEX_FILE: string }, signal: AbortSignal): Promise<boolean> {
  const options = { readOnly: true, maxBuffer: 64 * 1024 * 1024, signal };
  // With an index that is still empty, "others" is every file on disk that Git doesn't ignore. Another checkout comes as one folder.
  const { stdout } = await commandRunner(root, { GIT_INDEX_FILE: git.GIT_INDEX_FILE })("git", [...CONFIG, "ls-files", "--others", "--exclude-standard", "-z"], options);
  let input = "", pause = performance.now() + 10;
  for (const path of stdout.split("\0")) {
    if (!path || !fileSearchCovers(request, path) || isCloudEnvironmentPath(path) || isSensitiveWorkspacePath(path, posix.normalize)) continue;
    let info;
    try { info = lstatSync(join(root, path)); } catch { continue; }
    // Which object doesn't matter: Git reads the file on disk.
    if (info.isFile() && info.size <= TEXT_LIMIT) input += `100644 ${ANY_OBJECT}\t${path}\0`;
    if (performance.now() < pause) continue;
    await setImmediate(undefined, { signal });
    pause = performance.now() + 10;
  }
  if (input) await commandRunner(root, git)("git", [...CONFIG, "update-index", "-z", "--index-info"], { ...options, input });
  return input !== "";
}

/** Answers how it ended. It gives up at a match without text, where Git looks no further in the line, and on a long line,
 * over which the compiled pattern has little room to go back. The thorough way does both, many times slower. */
async function grep(root: string, request: Request, git: NodeJS.ProcessEnv, push: (path: string, hit: FileSearchHit) => void,
  signal: AbortSignal, thorough = false): Promise<"complete" | "empty" | "long"> {
  const text = request.regex ? request.query : request.query.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
  // Older versions of Git know the letters of other scripts only when told to, and where the pattern has one: the comment.
  const pattern = `(*UCP)(*ANYCRLF)${thorough ? "(*NO_JIT)(*NOTEMPTY)(*LIMIT_HEAP=65536)" : ""}(?#é)${
    request.wholeWord ? `(?<![\\w\\p{M}])(?:${text})(?![\\w\\p{M}])` : text}`;
  // In parentheses Git goes line by line. Else it also looks at the whole file, where a line break counts as the next character.
  const find = request.regex ? ["(", "-e", pattern, ")"] : ["-e", pattern];
  // Git puts each part of a line in a color. Nothing in a file starts like these two.
  const color = randomBytes(5), hex = color.toString("hex"), pair = `#${hex.slice(0, 6)} #${hex.slice(6)}`;
  const mark = `\x1b[38;2;${color.subarray(0, 3).join(";")};48;2;${color.subarray(3).join(";")};`;
  // With more threads Git holds what it found in up to 128 files, which can be gigabytes. With one it keeps the first lines
  // back until there are more, unless told otherwise (a developer's Mac has no stdbuf).
  const [program, ...before] = process.platform === "linux" ? ["stdbuf", "-oL", "git"] as const : ["git"] as const;
  const child = spawn(program, [...before, "--no-pager", ...CONFIG, "-c", `color.grep.selected=${pair}00`, "-c", `color.grep.match=${pair}01`,
    "grep", "--color=always", "-z", "-n", "-I", "--threads=1", ...(request.matchCase ? [] : ["-i"]), "-P", ...find],
  { cwd: root, env: { ...commandEnvironment(git, true), LC_ALL: "C.UTF-8" }, stdio: ["ignore", "pipe", "pipe"], signal });
  const closed = new Promise<number | null>((resolve, reject) => { child.once("close", resolve).once("error", reject); });
  let problem = "", empty = false;
  child.stderr.setEncoding("utf8").on("data", (part: string) => { problem = (problem + part).slice(0, 8_000); });

  const read = async () => {
    let rest = "";
    // One character a byte: the places count in bytes, and a line need not be UTF-8.
    for await (const chunk of child.stdout.setEncoding("latin1") as AsyncIterable<string>) {
      const parts = chunk.split("\n");
      parts[0] = rest.length < MAX_RECORD ? rest + parts[0] : rest;
      rest = parts.pop()!;
      let name = "";
      for (const part of parts) {
        if (signal.aborted) return;
        const record = name + part, path = record.indexOf("\0"), number = record.indexOf("\0", path + 1);
        // The name of a file can hold a line break.
        if (number < 0) { name = `${record}\n`; continue; }
        name = "";
        const pieces = record.slice(number + 1, record.length < MAX_RECORD ? undefined : record.lastIndexOf(mark)).split(mark).slice(1);
        const matches: { start: number; end: number }[] = [];
        let line = "";
        for (const piece of pieces) {
          const start = line.length;
          line += piece.slice(2, -COLOR_END.length);
          if (piece.startsWith("1")) matches.push({ start, end: line.length });
        }
        if (!matches.length) {
          empty = true;
          child.kill();
          return;
        }
        const hit = fileSearchHit({ line: Number(record.slice(path + 1, number)), bytes: Buffer.from(line, "latin1"), matches });
        if (hit) push(Buffer.from(record.slice(0, path), "latin1").toString(), hit);
      }
      rest = name + rest;
    }
  };
  try {
    const [code] = await Promise.all([closed, read()]);
    if (empty) return "empty";
    if (code === 0 || code === 1) return "complete";
  } finally { child.kill(); }
  if (!thorough && /^fatal: pcre2_jit_match failed .*stack/m.test(problem)) return "long";
  if (/^fatal: pcre2_\w+ failed/m.test(problem)) throw patternError("This pattern takes too much work. Make it simpler.");
  const reason = /^fatal: .*': (.+)$/ms.exec(problem)?.[1];
  throw request.regex && reason ? patternError(`This pattern can't be read: ${reason.trim()}.`) : gitCommandError("", null);
}
