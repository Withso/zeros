import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FILE_SEARCH_LIMIT, FileSearchHitSchema, fileSearchHitMatches, type FileSearchHit, type FileSearchPage, type FileSearchParams } from "@zeros/protocol/file-search";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../../__tests__/worker-fixtures";
import { searchFiles } from "../file-search";
import { FileService } from "../files";
import { WorkspaceError, WorkspaceScope } from "../scope";

let directory = "", root = "";
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
  "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });
const write = (file: string, content: string | Buffer = "needle\n") => {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
};
async function search(query: string, options: Partial<FileSearchParams> = {}) {
  const found: [string, FileSearchHit][] = [];
  await searchFiles(root, { query, ...options }, (file, hit) => { found.push([file, FileSearchHitSchema.parse(hit)]); }, new AbortController().signal);
  return found;
}
const files = async (...args: Parameters<typeof search>) => [...new Set((await search(...args)).map(([file]) => file))];
const lines = async (...args: Parameters<typeof search>) => (await search(...args)).map(([, { line }]) => line);

beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), "worker-file-search-")));
  root = join(directory, "checkout");
  mkdirSync(root);
  mkdirSync(join(directory, "tmp"));
  // Whatever a search leaves behind shows up here.
  vi.stubEnv("TMPDIR", join(directory, "tmp"));
  git(root, "init", "-q");
});
afterEach(() => {
  expect(readdirSync(join(directory, "tmp"))).toEqual([]);
  vi.unstubAllEnvs();
  rmSync(directory, { recursive: true, force: true });
});

describe("which files are searched", () => {
  it("lists tracked, untracked and dot files with any name, and none that Git ignores", async () => {
    write(".gitignore", "ignored/\n*.log\n");
    write("kept.log");
    git(root, "add", "-f", ".");
    const names = ["-dash.txt", ".github/ci.yml", ":(top)star*.txt", "a \"quoted\" name.txt", "b-side.txt", "b/one.txt", "back\\slash.txt", "new\n1\nline.txt", "tab\tname.txt", "日本/é.txt"];
    for (const name of [...names, "ignored/no.txt", "no.log", ".git/needle.txt", "a/.Git/no.txt"]) write(name);
    write("image.bin", Buffer.from("needle\0needle\n"));
    symlinkSync("b", join(root, "link"));
    symlinkSync("b/one.txt", join(root, "link.txt"));
    git(root, "add", "b");
    expect(await search("needle")).toEqual(names.map(name => [name, { line: 1, column: 1, text: "needle", ranges: [[0, 6]] }]));
  });

  it("never gives Git a file that holds secrets or is larger than what opens", async () => {
    for (const name of [".env", "app/.env.local", ".env.example", "certs/server.pem", "credentials.json", "home/.ssh/config", ".npmrc", "app.ts"]) write(name);
    write("fits.txt", "needle".padEnd(2_000_000, "\n"));
    write("large.txt", "needle".padEnd(2_000_001, "\n"));
    expect(await files("needle")).toEqual(["app.ts", "fits.txt"]);
  });

  it("leaves out other checkouts below the folder", async () => {
    write("a.txt");
    git(root, "add", ".");
    git(root, "commit", "-qm", "fixture");
    git(root, "worktree", "add", "-q", ".claude/worktrees/one", "--detach");
    write("clone/b.txt");
    git(join(root, "clone"), "init", "-q");
    write(".claude/settings.json");
    expect(await files("needle")).toEqual([".claude/settings.json", "a.txt"]);
  });

  it("looks only below the asked folders and in files with the asked endings", async () => {
    for (const name of ["src/auth/a.tsx", "src/auth/a.ts", "src/authors/a.tsx", "test/[x]/a.tsx", "a.tsx"]) write(name);
    expect(await files("needle", { folders: ["src/auth", "test/[x]"] })).toEqual(["src/auth/a.ts", "src/auth/a.tsx", "test/[x]/a.tsx"]);
    expect(await files("needle", { folders: ["src"], endings: [".tsx"] })).toEqual(["src/auth/a.tsx", "src/authors/a.tsx"]);
    expect(await files("needle", { endings: [".css"] })).toEqual([]);
  });

  it("finds the same whatever the repository configures, and runs none of its programs", async () => {
    write(".gitattributes", "*.lock -diff\n");
    write("a.lock");
    write("b.evil");
    git(root, "add", ".");
    const program = join(directory, "program"), ran = join(directory, "ran");
    writeFileSync(program, `#!/bin/sh\ntouch '${ran}'\n`);
    chmodSync(program, 0o755);
    mkdirSync(join(directory, "hooks"));
    symlinkSync(program, join(directory, "hooks/post-index-change"));
    for (const [name, value] of Object.entries({
      "color.ui": "never", "color.grep.filename": "red", "color.grep.lineNumber": "green", "grep.column": "true", "grep.lineNumber": "false",
      "grep.patternType": "fixed", "core.pager": program, "alias.grep": `!${program}`, "core.fsmonitor": program, "core.hooksPath": join(directory, "hooks"),
      "core.splitIndex": "true", "core.ignoreStat": "true", "diff.external": program, "core.attributesFile": join(directory, "attributes"),
    })) git(root, "config", name, value);
    writeFileSync(join(directory, "attributes"), "*.evil -diff\n");
    writeFileSync(join(root, ".git/info/attributes"), "* -diff\n");
    expect(await search("ne+dle", { regex: true })).toEqual(["a.lock", "b.evil"].map(name => [name, { line: 1, column: 1, text: "needle", ranges: [[0, 6]] }]));
    expect(existsSync(ran)).toBe(false);
    expect(readdirSync(join(root, ".git")).filter(name => name.startsWith("sharedindex"))).toEqual([]);
  });
});

describe("what matches", () => {
  it("follows case, whole words and regular expressions, in every script and locale", async () => {
    vi.stubEnv("LC_ALL", "C");
    write("a.txt", "Cat\ncategory\na.c [x]\nabc\nÉcole\nécoles\r\n");
    expect(await lines("cat")).toEqual([1, 2]);
    expect(await lines("cat", { matchCase: true })).toEqual([2]);
    expect(await lines("cat", { wholeWord: true })).toEqual([1]);
    expect(await lines("a.c [")).toEqual([3]);
    expect(await lines("a.c", { regex: true })).toEqual([3, 4]);
    expect(await lines("école")).toEqual([5, 6]);
    expect(await lines("cole", { wholeWord: true })).toEqual([]);
    expect(await lines("cat|.coles", { wholeWord: true, regex: true })).toEqual([1, 6]);
    expect(await lines("s$|^abc$", { regex: true })).toEqual([4, 6]);
    expect(await lines("absent")).toEqual([]);
    write("a.txt", "हिन्दी\nहिन्द\ncafe\u0301\ncafe\n");
    expect([await lines("हिन्द", { wholeWord: true }), await lines("cafe", { wholeWord: true })]).toEqual([[2], [4]]);
  });

  it("doesn't take a line break for the next or the previous character", async () => {
    write("a.txt", "foo\n foo\n;foo\nfoo;\n");
    expect(await lines("foo(?!\\W)", { regex: true })).toEqual([1, 2, 3]);
    expect(await lines("(?<!\\s)foo", { regex: true })).toEqual([1, 3, 4]);
  });

  it("says why a pattern can't be read", async () => {
    write("a.txt", "(\n");
    await expect(search("a': (", { regex: true })).rejects.toMatchObject({ code: "FILE_SEARCH_PATTERN", message: "This pattern can't be read: missing closing parenthesis." });
    expect(await lines("(")).toEqual([1]);
  });

  it("drops matches without text, and gives up on a pattern that finds nothing else", async () => {
    write("a.txt", "bab\nbbb\n\naa\n");
    expect((await search("a*", { regex: true })).map(([, hit]) => [hit.line, hit.column, hit.ranges])).toEqual([[1, 2, [[1, 2]]], [4, 1, [[0, 2]]]]);
    write("b.txt", `${"\n".repeat(100_002)}a\n`);
    expect(await lines("a|", { regex: true })).toEqual([1, 4, 100_003]);
    await expect(search("^", { regex: true })).rejects.toMatchObject({ code: "FILE_SEARCH_PATTERN", message: "This pattern only matches where there is no text." });
  });

  it("ends a pattern that never finishes, and gets through a long line that needs a second look", async () => {
    write("a.txt", "ab c\n");
    write("b.txt", `${"ab ".repeat(20_000)}\n`);
    expect((await search("(ab )+", { regex: true })).map(([file, hit]) => [file, hit.ranges])).toEqual([["a.txt", [[0, 3]]], ["b.txt", [[0, 400]]]]);
    write("b.txt", `${"a".repeat(5_000)}!\n`);
    await expect(search("(a+)+$", { regex: true })).rejects.toMatchObject({ code: "FILE_SEARCH_PATTERN", message: "This pattern takes too much work. Make it simpler." });
  });
});

it("keeps what it found when it takes too long", async () => {
  write("a.txt", "needle\n".repeat(3));
  const late = new AbortController(), found: number[] = [];
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(late.signal);
  await expect(searchFiles(root, { query: "needle" }, (_, { line }) => { found.push(line); late.abort(); }, new AbortController().signal))
    .rejects.toMatchObject({ code: "FILE_SEARCH_PATTERN", message: "This search takes too long. Make it more exact." });
  expect(found[0]).toBe(1);
});

describe("a line and its places", () => {
  it("counts in UTF-16 units and leaves out the line ending", async () => {
    write("a.txt", "é😀 word 日本 Word\r\n");
    expect(await search("word")).toEqual([["a.txt", { line: 1, column: 5, text: "é😀 word 日本 Word", ranges: [[4, 8], [12, 16]] }]]);
  });

  it("keeps the colors that a line has of its own, and what isn't valid UTF-8", async () => {
    const colored = "\x1b[m\x1b[1;31mword\x1b[m \x1b[38;2;1;2;3;48;2;4;5;1mword\x1b[m";
    write("a.txt", `${colored}\n`);
    write("b.txt", Buffer.concat([Buffer.from([0xff, 0xe2, 0x82, 0x20]), Buffer.from("é word\n")]));
    expect(await search("word")).toEqual([
      ["a.txt", { line: 1, column: 11, text: colored, ranges: [[10, 14], [colored.lastIndexOf("word"), colored.lastIndexOf("word") + 4]] }],
      ["b.txt", { line: 1, column: 6, text: "\ufffd\ufffd é word", ranges: [[5, 9]] }],
    ]);
  });

  it("keeps up with a file of one 2 MB line", async () => {
    const line = "const é=1;".repeat(180_000);
    write("a.min.js", line);
    const [[, hit]] = await search("const") as [[string, FileSearchHit]];
    expect(hit.text).toBe(line.slice(0, 400));
    // More than is read of one line: still a hit, with more matches than a search may return.
    expect(fileSearchHitMatches(hit)).toBeGreaterThan(FILE_SEARCH_LIMIT);
    expect(await search("é=1;$", { regex: true })).toEqual([["a.min.js", expect.objectContaining({ column: line.length - 3, cut: true })]]);
  });
});

describe("the request", () => {
  const service = () => new FileService(new WorkspaceScope({ ...config.workspace, checkoutPath: root }));
  const params = { workspaceId: config.workspace.id, searcher: "window", query: "needle" };

  it("answers in pages, also when it names the repository, and refuses what it can't read", async () => {
    write("a.txt", "needle\n".repeat(600));
    const running = service(), pages: FileSearchPage[] = [];
    const ask = (more: Record<string, unknown> = {}) => running.handle("file.search", { ...params, repository: config.workspace.repository, ...more }) as Promise<FileSearchPage>;
    do pages.push(await ask({ cursor: pages.at(-1)?.cursor })); while (pages.at(-1)!.cursor);
    expect(pages.flatMap(page => page.files.flatMap(file => file.hits.map(hit => hit.line)))).toEqual(Array.from({ length: 600 }, (_, index) => index + 1));
    await ask({ query: "other" });
    const ended = await ask({ cursor: pages[0]!.cursor }).catch((error: unknown) => error);
    // Only a WorkspaceError keeps its code on the way to the app.
    expect(ended).toBeInstanceOf(WorkspaceError);
    expect(ended).toMatchObject({ code: "FILE_SEARCH_ENDED" });
    await expect(ask({ query: "two\nlines" })).rejects.toMatchObject({ code: "VALIDATION_FAILED", message: "Invalid file search: A search is one line." });
    await expect(ask({ workspaceId: "foreign" })).rejects.toMatchObject({ code: "WORKSPACE_NOT_FOUND" });
    running.dispose();
  });

  it("ends Git when the worker stops", async () => {
    write("a.txt");
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim(), started = join(directory, "started");
    mkdirSync(join(directory, "bin"));
    writeFileSync(join(directory, "bin/git"), `#!/bin/sh\ncase "$*" in *--color=always*) echo $$ > '${started}'; exec sleep 600;; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${join(directory, "bin")}:${process.env.PATH}`);
    const running = service(), page = running.handle("file.search", params);
    await expect.poll(() => existsSync(started) && readFileSync(started, "utf8")).toMatch(/\n$/);
    const pid = Number(readFileSync(started, "utf8"));
    running.dispose();
    await page.catch(() => {});
    await expect.poll(() => { try { process.kill(pid, 0); return true; } catch { return false; } }).toBe(false);
    await expect.poll(() => readdirSync(join(directory, "tmp"))).toEqual([]);
  });
});
