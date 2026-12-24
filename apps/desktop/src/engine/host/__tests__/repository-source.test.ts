import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { allowsSource, originSource, parseAllowedSource, parseRepositorySource, sameSource, sourceName } from "../repository-source";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const source = (text: string, platform?: NodeJS.Platform) => {
  const parsed = parseRepositorySource(text, platform);
  if (!parsed || parsed.kind === "ssh") throw new Error(`not a source: ${text}`);
  return parsed;
};
const allows = (entry: string, text: string) => allowsSource([parseAllowedSource(entry)!], source(text));

describe("allowed sources", () => {
  it.each([
    ["https://git.example/org", "https://git.example/org/web", true],
    ["https://git.example/org/", "https://git.example/org/web.git", true],
    ["https://git.example/org/web", "https://git.example/org/web.git", true],
    ["https://git.example/org/web.git", "https://git.example/org/web", true],
    ["https://git.example", "https://git.example/any/thing", true],
    ["https://GIT.example:443/org", "https://git.example/org/web", true],
    ["https://git.example/%6Frg", "https://git.example/org/web", true],
    ["https://github.com/Withso", "https://github.com/withso/Zeros", true],
    ["https://git.example/org", "https://git.example/org-evil/web", false],
    ["https://git.example/org", "https://git.example/Org/web", false],
    ["https://git.example/org", "https://git.example.evil/org/web", false],
    ["https://git.example/org", "https://git.example:8443/org/web", false],
    ["https://git.example/org/web", "https://git.example/org/web2", false],
    ["https://127.0.0.1/org", "http://127.0.0.1/org/web", false],
    ["http://127.0.0.1:8080/", "http://127.0.0.1:8080/web", true],
  ])("%s for %s is %s", (entry, text, expected) => {
    expect(allows(entry, text)).toBe(expected);
  });

  it.each([
    "https://git.example/org/../other", "https://git.example/org/%2e%2e/other", "https://git.example/org/.%2E/other", "https://git.example/org%2f..%2fother",
    "https://git.example/org/./web", "https://git.example/org//web", "https://git.example/org\\..\\other", "https://git.example/org%5cweb",
    "https://git.example/org/web?x=1", "https://git.example/org/web#x", "https://git.example/org/%00", "https://git.example/org/%zz",
    "https://user@git.example/org/web", "https://git.example./org/web", "https://git.example", "https:///org/web",
    "http://git.example/org/web", "ftp://git.example/web", "git://git.example/web", "ext::sh -c id", "ext::sh%20-c%20id", "fd::17",
    "transport::https://git.example/web", "--upload-pack=id", "-c", "/srv/git/web.git", "../web", "file://server/share/web", "file:web", "file:///srv/../etc",
  ])("refuses %s outright", text => {
    expect(parseRepositorySource(text)).toBeNull();
  });

  it("limits SSH to the granted account, host, port and path without borrowing an HTTPS grant", () => {
    const asked = parseAllowedSource("ssh://git@git.example:2222/org/web.git")!;
    expect(asked).toMatchObject({ kind: "ssh" });
    expect(allowsSource([parseAllowedSource("ssh://git@git.example:2222/org")!], asked)).toBe(true);
    for (const entry of ["ssh://bob@git.example:2222/org", "ssh://git@git.example/org", "ssh://git@git.example:2222/or",
      "ssh://git@other.example:2222/org", "https://git.example:2222/org", "git@git.example:org"])
      expect(allowsSource([parseAllowedSource(entry)!], asked)).toBe(false);
    for (const invalid of ["ssh://git@git.example/org/../web", "ssh://-o@host/path", "ssh://git@-host/path", "git@host:~root/web",
      "ssh://git@example/a%2Fb", "git@host:org;id", "git@host:org/web\n", "git+ssh://git.example/web", "git.example:org/web"])
      expect(parseAllowedSource(invalid)).toBeNull();
  });

  it("compares an origin by its parsed address, with or without the .git ending", () => {
    expect(sameSource(source("https://git.example/org/web.git"), source("https://git.example/org/web/"))).toBe(true);
    expect(sameSource(source("https://git.example/org/web"), source("https://git.example/org/web/more"))).toBe(false);
    expect(sameSource(source("https://git.example/org/web"), source("https://git.example/org/webs"))).toBe(false);
  });

  it("follows a file source to its real folder before comparing it", () => {
    const t = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "zeros-source-")));
    dirs.push(t);
    for (const name of ["allowed/web.git", "allowed-evil/web.git", "secret"]) fs.mkdirSync(path.join(t, name), { recursive: true });
    fs.symlinkSync(path.join(t, "secret"), path.join(t, "allowed", "link"), "junction");
    const url = (name: string) => new URL("file://" + (process.platform === "win32" ? "/" : "") + path.join(t, name).replaceAll("\\", "/")).href;
    expect(allows(url("allowed"), url("allowed/web.git"))).toBe(true);
    expect(allows(url("allowed"), url("allowed-evil/web.git"))).toBe(false);
    expect(allows(url("allowed"), url("allowed/link"))).toBe(false);
    expect(allows(url("allowed"), url("allowed/missing"))).toBe(false);
    expect(allows("https://git.example", url("allowed/web.git"))).toBe(false);
  });

  it("refuses a folder whose repository is somewhere else", () => {
    const t = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "zeros-source-")));
    dirs.push(t);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd: t, stdio: "ignore" });
    git("init", "-q", "private");
    git("-C", "private", "commit", "-q", "--allow-empty", "-m", "x");
    fs.mkdirSync(path.join(t, "allowed"));
    git("-C", "private", "worktree", "add", "-q", path.join(t, "allowed", "linked"));
    git("init", "-q", "allowed/own");
    git("init", "-q", "--bare", "allowed/bare.git");
    fs.mkdirSync(path.join(t, "allowed", "aliased"));
    fs.symlinkSync(path.join(t, "private", ".git"), path.join(t, "allowed", "aliased", ".git"), "junction");
    const url = (name: string) => pathToFileURL(path.join(t, name)).href;
    for (const [name, expected] of [["own", true], ["bare.git", true], ["linked", false], ["aliased", false]] as const)
      expect(allows(url("allowed"), url(`allowed/${name}`)), name).toBe(expected);
    // A worktree's own Git folder names the repository it belongs to, just as its `.git` file does.
    expect(allows(url("private"), url("private/.git/worktrees/linked"))).toBe(false);
  });

  it("reads a Windows drive, and never a share or a device", () => {
    expect(source("file:///C:/git/web.git", "win32")).toMatchObject({ kind: "file", path: "C:\\git\\web.git" });
    expect(sameSource(source("file:///C:/Git/Web.git", "win32"), source("file:///c:/git/web.git", "win32"))).toBe(true);
    for (const text of ["file:///git/web", "file://server/share/web", "file:////server/share/web", "file:///C:/git/..%5Cweb", "file:///C|/git/web", "C:\\git\\web", "C:/git/web"])
      expect(parseRepositorySource(text, "win32"), text).toBeNull();
  });
});

describe("the address a checkout already here came from", () => {
  const matches = (origin: string, text: string) => {
    const from = originSource(origin);
    return from !== null && sameSource(from, source(text));
  };
  it.each([
    ["git@git.example:org/web.git", "https://git.example/org/web"], ["git@git.example:/org/web", "https://git.example/org/web.git"],
    ["ssh://git@git.example/org/web.git", "https://git.example/org/web"], ["ssh://git@git.example:22/org/web/", "https://git.example/org/web"],
    ["git+ssh://git@GIT.example/org/web", "https://git.example:443/org/web"], ["git@github.com:Withso/Zeros.git", "https://github.com/withso/zeros"],
    ["git@git.example:org/group/web", "https://git.example/org/group/web"], ["https://me@git.example/org/web", "https://git.example/org/web"],
  ])("%s is %s", (origin, text) => {
    expect(matches(origin, text)).toBe(true);
  });

  it.each([
    ["another host", "git@git.example.evil:org/web", "https://git.example/org/web"], ["a subdomain", "git@ssh.git.example:org/web", "https://git.example/org/web"],
    ["an SSH alias", "git@git.example-work:org/web", "https://git.example/org/web"], ["another path", "git@git.example:org/web2", "https://git.example/org/web"],
    ["another case", "git@git.example:Org/web", "https://git.example/org/web"], ["a longer path", "git@git.example:srv/org/web", "https://git.example/org/web"],
    ["an SSH port", "ssh://git@git.example:2222/org/web", "https://git.example/org/web"], ["the same odd port", "ssh://git@git.example:8443/org/web", "https://git.example:8443/org/web"],
    ["an HTTPS port", "git@git.example:org/web", "https://git.example:8443/org/web"], ["the HTTPS port over SSH", "ssh://git@git.example:443/org/web", "https://git.example/org/web"],
    ["plain HTTP", "git@localhost:org/web", "http://localhost/org/web"],
    ["a person's own account", "alice@git.example:org/web", "https://git.example/org/web"], ["no account", "git.example:org/web", "https://git.example/org/web"],
    ["a home folder", "ssh://git@git.example/~alice/web", "https://git.example/~alice/web"], ["a home folder", "git@git.example:~/org/web", "https://git.example/~/org/web"],
    ["a parent folder", "git@git.example:org/../web", "https://git.example/web"], ["an encoded parent", "ssh://git@git.example/org/%2e%2e/web", "https://git.example/web"],
    ["a password", "ssh://git:secret@git.example/org/web", "https://git.example/org/web"], ["an option", "ssh://-oProxyCommand=id/org/web", "https://git.example/org/web"],
  ])("tells %s apart: %s", (_name, origin, text) => {
    expect(matches(origin, text)).toBe(false);
  });

  it("keeps scp relative paths separate from absolute SSH paths", () => {
    const scp = parseAllowedSource("git@git.example:org")!;
    expect(allowsSource([scp], parseAllowedSource("git@git.example:org/web.git")!)).toBe(true);
    expect(allowsSource([scp], parseAllowedSource("ssh://git@git.example/org/web")!)).toBe(false);
    expect(allowsSource([parseAllowedSource("git@git.example:org/web.git")!], parseAllowedSource("git@git.example:org/web")!)).toBe(false);
  });
});

describe("a prepared repository's name", () => {
  it.each([
    ["https://git.example/org/web.git", "web"], ["https://git.example/org/My%20App", "My-App"], ["https://git.example/org/.github", "github"],
    ["https://git.example/org/%C3%A9%C3%A9", "repository"], [`https://git.example/org/${"x".repeat(200)}`, "x".repeat(64)],
  ])("%s becomes %s", (text, name) => {
    expect(sourceName(source(text))).toBe(name);
  });
});
