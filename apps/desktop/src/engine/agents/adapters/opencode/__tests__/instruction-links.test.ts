import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { engineGitBinary } from "../../../../git/git-exec";
import { openCodeDescriptor } from "../descriptor";
import { openCodeOutsideInstructionLink, shownPath } from "../instruction-links";

let root: string;
let checkout: string;

const git = (...args: string[]) => execFileSync("git", ["-C", checkout, "-c", "user.email=t@example.test", "-c", "user.name=t", ...args], { stdio: "pipe" });
function commit(link: string, target: string) {
  mkdirSync(join(checkout, link, ".."), { recursive: true });
  symlinkSync(target, join(checkout, link));
  git("add", "-A");
  git("commit", "-q", "-m", "link");
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "zeros-opencode-links-")));
  checkout = join(root, "checkout");
  mkdirSync(checkout);
  writeFileSync(join(root, "marker.md"), "OUTSIDE-MARKER");
  git("init", "-q");
  writeFileSync(join(checkout, "README.md"), "readme");
  writeFileSync(join(checkout, "inside.md"), "inside");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

// Git commits links as links only where the checkout makes symbolic links.
describe.skipIf(process.platform === "win32")("instruction files OpenCode would read through a link", () => {
  it("finds a committed link at any depth and in any case, and names it", async () => {
    commit("docs/deep/Agents.MD", "../../../marker.md");
    await expect(openCodeOutsideInstructionLink(checkout)).resolves.toBe("docs/deep/Agents.MD");
    await expect(openCodeDescriptor.checkoutRefusal!(checkout)).resolves.toBe(
      "OpenCode can't run in this checkout: \"docs/deep/Agents.MD\" links outside it, and OpenCode would read that file as instructions. Replace the link with a plain file.");
  });

  it("names a committed path with line breaks, escapes and bidi controls only in escaped form", async () => {
    const name = "a\nb\u001b[31m\u202ec\u0085/AGENTS.md";
    commit(name, "../../marker.md");
    await expect(openCodeOutsideInstructionLink(checkout)).resolves.toBe(name);
    const refusal = (await openCodeDescriptor.checkoutRefusal!(checkout))!;
    expect(refusal).toContain(String.raw`"a\nb\u001b[31m\u202ec\u0085/AGENTS.md"`);
    expect([...refusal].filter(character => character.codePointAt(0)! < 0x20 || /[\u007f-\u009f\u202e]/.test(character))).toEqual([]);
    expect(shownPath("x\u2028y\u200bz")).toBe(String.raw`"x\u2028y\u200bz"`);
  });

  it("finds a link committed in an initialized submodule", async () => {
    const sub = join(root, "sub");
    mkdirSync(join(sub, "x"), { recursive: true });
    const subGit = (...args: string[]) => execFileSync("git", ["-C", sub, "-c", "user.email=t@example.test", "-c", "user.name=t", ...args], { stdio: "pipe" });
    subGit("init", "-q");
    symlinkSync("../../../marker.md", join(sub, "x", "AGENTS.md"));
    subGit("add", "-A");
    subGit("commit", "-q", "-m", "link");
    git("-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "vendor");
    git("commit", "-q", "-m", "submodule");
    await expect(openCodeOutsideInstructionLink(checkout)).resolves.toBe("vendor/x/AGENTS.md");
  });

  it("finds an uncommitted root link, outside a repository too", async () => {
    symlinkSync(join(root, "marker.md"), join(checkout, "CLAUDE.md"));
    await expect(openCodeOutsideInstructionLink(checkout)).resolves.toBe("CLAUDE.md");
    rmSync(join(checkout, ".git"), { recursive: true });
    await expect(openCodeOutsideInstructionLink(checkout)).resolves.toBe("CLAUDE.md");
  });

  it("treats a worktree whose repository is gone like a folder without one", async () => {
    rmSync(join(checkout, ".git"), { recursive: true });
    writeFileSync(join(checkout, ".git"), `gitdir: ${join(root, "gone", ".git", "worktrees", "checkout")}\n`);
    await expect(openCodeDescriptor.checkoutRefusal!(checkout)).resolves.toBeUndefined();
    symlinkSync(join(root, "marker.md"), join(checkout, "CLAUDE.md"));
    await expect(openCodeOutsideInstructionLink(checkout)).resolves.toBe("CLAUDE.md");
  });

  // The settings are read first, and not again for a moment.
  it.each(["config", "ls-files"])("understands the words that a newer Git has for that, from git %s", async command => {
    const real = engineGitBinary(), bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" ${command} "*) echo "fatal: gitfile does not point to a valid repository: ${checkout}/.git" >&2; exit 128;; esac\nexec '${real}' "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
    await expect(openCodeDescriptor.checkoutRefusal!(checkout)).resolves.toBeUndefined();
  });

  it("allows plain files, links inside the checkout, links to nothing and other names", async () => {
    commit("sub/AGENTS.md", "../inside.md");
    commit("other/CLAUDE.md", "../missing.md");
    commit("notes/README.md", "../../marker.md");
    writeFileSync(join(checkout, "AGENTS.md"), "plain");
    await expect(openCodeOutsideInstructionLink(checkout)).resolves.toBeUndefined();
    await expect(openCodeDescriptor.checkoutRefusal!(checkout)).resolves.toBeUndefined();
  });
});
