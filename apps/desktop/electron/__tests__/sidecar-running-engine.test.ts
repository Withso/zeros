import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import * as shell from "../shell-path";
import { engineRuntimeDir } from "../../src/engine/db/paths";

const home = vi.hoisted(() => ({ dir: "" }));
vi.mock("../runtime-mode", () => ({ IS_DEV: false, IS_PACKAGED: true, IS_LOCAL_DEVELOPMENT: false }));
vi.mock("electron", () => ({
  app: { getPath: () => home.dir, getVersion: () => "0.2.0", on: vi.fn(), once: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false }, BrowserWindow: { getAllWindows: () => [] }, dialog: {},
}));
vi.mock("../ipc/events", () => ({ emitEvent: vi.fn() }));

/** An engine as main sees it: a port file, /health, its token on the private pipe, and then how many agents work. */
const ENGINE = `#!${process.execPath}
const fs = require("node:fs"), dir = __dirname, argument = name => process.argv[process.argv.indexOf(name) + 1];
fs.appendFileSync(dir + "/runs", "1");
fs.writeFileSync(dir + "/system-ca", process.env.NODE_USE_SYSTEM_CA ?? "");
const instance = "one", say = value => fs.writeSync(3, JSON.stringify(value) + "\\n");
require("node:http").createServer((_request, response) => {
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify({ status: "ok", instance }));
}).listen(Number(argument("--port-start")), "127.0.0.1", function () {
  fs.writeFileSync(fs.readFileSync(dir + "/port-file", "utf8"), JSON.stringify({ pid: process.pid, port: this.address().port, instance }));
  say({ type: "engine.localAuthority", token: "a".repeat(64) });
});
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { type, data } = JSON.parse(line);
  if (type === "host.loginShell" && process.env.ZEROS_LOGIN_SHELL_PENDING === "1" &&
      data.confirmed && data.path === "/fresh" && data.variables.TOOL_REGION === "arrived")
    fs.writeFileSync(dir + "/received", "yes");
});
let sequence = 0, last = "";
setInterval(() => {
  const turns = fs.existsSync(dir + "/turns") ? fs.readFileSync(dir + "/turns", "utf8") : "";
  if (turns && turns !== last) say({ type: "engine.heartbeat", instance, sequence: ++sequence, activeRequests: 0, activeTurns: Number(last = turns) });
}, 20);
process.on("SIGTERM", () => process.exit(0));
`;
const project = () => join(home.dir, "project");
beforeAll(() => {
  home.dir = realpathSync.native(mkdtempSync(join(tmpdir(), "zeros-sidecar-running-")));
  vi.stubEnv("HOME", home.dir);
  vi.stubEnv("NODE_USE_SYSTEM_CA", undefined);
  vi.stubEnv("ZEROS_CHANNEL", "alpha");
  vi.stubEnv("ZEROS_DATA_DIR", join(home.dir, "data"));
  Object.defineProperty(process, "resourcesPath", { value: home.dir, configurable: true });
  mkdirSync(project());
  mkdirSync(engineRuntimeDir(project()), { recursive: true });
  writeFileSync(join(home.dir, "port-file"), join(engineRuntimeDir(project()), "engine.json"));
  writeFileSync(join(home.dir, "zeros-engine"), ENGINE);
  chmodSync(join(home.dir, "zeros-engine"), 0o700);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  Reflect.deleteProperty(process, "resourcesPath");
  await vi.waitFor(() => rmSync(home.dir, { recursive: true, force: true }), { timeout: 5_000 });
});

it.skipIf(process.platform === "win32")("gives a page that loads again the engine that already runs, and says how many agents work", { timeout: 30_000 }, async () => {
  const { engineAgents: readEngineAgents, shutdown, spawnEngine } = await import("../sidecar");
  const engineAgents = () => {
    const activity = readEngineAgents();
    if (!activity) return null;
    const { needsKeepAwake, ...agents } = activity;
    expect(needsKeepAwake).toBe(false);
    return agents;
  };
  const { getEnginePort, getEngineRoot, getEngineToken } = await import("../ipc/commands/sidecar");
  const ask = (command: typeof getEnginePort) => command({}, {} as Parameters<typeof getEnginePort>[1]);
  try {
    expect(engineAgents()).toBeNull();
    let release!: () => void;
    vi.spyOn(shell, "loginShellRefresh").mockReturnValue(new Promise(resolve => {
      release = () => resolve({ path: "/fresh", variables: { TOOL_REGION: "arrived" }, confirmed: true });
    }));
    const port = await spawnEngine(project());
    expect(engineAgents()).toBeNull();
    for (let page = 0; page < 3; page++)
      expect(await Promise.all([ask(getEnginePort), ask(getEngineToken), ask(getEngineRoot)])).toEqual([port, "a".repeat(64), project()]);
    expect(readFileSync(join(home.dir, "runs"), "utf8")).toBe("1");
    expect(readFileSync(join(home.dir, "system-ca"), "utf8")).toBe(process.platform === "darwin" ? "1" : "");
    release();
    await vi.waitFor(() => expect(readFileSync(join(home.dir, "received"), "utf8")).toBe("yes"));
    writeFileSync(join(home.dir, "turns"), "2");
    await vi.waitFor(() => expect(engineAgents()).toEqual({ count: 2, recent: true }), { timeout: 5_000 });
    writeFileSync(join(home.dir, "turns"), "0");
    await vi.waitFor(() => expect(engineAgents()).toEqual({ count: 0, recent: true }), { timeout: 5_000 });
  } finally { vi.restoreAllMocks(); shutdown(); }
  expect(engineAgents()).toBeNull();
});
