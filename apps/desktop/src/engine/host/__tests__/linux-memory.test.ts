import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { linuxWorkload } from "../linux-workload";
import { accountShell } from "../account-shell";
import { linuxWorkspaceCommand, linuxWorkspaceShell } from "../linux-workspace-shell";

it.skipIf(process.platform !== "linux" || process.getuid?.() === 0)("sets the score before either terminal or a limited command can fork, leaving the host alone", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "terminal-"));
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
  const program = join(root, "fake shell");
  writeFileSync(join(root, ".git"), "");
  writeFileSync(program, `#!/bin/sh
case "$1" in --help) exit 0;; --unshare-user) printf ZEROS_READY;; esac
cat /proc/self/oom_score_adj
cat >/dev/null
`, { mode: 0o700 });
  vi.stubEnv("SHELL", program);
  const host = () => Number(readFileSync("/proc/self/oom_score_adj", "utf8"));
  const before = host(), expected = Math.max(before, 800);
  for (const open of [accountShell(null), linuxWorkspaceShell(program)]) {
    const pty = open(root, { cols: 80, rows: 24 }, () => true);
    let output = "";
    pty.onData(chunk => { output += chunk; });
    try { await vi.waitFor(() => expect(output.trim()).toBe(String(expected)), { timeout: 3_000 }); }
    finally { pty.kill("SIGKILL"); }
  }
  const result = await linuxWorkspaceCommand(program)(root, "true", AbortSignal.timeout(5_000), () => true);
  expect(result.output.trim()).toBe("ZEROS_READY" + expected);
  expect(host()).toBe(before);
});

it.runIf(process.platform === "linux")("raises only a lower score and still runs with no writable procfs", () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "oom-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const score = join(root, "score");
  const [shell, args] = linuxWorkload("/bin/printf", ["%s", "a $name; *"]);
  const run = (file: string) => execFileSync(shell, args.map(arg => arg.replaceAll("/proc/self/oom_score_adj", file)), { encoding: "utf8" });
  for (const value of [0, 950]) {
    writeFileSync(score, value + "\n");
    expect(run(score)).toBe("a $name; *");
    expect(Number(readFileSync(score, "utf8"))).toBe(Math.max(value, 800));
  }
  expect(run(join(root, "missing"))).toBe("a $name; *");
});

it.runIf(process.platform === "linux").each([true, false])("joins its group before the program starts, and starts it all the same without (group there: %s)", there => {
  const group = mkdtempSync(join(realpathSync(tmpdir()), "a 'group' "));
  onTestFinished(() => rmSync(group, { recursive: true, force: true }));
  if (!there) rmSync(group, { recursive: true });
  const [shell, args] = linuxWorkload("/bin/sh", ["-c", "cat \"$1/cgroup.procs\" 2>/dev/null; cat /proc/self/oom_score_adj; printf %s \"$2\"", "x", group, "a $name; *"], undefined, group);
  expect(execFileSync(shell, args, { encoding: "utf8" })).toBe(`${there ? 0 : ""}${Math.max(800, Number(readFileSync("/proc/self/oom_score_adj", "utf8")))}\na $name; *`);
  // Without a group its command line stays as it was.
  expect(linuxWorkload("/bin/true", ["a"])[1].slice(-3)).toEqual(["sh", "/bin/true", "a"]);
});
