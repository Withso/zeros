import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pathFrontCommand, withoutZshFolder, withZshFolder, writeZshFolder } from "../shell-path-front";

const shells = ["/bin/bash", "/bin/zsh"].filter(existsSync), FILES = [".zshenv", ".zprofile", ".zshrc", ".zlogin"];

describe.skipIf(process.platform === "win32").each(shells)("a folder goes in front of the PATH in %s", shell => {
  it.each([
    ["/a:/ours x$:/b", "/ours x$:/a:/b"],
    ["/a:/b:/ours x$", "/ours x$:/a:/b"],
    // Already in front, not there, and only a part of another name.
    ["/ours x$:/a", "/ours x$:/a"],
    ["/ours x$", "/ours x$"],
    ["/a:/b", "/a:/b"],
    ["/a:/ours x$/deep", "/a:/ours x$/deep"],
  ])("%s", (before, after) => {
    const found = spawnSync(shell, ["-c", `${pathFrontCommand("/ours x\\$")}; printf %s "$PATH"`], { env: { PATH: before, SHLVL: "1" }, encoding: "utf8" });
    expect(found.stdout, found.stderr).toBe(after);
  });
});

describe.skipIf(!existsSync("/bin/zsh"))("a zsh folder of Zeros' own", () => {
  let root: string, home: string, ours: string;
  beforeEach(async () => {
    root = mkdtempSync(path.join(tmpdir(), "zeros zsh'folder-"));
    [home, ours] = [path.join(root, "home"), path.join(root, "ours")];
    for (const folder of [home, ours, path.join(root, "dots")]) mkdirSync(folder);
    await writeZshFolder(ours);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  /** Each file of the person sets a variable and puts a folder of theirs in front. */
  const person = (folder: string) => {
    for (const name of FILES) writeFileSync(path.join(folder, name), `export FROM_${name.slice(1)}="\${ZDOTDIR-none}"\nexport PATH="/theirs:$PATH"\n`);
  };
  const run = (args: string[], env: Record<string, string>, command = 'print -r -- "$PATH|$FROM_zshenv|$FROM_zprofile|$FROM_zshrc|$FROM_zlogin|${ZDOTDIR-none}"') => {
    const found = spawnSync("/bin/zsh", [...args, command], { env: { HOME: home, TERM: "dumb", PATH: `${ours}:/usr/bin:/bin`, ...env }, encoding: "utf8" });
    const [PATH, ...seen] = found.stdout.trim().split("|");
    return { first: PATH?.split(":")[0], times: PATH?.split(":").filter(folder => folder === ours).length, seen, error: found.stderr };
  };
  const own = () => path.join(ours, "zsh-files");

  it("reads all of the person's files and stays in front, also in Codex's order", () => {
    person(home);
    expect(run(["-lc"], {})).toMatchObject({ first: "/theirs" });
    const env = withZshFolder({}, ours);
    expect(run(["-lc"], env)).toEqual({ first: ours, times: 1, seen: ["none", "none", "", "none", own()], error: "" });
    expect(run(["-lic"], env)).toMatchObject({ first: ours, times: 1, seen: ["none", "none", "none", "none", own()] });
    // Codex reads .zshrc after a login shell's files, keeps the result and starts the command with it.
    const codex = 'source "$ZDOTDIR/.zshrc"; exec /bin/zsh -c \'print -r -- "$PATH|$FROM_zshenv|$FROM_zprofile|$FROM_zshrc|$FROM_zlogin|${ZDOTDIR-none}"\'';
    // What the command starts finds the person's own files again.
    expect(run(["-lc"], env, codex)).toEqual({ first: ours, times: 1, seen: ["none", "none", "none", "none", "none"], error: "" });
  });

  it("reads a ZDOTDIR of the person's own, and follows one that their .zshenv or .zprofile sets", () => {
    const dots = path.join(root, "dots");
    person(dots);
    expect(run(["-lic"], withZshFolder({ ZDOTDIR: dots }, ours))).toEqual({ first: ours, times: 1, seen: [dots, dots, dots, dots, own()], error: "" });
    const sets = `export ZDOTDIR='${dots.replace("'", "'\\''")}'\n`;
    writeFileSync(path.join(home, ".zshenv"), sets);
    expect(run(["-lic"], withZshFolder({}, ours))).toMatchObject({ first: ours, times: 1, seen: ["", dots, dots, dots, own()] });
    rmSync(path.join(home, ".zshenv"));
    writeFileSync(path.join(home, ".zprofile"), sets);
    // Not read, as zsh itself has it.
    writeFileSync(path.join(home, ".zshrc"), "export FROM_zshrc=home\n");
    expect(run(["-lic"], withZshFolder({}, ours))).toMatchObject({ first: ours, times: 1, seen: ["", "", dots, dots, own()] });
  });

  it("gives back the person's ZDOTDIR to another Zeros", () => {
    for (const env of [{ A: "1" }, { A: "1", ZDOTDIR: "/dots" }] as Record<string, string>[]) {
      expect(withoutZshFolder(withZshFolder(env, ours))).toEqual(env);
      expect(withZshFolder(withZshFolder(env, "/before"), ours)).toEqual(withZshFolder(env, ours));
      expect(withoutZshFolder(env)).toEqual(env);
    }
  });
});
