import { execFileSync, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { App } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installExitBound } from "../exit-bound";

describe.skipIf(process.platform === "win32")("a closed app that still waits for something", () => {
  let folder: string, log: string;
  beforeEach(() => { folder = mkdtempSync(path.join(tmpdir(), "zeros-exit-")); log = path.join(folder, "main.log"); });
  afterEach(() => { rmSync(folder, { recursive: true, force: true }); });

  /** A process of its own, as a closed app has no more say in how it ends. */
  const run = (then: string) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
      import fs from "node:fs";
      // Node 22 loads this TypeScript file as CommonJS under tsx, where named imports are not detected.
      const loaded = await import(${JSON.stringify(path.resolve(__dirname, "../exit-bound.ts"))});
      (loaded.boundExit ?? loaded.default.boundExit)(${JSON.stringify(log)}, 500);
      ${then}
    `], { stdio: ["ignore", "ignore", "inherit"] });
    return { child, exit: once(child, "exit", { signal: AbortSignal.timeout(10_000) }).finally(() => child.kill("SIGKILL")) };
  };

  it("is ended, and the log says so", async () => {
    // Opening a pipe that nobody writes to never returns, like a file on a disk that doesn't answer.
    const pipe = path.join(folder, "pipe");
    execFileSync("mkfifo", [pipe]);
    const { exit } = run(`fs.openSync(${JSON.stringify(pipe)}, "r");`);
    expect(await exit).toEqual([null, "SIGKILL"]);
    await vi.waitFor(() => expect(readFileSync(log, "utf8")).toMatch(
      /^\[\d{4}-\d\d-\d\dT[\d:]+Z\] WARN \[Zeros\] the closed app was still running after 0\.5 s and was ended\n$/));
  });

  it("is left alone when it ends by itself", async () => {
    const { exit } = run("process.exit(3);");
    expect(await exit).toEqual([3, null]);
    await delay(1_000);
    expect(existsSync(log)).toBe(false);
  });
});

it("starts the limit only once the app quits, after asking every session to save", () => {
  const app = new EventEmitter(), order: string[] = [];
  installExitBound(app as unknown as App, "/logs/main.log", logPath => { order.push(`limit ${logPath}`); });
  const session = (name: string, gone = false) => ({
    flushStorageData: () => { if (gone) throw new Error("gone"); order.push(`${name} storage`); },
    cookies: { flushStore: async () => { order.push(`${name} cookies`); } },
  });
  app.emit("session-created", session("window"));
  app.emit("session-created", session("closed", true));
  app.emit("session-created", session("browser"));
  app.emit("before-quit");
  app.emit("will-quit");
  expect(order).toEqual([]);
  app.emit("quit");
  expect(order).toEqual(["window storage", "window cookies", "browser storage", "browser cookies", "limit /logs/main.log"]);
});
