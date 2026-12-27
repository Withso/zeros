import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FILE_SEARCH_LIMIT, FILE_SEARCH_LINE_LENGTH, FileSearchHitSchema, fileSearchHitMatches,
  type FileSearchHit, type FileSearchPage, type FileSearchParams,
} from "@zeros/protocol/file-search";
import { FileSearches } from "@zeros/protocol/file-search-pages";
import { searchFiles } from "../file-search";

let root = "", repo = "";
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], { cwd, stdio: "pipe" });
const write = (file: string, content: string | Buffer, folder = repo) => {
  fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
  fs.writeFileSync(path.join(folder, file), content);
};
async function search(query: string, options: Partial<FileSearchParams> = {}, folder = repo) {
  const found: [string, FileSearchHit][] = [];
  await searchFiles(folder, { query, ...options }, (file, hit) => { found.push([file, FileSearchHitSchema.parse(hit)]); }, new AbortController().signal);
  return found;
}
const files = async (...args: Parameters<typeof search>) => [...new Set((await search(...args)).map(([file]) => file))];
/** What a hit marks in its text. */
const marked = ({ text, ranges }: FileSearchHit) => ranges.map(([start, end]) => text.slice(start, end));

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "zeros-file-search-")));
  repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q");
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("which files are searched", () => {
  it("lists tracked, untracked and dot files in folder order, and none that Git ignores", async () => {
    write(".gitignore", "ignored/\n*.log\n");
    write(".ignore", "kept.txt\n");
    for (const file of ["b/two.txt", "b/one.txt", "b-side.txt", "a.txt", ".github/ci.yml", "kept.txt", "ignored/no.txt", "no.log"]) write(file, "needle\n");
    git(repo, "add", "a.txt", ".gitignore");
    write(".git/needle.txt", "needle\n");
    write("image.bin", Buffer.from("needle\0needle\n"));
    expect(await search("needle")).toEqual([".github/ci.yml", "a.txt", "b/one.txt", "b/two.txt", "b-side.txt", "kept.txt"]
      .map((file) => [file, { line: 1, column: 1, text: "needle", ranges: [[0, 6]] }]));
  });

  it("never lists a file that holds secrets", async () => {
    for (const file of [".env", ".env.local", "certs/server.pem", "credentials.json", "home/.ssh/config", ".npmrc", ".env.example", "app.ts"])
      write(file, "KEY=needle\n");
    expect(await files("needle")).toEqual([".env.example", "app.ts"]);
  });

  it("looks only below the asked folders and in files with the asked endings", async () => {
    for (const file of ["src/auth/a.tsx", "src/auth/a.ts", "src/authors/a.tsx", "test/[x]/a.tsx", "a.tsx"]) write(file, "needle\n");
    expect(await files("needle", { folders: ["src/auth", "test/[x]"] })).toEqual(["src/auth/a.ts", "src/auth/a.tsx", "test/[x]/a.tsx"]);
    expect(await files("needle", { folders: ["src"], endings: [".tsx"] })).toEqual(["src/auth/a.tsx", "src/authors/a.tsx"]);
    expect(await files("needle", { endings: [".css"] })).toEqual([]);
  });

  it("searches a linked worktree by its own rules, also inside a folder the repository ignores", async () => {
    write(".gitignore", "trees/\n*.log\n");
    write("a.txt", "needle\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "fixture");
    git(repo, "worktree", "add", "-q", "trees/one", "-b", "one");
    const tree = path.join(repo, "trees/one");
    expect(fs.statSync(path.join(tree, ".git")).isFile()).toBe(true);
    write("b.txt", "needle gitdir\n", tree);
    write("no.log", "needle\n", tree);
    expect(await files("needle", {}, tree)).toEqual(["a.txt", "b.txt"]);
    expect(await files("gitdir", {}, tree)).toEqual(["b.txt"]);
    expect(await files("needle")).toEqual(["a.txt"]);
  });

  it("leaves out other checkouts of the project that agents keep below it", async () => {
    write("src/a.txt", "needle\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "fixture");
    for (const name of ["one", "t{w}[o]*"]) git(repo, "worktree", "add", "-q", `.claude/worktrees/${name}`, "--detach");
    write(".claude/settings.json", "needle\n");
    expect(await files("needle")).toEqual([".claude/settings.json", "src/a.txt"]);
    expect(await files("needle", {}, path.join(repo, ".claude/worktrees/one"))).toEqual(["src/a.txt"]);
    // Opened at a folder inside the project, and through a link.
    expect(await files("needle", {}, path.join(repo, ".claude"))).toEqual(["settings.json"]);
    fs.symlinkSync(repo, path.join(root, "link"));
    expect(await files("needle", {}, path.join(root, "link"))).toEqual([".claude/settings.json", "src/a.txt"]);
  });

  it.each([true, false])("follows Git on whether names that differ in case are ignored: %s", async (ignoresCase) => {
    git(repo, "config", "core.ignorecase", String(ignoresCase));
    write(".gitignore", "build/\n");
    write("Build/a.txt", "needle\n");
    write("a.txt", "needle\n");
    expect(await files("needle")).toEqual(ignoresCase ? ["a.txt"] : ["Build/a.txt", "a.txt"]);
  });

  it("searches a folder without Git like the file list, and says when a folder is gone", async () => {
    write("deep/a.txt", "needle\n", root);
    for (const file of ["node_modules/b.txt", "deep/dist/b.txt", ".venv/b.txt"]) write(file, "needle\n", root);
    fs.rmSync(repo, { recursive: true });
    expect(await files("needle", {}, root)).toEqual(["deep/a.txt"]);
    await expect(search("needle")).rejects.toMatchObject({ code: "WORKTREE_MISSING" });
  });

  it.skipIf(process.getuid?.() === 0)("goes on past a file it may not read", async () => {
    write("a.txt", "needle\n");
    write("b.txt", "needle\n");
    fs.chmodSync(path.join(repo, "a.txt"), 0);
    expect(await files("needle")).toEqual(["b.txt"]);
    expect(await files("absent")).toEqual([]);
  });
});

describe("what matches", () => {
  it("follows case, whole words and regular expressions", async () => {
    write("a.txt", "Cat\ncategory\na.c\nabc\n");
    const found = async (query: string, options?: Partial<FileSearchParams>) => (await search(query, options)).map(([, { line }]) => line);
    expect(await found("cat")).toEqual([1, 2]);
    expect(await found("cat", { matchCase: true })).toEqual([2]);
    expect(await found("cat", { wholeWord: true })).toEqual([1]);
    expect(await found("a.c")).toEqual([3]);
    expect(await found("a.c", { regex: true })).toEqual([3, 4]);
    expect(await found("absent")).toEqual([]);
  });

  it("takes a query that looks like an option", async () => {
    write("a.txt", "run --files -e now\n");
    expect((await search("--files")).map(([, hit]) => marked(hit))).toEqual([["--files"]]);
    expect((await search("-e", { regex: true, wholeWord: true })).map(([, hit]) => marked(hit))).toEqual([["-e"]]);
  });

  it.each([["(", /unclosed group/], ["(?=a)", /look-around/], ["a\\n", /can't be read/], ["a{9999}{9999}", /can't be read/]])(
    "says that %s can't be read", async (query, message) => {
      write("a.txt", "a\n");
      await expect(search(query, { regex: true })).rejects.toMatchObject({ code: "FILE_SEARCH_PATTERN", message: expect.stringMatching(message) });
      expect(await search(query)).toEqual([]);
    });

  it("drops matches without text, and the lines that have no other", async () => {
    write("a.txt", "bab\nbbb\n\naa\n");
    expect((await search("a*", { regex: true })).map(([, hit]) => [hit.line, hit.column, hit.ranges])).toEqual([[1, 2, [[1, 2]]], [4, 1, [[0, 2]]]]);
    expect(await search("^", { regex: true })).toEqual([]);
  });

  it("gives up on a pattern that finds nothing but matches without text", async () => {
    write("a.txt", "needle\n");
    write("b.txt", "\n".repeat(100_002));
    const found: string[] = [];
    await expect(searchFiles(repo, { query: "needle|", regex: true }, (file) => { found.push(file); }, new AbortController().signal))
      .rejects.toMatchObject({ code: "FILE_SEARCH_PATTERN" });
    expect(found).toEqual(["a.txt"]);
  });
});

describe("a line and its places", () => {
  const only = async (content: string | Buffer, query: string, options?: Partial<FileSearchParams>) => {
    write("a.txt", content);
    const found = await search(query, options);
    expect(found).toHaveLength(1);
    return found[0]![1];
  };

  it("leaves out the line ending", async () => {
    expect(await only("one\r\ntwo end\r\n", "end$", { regex: true })).toEqual({ line: 2, column: 5, text: "two end", ranges: [[4, 7]] });
    expect(await only("no ending", "ending")).toMatchObject({ text: "no ending" });
  });

  it("counts in UTF-16 units", async () => {
    expect(await only("é😀 word 日本 Word\n", "word")).toEqual({ line: 1, column: 5, text: "é😀 word 日本 Word", ranges: [[4, 8], [12, 16]] });
  });

  it("reads a line that isn't valid UTF-8 as the editor does", async () => {
    const bytes = Buffer.concat([Buffer.from([0xff, 0xe2, 0x82, 0x20]), Buffer.from("é word\n")]);
    const hit = await only(bytes, "word");
    expect(hit).toEqual({ line: 1, column: 6, text: "\ufffd\ufffd é word", ranges: [[5, 9]] });
    expect(bytes.toString().slice(hit.column - 1)).toBe("word\n");
    // The last byte of `é` alone.
    write("a.txt", "é\n");
    expect(await search("(?-u)\\xA9", { regex: true })).toEqual([]);
  });

  it("cuts a long line around its first match", async () => {
    const hit = await only(`${"a".repeat(1_000)}word${"b".repeat(100)}word${"c".repeat(1_000)}word\n`, "word");
    expect(hit).toMatchObject({ column: 1_001, ranges: [[80, 84], [184, 188]], matches: 3, cut: true });
    expect(hit.text).toBe(`${"a".repeat(80)}word${"b".repeat(100)}word${"c".repeat(212)}`);
    expect(await only(`word${"b".repeat(1_000)}\n`, "word")).not.toHaveProperty("cut");
    expect(await only(`${"a".repeat(396)}word\n`, "word")).toMatchObject({ column: 397, ranges: [[396, 400]] });
  });

  it("never cuts through a character, and ends a match where the text ends", async () => {
    const hit = await only(`${"😀".repeat(100)}xword${"😀".repeat(400)}\n`, "word😀+", { regex: true });
    expect(hit).toMatchObject({ column: 202, cut: true });
    expect(hit.text).not.toContain("\ufffd");
    expect(hit.text.length).toBeGreaterThan(FILE_SEARCH_LINE_LENGTH - 2);
    expect(hit.ranges).toEqual([[hit.text.indexOf("word"), hit.text.length]]);
  });

  it("keeps up with a file of one 2 MB line", async () => {
    const line = "const é=1;".repeat(180_000);
    write("a.min.js", line);
    const found = await search("const");
    expect(found.map(([, hit]) => fileSearchHitMatches(hit))).toEqual([180_000]);
    expect(found[0]![1].text).toBe(line.slice(0, FILE_SEARCH_LINE_LENGTH));
    // Far more records than are read: still a hit, with more matches than a search may return.
    const [[, hit]] = await search(".", { regex: true }) as [[string, FileSearchHit]];
    expect(fileSearchHitMatches(hit)).toBeGreaterThan(FILE_SEARCH_LIMIT);
    expect(await search("é=1;$", { regex: true })).toEqual([["a.min.js", expect.objectContaining({ column: line.length - 3, cut: true })]]);
  });

  it("skips what is larger than the editor opens", async () => {
    write("a.txt", `needle${"a".repeat(2_000_000)}`);
    expect(await search("needle")).toEqual([]);
  });
});

describe("a search in pages", () => {
  const searches = () => new FileSearches((request, push, signal) => searchFiles(repo, request, push, signal));
  const params = { workspaceId: "w", searcher: "window" };

  it("stops at exactly 2,000 matches", async () => {
    write("a.txt", "x y x y x\n".repeat(1_500));
    const running = searches(), pages: FileSearchPage[] = [];
    do pages.push(await running.page({ ...params, query: "x", cursor: pages.at(-1)?.cursor })); while (pages.at(-1)!.cursor);
    const hits = pages.flatMap((page) => page.files.flatMap((file) => file.hits));
    expect(hits.map(({ line }) => line)).toEqual(Array.from({ length: 667 }, (_, index) => index + 1));
    expect(hits.reduce((sum, hit) => sum + fileSearchHitMatches(hit), 0)).toBe(FILE_SEARCH_LIMIT);
    expect(pages.at(-1)).toMatchObject({ limited: true });
  });

  it.skipIf(process.platform === "win32")("ends the program of an older search", async () => {
    // Writes its process id as a line, then runs until it is ended.
    const program = path.join(root, "rg");
    write("rg", `#!/bin/sh
printf '{"type":"match","data":{"path":{"text":"./%s"},"lines":{"text":"x\\\\n"},"line_number":1,"submatches":[{"start":0,"end":1}]}}\\n' $$
exec sleep 600
`, root);
    fs.chmodSync(program, 0o755);
    vi.stubEnv("ZEROS_RIPGREP_PATH", program);
    let ended: Promise<void> | undefined, started: (id: number) => void;
    const id = new Promise<number>((resolve) => { started = resolve; });
    const running = new FileSearches((request, push, signal) => {
      if (request.query === "new") return Promise.resolve();
      return ended = searchFiles(repo, request, (file, hit) => { started(Number(file)); push(file, hit); }, signal);
    });
    const older = running.page({ ...params, query: "old" });
    const refused = expect(older).rejects.toMatchObject({ code: "FILE_SEARCH_ENDED" });
    const processId = await id;
    expect(process.kill(processId, 0)).toBe(true);
    expect(await running.page({ ...params, query: "new" })).toEqual({ files: [] });
    await refused;
    await ended;
    expect(() => process.kill(processId, 0)).toThrow(/ESRCH/);
  });

  it("says when the program can't run", async () => {
    vi.stubEnv("ZEROS_RIPGREP_PATH", path.join(root, "absent"));
    await expect(searches().page({ ...params, query: "x" })).rejects.toThrow(/ENOENT/);
  });
});
