import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { expect, it } from "vitest";

const require = createRequire(import.meta.url);

it.runIf(process.platform === "darwin" || Boolean(process.env.DISPLAY))("opens a window after installing account services with an unreadable sign-in", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "startup-window-"));
  const file = path.join(dir, "secrets.json");
  try {
    await fs.writeFile(file, "{}", { mode: 0 });
    // Privileged test runners can still read a mode-zero file.
    if (await fs.readFile(file).catch(() => null)) { await fs.unlink(file); await fs.mkdir(file); }
    const outfile = path.join(dir, "main.cjs");
    await build({
      bundle: true, platform: "node", format: "cjs", external: ["electron", "sass"], logLevel: "silent", outfile,
      define: { "import.meta.url": "moduleUrl" }, banner: { js: 'const moduleUrl = require("node:url").pathToFileURL(__filename).href;' },
      stdin: { resolveDir: path.resolve(import.meta.dirname, ".."), contents: `
        const { app, BrowserWindow } = require("electron");
        app.setPath("userData", __dirname);
        app.whenReady().then(async () => {
          const { authGetSessionUser } = require("./ipc/commands/auth-session");
          const { installNotifyUser } = require("./notify-user/install");
          const { installDirectTerminals } = require("./cloud-terminal/install");
          const { installDirectReads } = require("./cloud-reads/install");
          const unreadable = authGetSessionUser({ distinguishUnreadable: true }) === "unreadable";
          const local = { device: () => undefined };
          const services = [installNotifyUser(), installDirectTerminals(local), installDirectReads(local)];
          const win = new BrowserWindow();
          await win.loadURL("about:blank");
          if (unreadable && win.isVisible()) console.log("window opened");
          services.forEach(service => service.dispose());
          app.quit();
        }).catch(() => app.exit(1));
      ` },
    });
    const env = { ...process.env, ZEROS_DATA_DIR: dir, ZEROS_SHARED_SECRETS_DIR: dir };
    delete (env as Record<string, unknown>).ELECTRON_RUN_AS_NODE;
    const args = process.platform === "linux" ? ["--no-sandbox", outfile] : [outfile];
    const { stdout } = await promisify(execFile)(require("electron") as string, args, { env, timeout: 15_000 });
    expect(stdout).toContain("window opened");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}, 40_000);
