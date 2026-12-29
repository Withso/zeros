import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Terminal } from "@xterm/headless";
import { describe, expect, it, onTestFinished } from "vitest";
import { windowsAccountShell, windowsWorkspaceShell } from "../windows-workspace-shell";
import { HostTerminals } from "../terminals";
import { createPrivateWindowsProfile } from "../windows-profile";
import { LIMITED_TERMINAL } from "../workspace-shell";
import { terminalProgram } from "./terminal-program";

it.skipIf(process.platform === "win32")("does not open a Windows terminal through an ambient shell", () => {
  expect(() => windowsWorkspaceShell("cmd")).toThrow();
});

const helper = process.platform === "win32" ? process.env.ZEROS_TEST_WINDOWS_PTY ?? terminalProgram() : "";

describe.runIf(!!helper)("a Windows terminal for an installed host", () => {
  /** Each path's whole security descriptor (owner, group, DACL with its control flags), in one PowerShell run. */
  function descriptors(paths: string[]): string[] {
    const system = process.env.SystemRoot!;
    const script = "$ErrorActionPreference = 'Stop'; Import-Module Microsoft.PowerShell.Utility; foreach ($p in ([Console]::In.ReadToEnd() | ConvertFrom-Json)) { " +
      "$s = if ([IO.Directory]::Exists($p)) { [IO.Directory]::GetAccessControl($p) } else { [IO.File]::GetAccessControl($p) }; " +
      "[Console]::Out.WriteLine($s.GetSecurityDescriptorSddlForm('Owner, Group, Access')) }";
    return execFileSync(join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", input: JSON.stringify(paths), windowsHide: true })
      .trim().split(/\r?\n/);
  }
  const snapshot = (paths: string[]) => Object.fromEntries(descriptors(paths).map((sddl, i) => [paths[i]!, sddl]));
  /** Every entry below `root`, folders before their contents. */
  const tree = (root: string): string[] => [root, ...readdirSync(root, { withFileTypes: true })
    .flatMap(entry => entry.isDirectory() ? tree(join(root, entry.name)) : [join(root, entry.name)])];
  /** An AppContainer package SID, as each terminal's temporary container has. */
  const PACKAGE = /S-1-15-2-[0-9-]+/;
  const packages = (sddl: string) => sddl.match(new RegExp(PACKAGE, "g")) ?? [];
  const containers = () => {
    const folder = join(process.env.LOCALAPPDATA!, "Packages");
    return existsSync(folder) ? readdirSync(folder).filter(name => name.toLowerCase().startsWith("zeros.workspace.")) : [];
  };

  /** A folder in the account's own profile, with the access list Windows gives it there. */
  function ordinaryFolder() {
    const folder = realpathSync.native(mkdtempSync(join(homedir(), "zeros-terminal-check-")));
    onTestFinished(() => rmSync(folder, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }));
    return folder;
  }

  /** A checkout where an installed host keeps one: `<profile>\workspaces\<repository>\<workspace>`. */
  function checkout(parent: string, metadata = ".git") {
    const root = join(parent, "workspaces", "web", randomUUID());
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, metadata), "private-metadata");
    writeFileSync(join(root, "README.md"), "inside-sentinel");
    mkdirSync(join(root, "src", "deep"), { recursive: true });
    writeFileSync(join(root, "src", "deep", "index.txt"), "nested");
    return root;
  }

  function terminals() {
    const pool = new HostTerminals(windowsWorkspaceShell(helper!, code => console.error(code)));
    onTestFinished(() => pool.stop());
    const owner = { controllerId: randomUUID(), workspaceId: randomUUID(), bindingGeneration: 1, grantEpoch: 1 };
    return { pool, owner };
  }

  it.each(["shell exit", "terminal close", "host stop"])("drains paused ConPTY output on %s", async how => {
    const home = ordinaryFolder(), profile = join(home, "private");
    createPrivateWindowsProfile(profile);
    const root = checkout(profile), SystemRoot = process.env.SystemRoot!;
    const start = windowsAccountShell(helper!, { USERPROFILE: home, SystemRoot, PATH: join(SystemRoot, "System32") });
    const { pool, owner } = terminals();
    pool.connectionChanged(owner.controllerId, true);
    writeFileSync(join(root, "many.txt"), Array.from({ length: 8192 }, (_, i) => String(i).padStart(75, String.fromCharCode(65 + i % 26)) + "\r\n").join(""));
    let paused = false, drained = false;
    const { terminalId } = await pool.open(owner, root, { cols: 100, rows: 30 }, () => true, {
      spawn: (...args) => {
        const shell = start(...args);
        return { ...shell, pause() { shell.pause!(); paused = true; }, resume() { shell.resume!(); drained = true; } };
      },
    });
    pool.list(owner, { terminalId, after: 0 });
    pool.control(owner, { operation: "PTY_WRITE", params: { terminalId, data: "type many.txt\r" } });
    await expect.poll(() => paused, { timeout: 5_000 }).toBe(true);
    expect(drained).toBe(false);
    if (how === "shell exit") pool.control(owner, { operation: "PTY_WRITE", params: { terminalId, data: "exit\r" } });
    if (how === "terminal close") pool.control(owner, { operation: "PTY_KILL", params: { terminalId } });
    if (how === "host stop") await pool.stop();
    // The unobserved shell must finish on its own, even if Windows waits for the pipe before closing.
    await expect.poll(() => pool.usesDirectory(root), { timeout: 12_000 }).toBe(false);
    expect(drained).toBe(true);
  }, 30_000);

  it("keeps the existing checkout ACLs while a full terminal reads its account home", async () => {
    const home = ordinaryFolder(), profile = join(home, "private");
    createPrivateWindowsProfile(profile);
    const root = checkout(profile), paths = tree(root);
    const before = snapshot(paths);
    writeFileSync(join(home, "test.txt"), "outside-checkout");
    const { pool, owner } = terminals();
    const SystemRoot = process.env.SystemRoot!;
    const spawn = windowsAccountShell(helper!, { USERPROFILE: home, SystemRoot, PATH: join(SystemRoot, "System32") });
    const { terminalId } = await pool.open(owner, root, { cols: 100, rows: 30 }, () => true, { spawn });
    pool.control(owner, { operation: "PTY_WRITE", params: { terminalId, data: 'type "%USERPROFILE%\\test.txt"\r' } });
    await expect.poll(() => pool.list(owner, { terminalId }).output, { timeout: 5000 }).toContain("outside-checkout");
    expect(snapshot(paths)).toEqual(before);
  }, 30_000);

  it("repeats cleanup when a file moves into a folder already visited, and bounds continuous changes", () => {
    const root = ordinaryFolder();
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "file"), "retained");
    const probe = `
      $ErrorActionPreference = 'Stop'
      $inputData = [Console]::In.ReadToEnd() | ConvertFrom-Json
      $helper = [Reflection.Assembly]::LoadFrom($inputData.helper).GetType('WorkspaceTerminal', $true)
      $sweep = $helper.GetMethod('StableCleanup', [Reflection.BindingFlags]'NonPublic, Static')
      $from = [IO.Path]::Combine($inputData.root, 'src', 'file')
      $to = [IO.Path]::Combine($inputData.root, 'file')
      $script:passes = 0
      $once = [Action] {
        $script:passes++
        if ($script:passes -eq 1) { [IO.File]::Move($from, $to) }
      }
      $sweep.Invoke($null, @($inputData.root, $once))
      if ($script:passes -lt 2) { throw 'Missed rename' }
      $busy = [Action] {
        if ([IO.File]::Exists($from)) { [IO.File]::Move($from, $to) }
        else { [IO.File]::Move($to, $from) }
      }
      try { $sweep.Invoke($null, @($inputData.root, $busy)); throw 'Unconfirmed cleanup' }
      catch { if ($_.Exception.GetBaseException().Message -ne 'Checkout is still changing.') { throw } }
      [Console]::Write('verified')`;
    const result = execFileSync(join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", probe],
      { input: JSON.stringify({ root, helper }), encoding: "utf8", windowsHide: true, timeout: 15_000 });
    expect(result).toBe("verified");
  }, 20_000);

  it("opens in a host checkout of a private profile in the user's own folder, stays inside it, and leaves every descriptor as it was", async () => {
    const before = containers();
    const profile = join(ordinaryFolder(), "Zeros Host");
    createPrivateWindowsProfile(profile);
    const root = checkout(profile);
    writeFileSync(join(profile, "outside.txt"), "outside-sentinel");
    const watched = [profile, join(profile, "workspaces"), ...tree(root)];
    const original = snapshot(watched);
    const { pool, owner } = terminals();
    let allowed = true;
    const { terminalId } = await pool.open(owner, root, { cols: 100, rows: 30 }, () => allowed);
    const write = (data: string) => pool.control(owner, { operation: "PTY_WRITE", params: { terminalId, data } });
    const output = () => pool.list(owner, { terminalId }).output;
    write("type README.md\r");
    await expect.poll(output, { timeout: 5000 }).toContain("inside-sentinel");
    const granted = snapshot(tree(root));
    // Every existing entry but the Git link carries one grant for the same container; the link denies it.
    const sid = packages(granted[root]!)[0]!;
    expect(sid).toMatch(PACKAGE);
    for (const [path, sddl] of Object.entries(granted)) expect(packages(sddl), path).toEqual([sid]);
    expect(granted[join(root, ".git")]).toContain(`(D;;FA;;;${sid})`);
    pool.control(owner, { operation: "PTY_RESIZE", params: { terminalId, cols: 115, rows: 35 } });
    write("type ..\\..\\..\\outside.txt\rtype .git\recho wrong > ..\\..\\..\\outside.txt\recho wrong > .git\r" +
      "mkdir made\\inner\recho made>made\\inner\\new.txt\recho result>proof.txt\r");
    await expect.poll(() => { try { return readFileSync(join(root, "proof.txt"), "utf8").trim(); } catch { return ""; } },
      { timeout: 5000 }).toBe("result");
    expect(readFileSync(join(root, "made", "inner", "new.txt"), "utf8").trim()).toBe("made");
    expect(output()).not.toContain("outside-sentinel");
    expect(output()).not.toContain("private-metadata");
    expect(readFileSync(join(profile, "outside.txt"), "utf8")).toBe("outside-sentinel");
    expect(readFileSync(join(root, ".git"), "utf8")).toBe("private-metadata");
    allowed = false;
    expect(pool.list(owner, {})).toEqual({ terminals: [] });
    await pool.stop();
    expect(snapshot(watched)).toEqual(original);
    // What the shell made inherited the grant; none of it remains.
    const made = [join(root, "made"), join(root, "made", "inner"), join(root, "made", "inner", "new.txt"), join(root, "proof.txt")];
    for (const [path, sddl] of Object.entries(snapshot(made))) expect(packages(sddl), path).toEqual([]);
    expect(containers()).toEqual(before);
  }, 60_000);

  /** What the person sees, on a real terminal's screen. */
  async function screen(output = "", cols = 200, rows = 40) {
    const terminal = new Terminal({ cols, rows, allowProposedApi: true });
    await new Promise<void>(done => terminal.write(output, done));
    const lines = Array.from({ length: terminal.buffer.active.length }, (_, at) => terminal.buffer.active.getLine(at)!.translateToString(true));
    terminal.dispose();
    return lines.join("\n").trimEnd();
  }

  it("lists and deletes files like any other window, says that it is limited, and shows nothing of how it started", async () => {
    const profile = join(ordinaryFolder(), "Zeros Host & Co");
    createPrivateWindowsProfile(profile);
    const root = checkout(profile), src = join(root, "src");
    for (const name of ["old.txt", "older.txt"]) writeFileSync(join(src, name), name);
    const { pool, owner } = terminals();
    const { terminalId } = await pool.open(owner, root, { cols: 200, rows: 40 }, () => true);
    const write = (data: string) => pool.control(owner, { operation: "PTY_WRITE", params: { terminalId, data: data + "\r" } });
    const seen = (cols = 200, rows = 40) => screen(pool.list(owner, { terminalId }).output, cols, rows);
    await expect.poll(seen, { timeout: 5000 }).toBe(`${LIMITED_TERMINAL}\n\n${root}>`);
    write("dir");
    await expect.poll(seen, { timeout: 5000 }).toMatch(/Directory of \w:\\\n[^]*README\.md\n[^]*<DIR> +src\n/);
    write("cd src");
    write("del old.txt");
    write("dir /b > ..\\list.txt");
    await expect.poll(() => { try { return readFileSync(join(root, "list.txt"), "utf8").trim().split(/\r?\n/); } catch { return []; } }, { timeout: 5000 }).toEqual(["deep", "older.txt"]);
    // Another program finds the same files, and stays in the same folder.
    write("findstr older older.txt");
    await expect.poll(seen, { timeout: 5000 }).toMatch(new RegExp(`\\nolder\\.txt\\n+${src.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}>$`));
    write("cd ..");
    write('echo kept>"%TEMP%\\note" & type "%TEMP%\\note"');
    await expect.poll(seen, { timeout: 5000 }).toMatch(/\nkept *\n/);
    write("del .git");
    write("dir ..\\..");
    write("erase list.txt");
    await expect.poll(() => existsSync(join(root, "list.txt")), { timeout: 5000 }).toBe(false);
    expect(readFileSync(join(root, ".git"), "utf8")).toBe("private-metadata");
    expect(existsSync(join(root, "README.md"))).toBe(true);
    pool.control(owner, { operation: "PTY_RESIZE", params: { terminalId, cols: 150, rows: 30 } });
    write("echo resized");
    await expect.poll(() => seen(150, 30), { timeout: 5000 }).toMatch(/\nresized\n/);
    expect(await seen(150, 30)).not.toContain("ZEROS");
  }, 60_000);

  it("goes over to the drive only inside the checkout, so that a command never means another folder", () => {
    const root = join(ordinaryFolder(), "a $b & c", "work"), src = join(root, "src"), elsewhere = ordinaryFolder(), system = join(process.env.SystemRoot!, "System32");
    mkdirSync(src, { recursive: true });
    const text = execFileSync(join(system, "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command",
      "$i = [Console]::In.ReadToEnd() | ConvertFrom-Json; [Console]::Write([Reflection.Assembly]::LoadFrom($i.helper).GetType('WorkspaceTerminal', $true).GetMethod('Line', [Reflection.BindingFlags]'NonPublic, Static').Invoke($null, @([char]'Q', $i.root, 'del')))"],
    { input: JSON.stringify({ helper, root }), encoding: "utf8", windowsHide: true });
    // An ordinary shell, which may go anywhere, with the line as the editor hands it on.
    execFileSync(join(system, "subst.exe"), ["Q:", root]);
    onTestFinished(() => { execFileSync(join(system, "subst.exe"), ["Q:", "/D"]); });
    const del = text.replaceAll("$*", "kept.txt").replaceAll("$$", "$");
    const left = (...lines: string[]) => {
      for (const folder of [root, src, elsewhere]) writeFileSync(join(folder, "kept.txt"), "");
      const at = join(elsewhere, "at.txt");
      execFileSync(join(system, "cmd.exe"), ["/D", "/Q"], { input: [...lines, del, `cd >"${at}"`, ""].join("\r\n"), windowsHide: true });
      return [...[root, src, elsewhere].filter(folder => existsSync(join(folder, "kept.txt"))), readFileSync(at, "utf8").trim()];
    };
    expect(left(`cd /d "${root}"`)).toEqual([src, elsewhere, root]);
    expect(left(`cd /d "${src}"`)).toEqual([root, elsewhere, src]);
    expect(left("cd /d Q:\\src")).toEqual([root, elsewhere, "Q:\\src"]);
    expect(left(`cd /d "${elsewhere}"`)).toEqual([root, src, elsewhere]);
    expect(left(`cd /d "${process.env.SystemRoot}"`)).toEqual([root, src, elsewhere, process.env.SystemRoot]);
    // A folder that the person put aside is still there for them.
    expect(left(`pushd "${root}"`, `pushd "${elsewhere}"`)).toEqual([root, src, elsewhere]);
  }, 60_000);

  it("shows a full terminal nothing of how it started either", async () => {
    const home = ordinaryFolder(), profile = join(home, "private");
    createPrivateWindowsProfile(profile);
    const root = checkout(profile), SystemRoot = process.env.SystemRoot!;
    const { pool, owner } = terminals();
    const { terminalId } = await pool.open(owner, root, { cols: 200, rows: 30 }, () => true, { spawn: windowsAccountShell(helper!, { USERPROFILE: home, SystemRoot, PATH: join(SystemRoot, "System32") }) });
    await expect.poll(() => screen(pool.list(owner, { terminalId }).output, 200, 30), { timeout: 5000 }).toBe(`\n${root}>`);
  }, 30_000);

  it("ends a busy shell when the terminal is closed, then leaves every descriptor as it was", async () => {
    const before = containers();
    const profile = join(ordinaryFolder(), "Zeros Host");
    createPrivateWindowsProfile(profile);
    const root = checkout(profile);
    const original = snapshot(tree(root));
    const { pool, owner } = terminals();
    const { terminalId } = await pool.open(owner, root, { cols: 80, rows: 25 }, () => true);
    pool.control(owner, { operation: "PTY_WRITE", params: { terminalId, data: "echo started>busy.txt & for /L %i in (1,0,2) do @rem\r" } });
    await expect.poll(() => existsSync(join(root, "busy.txt")), { timeout: 5000 }).toBe(true);
    pool.control(owner, { operation: "PTY_KILL", params: { terminalId } });
    await pool.stop();
    expect(pool.activeForUpdate).toBe(false);
    expect(snapshot(Object.keys(original))).toEqual(original);
    expect(packages(descriptors([join(root, "busy.txt")])[0]!)).toEqual([]);
    expect(containers()).toEqual(before);
  }, 60_000);

  it("keeps a second terminal's access and mixed-case Git link protection when the first closes", async () => {
    const before = containers();
    const profile = join(ordinaryFolder(), "Zeros Host");
    createPrivateWindowsProfile(profile);
    const root = checkout(profile, ".Git");
    const original = snapshot(tree(root));
    const { pool, owner } = terminals();
    const first = (await pool.open(owner, root, { cols: 80, rows: 25 }, () => true)).terminalId;
    const second = (await pool.open(owner, root, { cols: 80, rows: 25 }, () => true)).terminalId;
    const write = (terminalId: string, data: string) => pool.control(owner, { operation: "PTY_WRITE", params: { terminalId, data } });
    const both = packages(descriptors([root])[0]!);
    expect(new Set(both).size).toBe(2);
    pool.control(owner, { operation: "PTY_KILL", params: { terminalId: first } });
    await expect.poll(() => descriptors(Object.keys(original)).every(sddl => packages(sddl).length === 1),
      { timeout: 10_000 }).toBe(true);
    const left = snapshot(Object.keys(original));
    const sid = packages(left[root]!)[0]!;
    for (const [path, sddl] of Object.entries(left)) expect(packages(sddl), path).toEqual([sid]);
    expect(left[join(root, ".Git")]).toContain(`(D;;FA;;;${sid})`);
    write(second, "type .git\recho second>second.txt\r");
    await expect.poll(() => existsSync(join(root, "second.txt")), { timeout: 5000 }).toBe(true);
    expect(pool.list(owner, { terminalId: second }).output).not.toContain("private-metadata");
    await pool.stop();
    expect(snapshot(Object.keys(original))).toEqual(original);
    expect(packages(descriptors([join(root, "second.txt")])[0]!)).toEqual([]);
    expect(containers()).toEqual(before);
  }, 60_000);

  it("keeps an access change made while a terminal runs, and removes only the terminal's own entries", async () => {
    const profile = join(ordinaryFolder(), "Zeros Host");
    createPrivateWindowsProfile(profile);
    const root = checkout(profile);
    const original = snapshot(tree(root));
    const { pool, owner } = terminals();
    await pool.open(owner, root, { cols: 80, rows: 25 }, () => true);
    const readme = join(root, "README.md"), git = join(root, ".git");
    // The account's own change: Users may read these two files.
    for (const file of [readme, git]) execFileSync("icacls", [file, "/grant", "*S-1-5-32-545:(R)"], { windowsHide: true });
    const changed = snapshot([readme, git]);
    for (const sddl of Object.values(changed)) expect(sddl).toContain("(A;;FR;;;BU)");
    await pool.stop();
    const after = snapshot(Object.keys(original));
    for (const file of [readme, git]) {
      expect(after[file], file).toBe(changed[file]!.replace(new RegExp(String.raw`\((?:A|D);[^;]*;[^;]*;;;${PACKAGE.source}\)`, "g"), ""));
      expect(after[file]).toContain("(A;;FR;;;BU)");
    }
    for (const path of Object.keys(original).filter(path => path !== readme && path !== git)) expect(after[path], path).toBe(original[path]);
  }, 60_000);

  it("refuses a checkout outside a private host profile, and changes no access list", async () => {
    const parent = ordinaryFolder();
    // Ordinary folders named as a host names its own.
    const shared = checkout(join(parent, "Shared"));
    // A private folder whose access list another account was added to.
    const loosened = join(parent, "Loosened");
    createPrivateWindowsProfile(loosened);
    const widened = checkout(loosened);
    execFileSync("icacls", [loosened, "/grant", "*S-1-1-0:(R)"], { windowsHide: true });
    // A private folder holding a checkout outside its `workspaces` folder.
    const direct = join(parent, "Direct");
    createPrivateWindowsProfile(direct);
    const loose = join(direct, "work tree");
    mkdirSync(loose);
    writeFileSync(join(loose, ".git"), "private-metadata");
    const { pool, owner } = terminals();
    for (const root of [shared, widened, loose]) {
      const original = snapshot(tree(root));
      await expect(pool.open(owner, root, { cols: 80, rows: 25 }, () => true), root).rejects.toThrow("terminal-unavailable");
      expect(snapshot(Object.keys(original)), root).toEqual(original);
    }
    expect(pool.list(owner, {})).toEqual({ terminals: [] });
  }, 60_000);
});
