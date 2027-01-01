import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);

// Opening a pipe that nobody writes to never returns, like a name lookup on a poor network. Electron waits for it after the last window.
describe.runIf(process.platform === "darwin" || (process.platform === "linux" && process.env.DISPLAY))("quitting with a real window", () => {
  let dir: string, main: string;
  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "quit-window-"));
    main = path.join(dir, "main.cjs");
    execFileSync("mkfifo", [path.join(dir, "pipe")]);
    fs.writeFileSync(path.join(dir, "page.html"), "<title>t</title>");
    // Stands in for macOS' "open".
    fs.writeFileSync(path.join(dir, "open"), `#!/bin/sh\nkill -0 "$(cat "${dir}/pid")" 2>/dev/null && echo early >> "${dir}/opened"\necho "$1" >> "${dir}/opened"\n`, { mode: 0o755 });
    await build({
      bundle: true, platform: "node", format: "cjs", external: ["electron"], logLevel: "silent", outfile: main,
      stdin: { resolveDir: path.resolve(import.meta.dirname, ".."), contents: `
        const fs = require("node:fs"), path = require("node:path"), { app, BrowserWindow } = require("electron");
        const { installExitBound } = require("./exit-bound"), { runQuitSteps } = require("./quit-barrier");
        app.setPath("userData", path.join(__dirname, "data"));
        installExitBound(app, path.join(__dirname, "main.log"), { updating: () => false, bundle: "/Applications/Test.app", open: path.join(__dirname, "open") });
        let ready = false;
        app.on("before-quit", event => { if (ready) return; event.preventDefault(); void runQuitSteps().then(() => { ready = true; app.quit(); }); });
        app.whenReady().then(async () => {
          fs.writeFileSync(path.join(__dirname, "pid"), String(process.pid));
          const win = new BrowserWindow({ width: 300, height: 200 });
          await win.loadFile("page.html");
          const run = code => win.webContents.executeJavaScript(code);
          console.log("kept " + await run("localStorage.getItem('kept')"));
          fs.open(path.join(__dirname, "pipe"), "r", () => {});
          await run("localStorage.setItem('kept', '" + process.env.ROUND + "')");
          win.on("closed", () => { if (process.env.CLICK) app.emit("activate"); });
          console.log("quit");
          app.quit();
        });
      ` },
    });
  });
  afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const round = async (ROUND: string, CLICK = "") => {
    const env = { ...process.env, ROUND, CLICK } as Record<string, string | undefined>;
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(require("electron") as string, [...(process.platform === "linux" ? ["--no-sandbox"] : []), main], { env, stdio: ["ignore", "pipe", "ignore"] });
    let said = "", asked = 0;
    child.stdout.on("data", data => { said += data; if (said.includes("quit")) asked ||= Date.now(); });
    await once(child, "exit", { signal: AbortSignal.timeout(15_000) }).finally(() => child.kill("SIGKILL"));
    return { said, took: Date.now() - asked };
  };

  it("is gone at once whatever it still waits for, with everything saved", async () => {
    expect((await round("one")).took).toBeLessThan(2_500);
    const second = await round("two");
    expect(second.said).toContain("kept one");
    expect(second.took).toBeLessThan(2_500);
    expect(fs.existsSync(path.join(dir, "opened"))).toBe(false);
  }, 40_000);

  it("opens again once it is gone when its icon was clicked meanwhile", async () => {
    await round("three", "yes");
    await vi.waitFor(() => expect(fs.readFileSync(path.join(dir, "opened"), "utf8")).toBe("/Applications/Test.app\n"), { timeout: 5_000 });
  }, 40_000);
});
