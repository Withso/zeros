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

describe("the end of a quit app", () => {
  const start = (updating = false) => {
    const app = Object.assign(new EventEmitter(), { quit: () => { app.emit("will-quit", { preventDefault: () => order.push("held") }); } });
    const order: string[] = [];
    installExitBound(app as unknown as App, "/logs/main.log", {
      updating: () => updating, bundle: null, bound: logPath => { order.push(`limit ${logPath}`); }, end: () => { order.push("end"); },
    });
    for (const name of ["window", "gone", "browser"]) app.emit("session-created", {
      flushStorageData: () => { if (name === "gone") throw new Error("gone"); order.push(`${name} storage`); },
      cookies: { flushStore: async () => { order.push(`${name} cookies`); } },
    });
    return { app, order };
  };
  const SAVED = ["window storage", "window cookies", "browser storage", "browser cookies"];

  it.skipIf(process.platform === "win32")("saves every session while it is still held, then goes at once", async () => {
    const { app, order } = start(), again = vi.spyOn(app, "quit");
    app.quit();
    await vi.waitFor(() => expect(again).toHaveBeenCalledTimes(2));
    app.emit("quit");
    expect(order).toEqual(["held", ...SAVED, "end"]);
  });

  it("leaves an update to its installer and only limits the wait", () => {
    const { app, order } = start(true);
    app.quit();
    app.emit("quit");
    expect(order).toEqual([...SAVED, "limit /logs/main.log"]);
  });
});
