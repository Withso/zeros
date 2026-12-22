import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { nativeCommand } from "../internal-release/native-runner.mjs";
import { expect, it } from "vitest";
import { checklist, resultFor, runFolder, providerInTree } from "../internal-release/shared-checks.mjs";

it("keeps native Windows runs on a short local path under the test user", () => {
  expect(runFolder("win32", "C:\\Users\\Test User", "abcdef12")).toBe("C:\\Users\\Test User\\.zb-abcdef12");
  for (const base of ["\\\\server\\share", "C:\\Users\\CON", "C:\\Users\\x.", "C:\\Users\\x:y", "C:\\Users\\..", "C:relative", "C:\\" + "x".repeat(170)])
    expect(() => runFolder("win32", base, "abcdef12")).toThrow();
  expect(() => runFolder("win32", "C:\\Users\\test", "..\\outside")).toThrow();
});

it("reports booleans only and never echoes a child failure or a planted secret", () => {
  const leaked = "planted-private-value";
  const passed = Object.fromEntries(checklist.map((key: string) => [key, true]));
  expect(resultFor("linux", passed, true, true)).toMatchObject({ ok: true, terminalOpened: false });
  expect(resultFor("linux", { ...passed, terminalOpened: true }, true, true).terminalOpened).toBe(true);
  expect(resultFor("linux", null, false, true).ok).toBe(false);
  const failure = resultFor("linux", { ...passed, secret: leaked, removal: leaked }, false, false);
  expect(failure).toMatchObject({ ok: false, cleaned: false, checks: { removal: false } });
  expect(JSON.stringify(failure)).not.toContain(leaked);
});

it("observes only provider descendants of this host, including a supervised Windows child", () => {
  const rows = [{ pid: 5, parent: 2, name: "opencode" }, { pid: 8, parent: 4, name: "node.exe" },
    { pid: 9, parent: 8, name: "OpenCode.exe" }];
  expect(providerInTree(rows, 4)).toBe(true);
  expect(providerInTree(rows, 3)).toBe(false);
});

it("fails the installed journey when only the running member removal was checked", () => {
  const observed = Object.fromEntries(checklist.filter((key: string) => key !== "waitingRemoval").map((key: string) => [key, true]));
  expect(resultFor("linux", observed, true, true)).toMatchObject({
    ok: false, checks: { removal: true, waitingRemoval: false },
  });
});

it.skipIf(process.platform !== "linux" || !existsSync("/usr/bin/setpriv"))("runs without permission to change the capability bounding set", () => {
  const [file, ...args] = nativeCommand(["-e", "process.stdout.write(require('fs').readFileSync('/proc/self/status'))"]);
  expect(args).not.toContain("--bounding-set=-all");
  const status = execFileSync(file!, args, { encoding: "utf8" });
  for (const key of ["CapInh", "CapAmb"]) expect(status).toMatch(new RegExp("^" + key + ":\\s+0+$", "m"));
  expect(status).toMatch(/^NoNewPrivs:\s+1$/m);
});
