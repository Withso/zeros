import { build } from "esbuild";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { cursorStandIn, type Turn } from "../../../../../desktop/src/engine/host/__tests__/cursor-stand-in";
import { CursorDriver } from "../driver";

const packageRoot = fileURLToPath(new URL("../../../../", import.meta.url));
const running = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** The worker's own driver and host with the real Cursor SDK, against a server on this computer that plays the model. */
it.skipIf(process.platform !== "linux").each([
  // The model starts it in the background, or the SDK moves it there when its time is up.
  ["started there", (turn: Turn, command: string, cwd: string) => turn.exec("backgroundShell", { 1: command, 2: cwd, 4: { 1: false } })],
  ["moved there", (turn: Turn, command: string, cwd: string) => turn.exec("shellStream", { 1: command, 2: cwd, 3: 500, 8: { 1: false }, 13: 2 }, 7)],
])("counts a background command of the real Cursor SDK (%s) until it ends by itself or with its conversation", async (_name, start) => {
  // Not under /tmp, which Cursor keeps for itself.
  const root = await realpath(await mkdtemp("/var/tmp/zeros-cursor-background-")), home = join(root, "home");
  await mkdir(join(packageRoot, "node_modules/.cache"), { recursive: true });
  // Inside the package, so that the host finds the installed SDK.
  const bundle = await mkdtemp(join(packageRoot, "node_modules/.cache/cursor-host-"));
  const server = await cursorStandIn(async turn => {
    const chat = turn.text.split("\n").at(-1)!;
    await start(turn, `sh -c 'while [ ! -e "${root}/enough" ]; do sleep 0.1; done' & printf '%s\\n' $$ $! > '${join(root, chat)}'; wait`, root);
    turn.say("done");
  });
  const drivers: CursorDriver[] = [];
  try {
    await mkdir(home);
    await build({ entryPoints: [join(packageRoot, "src/drivers/cursor/host-entry.ts")], outfile: join(bundle, "cursor-host.mjs"), bundle: true, platform: "node", format: "esm", external: ["@cursor/sdk"],
      alias: { "@zeros/protocol": join(packageRoot, "../../packages/protocol/src") } });
    // The worker gives its host no other address, and the SDK reads it while it loads. The model list is no part of this.
    await writeFile(join(bundle, "start.mjs"), `Object.assign(process.env, { CURSOR_BACKEND_URL: ${JSON.stringify(server.url)}, NO_PROXY: "127.0.0.1" });
      const { Cursor } = await import("@cursor/sdk");
      Cursor.models.list = async () => [{ id: "composer-2.5", displayName: "Composer", parameters: [], variants: [{ displayName: "Composer", isDefault: true, params: [] }] }];
      await import("./cursor-host.mjs");`);
    const chat = async (name: string) => {
      const changed = vi.fn(), driver = new CursorDriver({ hostPath: join(bundle, "start.mjs"), environment: { PATH: process.env.PATH, HOME: home, SHELL: "/bin/sh" } });
      drivers.push(driver);
      await driver.open({ sessionId: name, cwd: root, apiKey: "key_synthetic-test-only", mcpServers: {}, onBackgroundWorkChange: changed });
      expect(driver.backgroundWork).toBe(false);
      expect(await driver.prompt([{ type: "text", text: name }])).toMatchObject({ stopReason: "end_turn" });
      const pids = (await readFile(join(root, name), "utf8")).trim().split("\n").map(Number);
      expect(pids.map(running)).toEqual([true, true]);
      expect(driver.backgroundWork).toBe(true);
      expect(changed).toHaveBeenCalledTimes(1);
      return { driver, pids };
    };
    const one = await chat("one"), two = await chat("two");
    await two.driver.dispose();
    await expect.poll(() => two.pids.map(running)).toEqual([false, false]);
    expect(two.driver.backgroundWork).toBe(false);
    expect(one.pids.map(running)).toEqual([true, true]);
    await writeFile(join(root, "enough"), "");
    await expect.poll(() => one.driver.backgroundWork, { timeout: 15_000 }).toBe(false);
  } finally {
    await Promise.all(drivers.map(driver => driver.dispose()));
    await server.close();
    await Promise.all([bundle, root].map(folder => rm(folder, { recursive: true, force: true, maxRetries: 5 })));
  }
}, 40_000);
