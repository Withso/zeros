import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { allowsSource, parseAllowedSource, parseRepositorySource, sameSource, sourceName } from "../repository-source";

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

  it("names an SSH address as one, so it is refused with what to do instead", () => {
    for (const text of ["git@git.example:org/web.git", "ssh://git@git.example/org/web", "git+ssh://git.example/web", "git.example:org/web"])
      expect(parseRepositorySource(text)).toEqual({ kind: "ssh" });
    expect(parseAllowedSource("git@git.example:org")).toBeNull();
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

  it("reads a Windows drive, and never a share or a device", () => {
    expect(source("file:///C:/git/web.git", "win32")).toMatchObject({ kind: "file", path: "C:\\git\\web.git" });
    expect(sameSource(source("file:///C:/Git/Web.git", "win32"), source("file:///c:/git/web.git", "win32"))).toBe(true);
    for (const text of ["file:///git/web", "file://server/share/web", "file:////server/share/web", "file:///C:/git/..%5Cweb", "file:///C|/git/web", "C:\\git\\web", "C:/git/web"])
      expect(parseRepositorySource(text, "win32"), text).toBeNull();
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
