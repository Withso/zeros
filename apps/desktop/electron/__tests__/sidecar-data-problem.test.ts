import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

const home = vi.hoisted(() => ({ dir: "" }));
const events = vi.hoisted(() => [] as [string, unknown][]);
vi.mock("../runtime-mode", () => ({ IS_DEV: false, IS_PACKAGED: true, IS_LOCAL_DEVELOPMENT: false }));
vi.mock("electron", () => ({ app: { getPath: () => home.dir, getVersion: () => "0.2.0", on: vi.fn(), once: vi.fn() }, safeStorage: { isEncryptionAvailable: () => false }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock("../ipc/events", () => ({ emitEvent: (name: string, payload: unknown) => { events.push([name, payload]); } }));

/** An engine that says what the file beside it holds and ends, as ours does when it can't open the data. */
const ENGINE = `#!${process.execPath}
const fs = require("node:fs"), dir = __dirname;
fs.appendFileSync(dir + "/runs", "1");
fs.writeSync(3, fs.readFileSync(dir + "/says", "utf8") + "\\n");
process.exit(1);
`;
const says = (value: object) => writeFileSync(join(home.dir, "says"), JSON.stringify(value)), runs = () => readFileSync(join(home.dir, "runs"), "utf8").length;
beforeAll(() => {
  home.dir = realpathSync.native(mkdtempSync(join(tmpdir(), "zeros-sidecar-data-")));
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
  // The engine's log can still arrive. Node 22's own retries never look at the folder again, so each try here starts over.
  await vi.waitFor(() => rmSync(home.dir, { recursive: true, force: true }), { timeout: 5_000 });
});

it.skipIf(process.platform === "win32")("starts no engine again by itself while the data can't be opened, and calls that no crash", { timeout: 30_000 }, async () => {
  const { currentDataProblem, ensureEngineRunning, shutdown, tryDataAgain } = await import("../sidecar");
  const newer = { reason: "newer", detail: "later" }, full = { reason: "no-space", detail: "full" };
  try {
    says({ type: "engine.dataProblem", ...newer });
    await expect(ensureEngineRunning()).rejects.toThrow(/before binding/);
    expect(currentDataProblem()).toEqual(newer);
    // The window asks for the engine's port every few seconds.
    for (let i = 0; i < 3; i++) await expect(ensureEngineRunning()).rejects.toThrow("This Mac's data can't be opened.");
    expect(runs()).toBe(1);
    says({ type: "engine.dataProblem", ...full });
    await expect(tryDataAgain()).rejects.toThrow(/before binding/);
    expect([runs(), currentDataProblem()]).toEqual([2, full]);
    expect(events).toEqual([["data-problem", newer], ["data-problem", full]]);
  } finally { shutdown(); }
});
