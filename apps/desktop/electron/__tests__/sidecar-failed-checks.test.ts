import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const home = vi.hoisted(() => ({ dir: "" }));
const logged = vi.hoisted(() => [] as unknown[]);
vi.mock("../runtime-mode", () => ({ IS_DEV: false, IS_PACKAGED: true, IS_LOCAL_DEVELOPMENT: false }));
vi.mock("electron", () => ({ app: { getPath: () => home.dir, getVersion: () => "0.2.0", on: vi.fn(), once: vi.fn() }, safeStorage: { isEncryptionAvailable: () => false }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock("../ipc/events", () => ({ emitEvent: vi.fn() }));
vi.mock("../log-store", () => ({ appendLogRecord: (record: unknown) => { logged.push(record); } }));

const notice = { type: "pr.checksFailed", commit: "o/r#1@abc", prNumber: 1, checks: ["test"], workspaces: [{ id: "ws_a", name: "A" }] };
const debug = { type: "engine.debug", text: "[pull requests] round requests=1" };
const ENGINE = `#!${process.execPath}
const fs = require("node:fs");
for (const message of ${JSON.stringify([notice, debug, { type: "engine.debug", text: 5 }])}) fs.writeSync(3, JSON.stringify(message) + "\\n");
process.exit(1);
`;
beforeAll(() => {
  home.dir = realpathSync.native(mkdtempSync(join(tmpdir(), "zeros-sidecar-checks-")));
  vi.stubEnv("HOME", home.dir);
  vi.stubEnv("ZEROS_CHANNEL", "alpha");
  vi.stubEnv("ZEROS_DATA_DIR", join(home.dir, "data"));
  Object.defineProperty(process, "resourcesPath", { value: home.dir, configurable: true });
  writeFileSync(join(home.dir, "zeros-engine"), ENGINE);
  chmodSync(join(home.dir, "zeros-engine"), 0o700);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  Reflect.deleteProperty(process, "resourcesPath");
  await vi.waitFor(() => rmSync(home.dir, { recursive: true, force: true }), { timeout: 5_000 });
});

it.skipIf(process.platform === "win32")("hands the engine's failed checks to main and keeps its debug lines at debug level", { timeout: 30_000 }, async () => {
  const { ensureEngineRunning, onFailedChecks, shutdown } = await import("../sidecar");
  const heard: unknown[] = [];
  onFailedChecks((message) => { heard.push(message); });
  try {
    await expect(ensureEngineRunning()).rejects.toThrow(/before binding/);
    expect(heard).toEqual([notice]);
    expect(logged).toEqual([{ origin: "engine", level: "debug", text: debug.text }]);
  } finally { shutdown(); }
});
