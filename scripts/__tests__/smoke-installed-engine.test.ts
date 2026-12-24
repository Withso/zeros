import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, join, sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertBuild,
  checkOwner,
  isolatedEnvironment,
  readOwnerHealth,
  refuseRealSignIn,
  reserveMacProfile,
  reserveSafeStorage,
  storedWorkspace,
} from "../smoke-installed-engine.mjs";

const dirs: string[] = [];
function profile() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "zeros-installed-")));
  dirs.push(root);
  mkdirSync(join(root, "home"), { mode: 0o700 });
  return isolatedEnvironment(root, 31300);
}
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const root of dirs.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("installed Mac engine rehearsal", () => {
  it("probes only the attached application's port inside its assigned range", async () => {
    const request = vi.fn(async () => Response.json({ status: "ok" }));
    vi.stubGlobal("fetch", request);
    for (const [observed, published] of [[31500, 31501], [31508, 31508], [31499, 31499], [undefined, 31500]]) {
      await expect(readOwnerHealth(31500, observed, published)).rejects.toThrow();
    }
    expect(request).not.toHaveBeenCalled();
    await expect(readOwnerHealth(31500, 31501, 31501)).resolves.toEqual({ status: "ok" });
    expect(request).toHaveBeenCalledWith("http://127.0.0.1:31501/health", expect.objectContaining({ redirect: "error" }));
  });

  it("asks the app window only for commands its preload permits", () => {
    const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
    const permitted = /const ALLOWED_COMMANDS = new Set<string>\(\[([\s\S]*?)\]\);/.exec(read("../../apps/desktop/electron/preload.ts"))![1];
    const asked = [...read("../smoke-installed-engine.mjs").matchAll(/\.invoke\("([a-z_]+)"/g)].map(([, command]) => command);
    expect(asked).toContain("get_engine_port");
    expect(asked.filter(command => !permitted.includes(`"${command}"`))).toEqual([]);
  });

  it("rejects another channel, executable or additional URL claims before launch", () => {
    const plist = {
      CFBundleIdentifier: "com.zeros.dev",
      CFBundleExecutable: "Zeros Dev",
      CFBundleURLTypes: [{ CFBundleURLSchemes: ["zeros-dev"] }],
    };
    expect(() => assertBuild(plist)).not.toThrow();
    for (const other of [
      { CFBundleIdentifier: "com.zeros.alpha" },
      { CFBundleExecutable: "Zeros" },
      { CFBundleURLTypes: [{ CFBundleURLSchemes: ["zeros"] }] },
      { CFBundleURLTypes: [...plist.CFBundleURLTypes, { CFBundleURLSchemes: ["zeros"] }] },
    ]) expect(() => assertBuild({ ...plist, ...other })).toThrow();
  });

  it("isolates every rehearsal and inherits no project, login or launcher override", () => {
    for (const name of ["ZEROS_LOCAL_DEVELOPMENT", "ZEROS_DATA_DIR", "ZEROS_SHARED_SECRETS_DIR",
      "ZEROS_DEV", "ZEROS_REQUIRE_ACCOUNT", "ZEROS_ENGINE_BASE_PORT", "ELECTRON_RUN_AS_NODE", "SSH_AUTH_SOCK"])
      vi.stubEnv(name, "inherited");
    const first = profile(), second = profile();
    expect(first.env).toMatchObject({ ZEROS_ISOLATE: "1", ZEROS_ENGINE_BASE_PORT: "31300" });
    expect(first.env).not.toHaveProperty("CFFIXED_USER_HOME");
    expect(first.data.startsWith(first.env.HOME + sep)).toBe(true);
    expect(Object.values(first.env)).not.toContain("inherited");
    expect(first.data).not.toBe(second.data);
    expect(first.project).not.toBe(second.project);
    expect(first.env.ZEROS_INSTANCE).not.toBe(second.env.ZEROS_INSTANCE);
    expect(basename(first.project)).toBe("default-project");
  });

  it("separates installed Mac storage while letting Core Foundation find the GUI account's Keychain", () => {
    const root = profile().env.TMPDIR;
    const mac = isolatedEnvironment(root, 31300, "darwin");
    expect(mac.env.HOME).toBe(userInfo().homedir);
    expect(mac.env).not.toHaveProperty("CFFIXED_USER_HOME");
    expect(mac.data).toBe(join(mac.env.HOME, "Library", "Application Support", "com.zeros.dev._installed." + mac.env.ZEROS_INSTANCE));
    expect(mac.project).toBe(join(mac.env.HOME, ".zeros-dev-_installed." + mac.env.ZEROS_INSTANCE, "default-project"));
  });

  it("reserves only new profile folders and leaves an occupied location untouched", () => {
    const root = profile().env.TMPDIR;
    const home = join(root, "home");
    for (const dir of ["Application Support", "Logs"]) mkdirSync(join(home, "Library", dir), { recursive: true });
    const fixture = isolatedEnvironment(root, 31300, "darwin", home);
    const keep = join(home, "Library", "Application Support", "com.zeros.dev");
    mkdirSync(keep);
    writeFileSync(join(keep, "old"), "existing");
    const release = reserveMacProfile(fixture);
    expect(existsSync(fixture.data)).toBe(true);
    expect(() => reserveMacProfile(fixture)).toThrow();
    expect(existsSync(fixture.data)).toBe(true);
    const runtime = join(fixture.data, "runtime");
    mkdirSync(runtime);
    writeFileSync(join(runtime, "agent"), "installed");
    chmodSync(runtime, 0o500);
    release();
    expect(existsSync(fixture.data)).toBe(false);
    expect(readFileSync(join(keep, "old"), "utf8")).toBe("existing");
    expect(() => reserveMacProfile({ ...fixture, data: keep })).toThrow();
  });

  it("starts only without an earlier build's Keychain item, and removes the one it made", () => {
    const home = profile().env.HOME;
    const callbacks = join(home, ".zeros-dev", "callbacks");
    let present = true;
    const calls: string[] = [];
    const security = ([command, , name]: string[]) => {
      expect(name).toBe("Zeros Dev Safe Storage");
      calls.push(command!);
      if (!present) return 44;
      if (command === "delete-generic-password") present = false;
      return 0;
    };
    expect(() => reserveSafeStorage(home, security)).toThrow("Keychain item of an earlier build");
    // A locked Keychain or a missing tool is not proof that it is absent.
    expect(() => reserveSafeStorage(home, () => null)).toThrow();
    expect(calls).toEqual(["find-generic-password"]);
    present = false;
    const release = reserveSafeStorage(home, security);
    release();
    expect(calls).not.toContain("delete-generic-password");
    present = true;
    mkdirSync(callbacks, { recursive: true });
    writeFileSync(join(callbacks, "secrets.json"), "encrypted with that item");
    release();
    expect(present).toBe(false);
    expect(existsSync(join(callbacks, "secrets.json"))).toBe(false);
    writeFileSync(join(callbacks, "secrets.json"), "from an item removed since");
    expect(() => reserveSafeStorage(home, security)).toThrow("sign-in routing data");
  });

  it("doesn't start the app on a computer that has a real Antigravity sign-in", () => {
    const home = profile().env.HOME;
    const calls: string[][] = [];
    const check = (platform: string, status: number | null) => refuseRealSignIn(home, args => { calls.push(args); return status; }, platform);
    expect(() => check("darwin", 0)).toThrow("This computer has a real Antigravity sign-in");
    // A locked Keychain or a missing tool is not proof that there is none.
    expect(() => check("darwin", null)).toThrow("couldn't be checked");
    expect(() => check("darwin", 44)).not.toThrow();
    // Only whether the entry exists: -w would print its value.
    expect(calls).toEqual(Array(3).fill(["find-generic-password", "-s", "gemini", "-a", "antigravity"]));
    expect(() => check("linux", null)).not.toThrow();
    const folder = join(home, ".gemini", "antigravity-cli");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "antigravity-oauth-token"), "made-up");
    for (const platform of ["linux", "darwin"]) expect(() => check(platform, 44)).toThrow("This computer has a real Antigravity sign-in");
  });

  it("is asked before the app starts, wherever a test gives it the account's own home or Keychain", () => {
    const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
    for (const [file, start] of [
      ["../smoke-installed-engine.mjs", "async function smoke(bundle) {"],
      ["../../apps/desktop/electron/remote-hosts/__tests__/installed-desktop.test.ts", "async function installedApp("],
      ["../internal-release/mac-speed/run.mjs", "const { action, target } = argumentsFor("],
    ] as const) {
      const [, after] = read(file).split(start);
      const asked = after!.indexOf("refuseRealSignIn()"), started = after!.search(/\.launch\(|desktop\(join|runTrials\(/);
      expect(asked, file).toBeGreaterThan(-1);
      expect(started, file).toBeGreaterThan(asked);
    }
  });

  it("requires matching service lock, discovery, health and renderer identity", () => {
    const lock = { mode: "service", pid: 132, bootId: crypto.randomUUID() };
    const manifest = { pid: lock.pid, ownerBootId: lock.bootId, instance: crypto.randomUUID(), port: 31500 };
    const health = { status: "ok", instance: manifest.instance };
    expect(() => checkOwner(lock, manifest, health, 31500)).not.toThrow();
    expect(() => checkOwner({ ...lock, mode: "sidecar" }, manifest, health, 31500)).toThrow();
    expect(() => checkOwner({ ...lock, pid: 133 }, manifest, health, 31500)).toThrow();
    expect(() => checkOwner({ ...lock, bootId: crypto.randomUUID() }, manifest, health, 31500)).toThrow();
    expect(() => checkOwner(lock, manifest, { ...health, instance: "stale" }, 31500)).toThrow();
    expect(() => checkOwner(lock, manifest, health, 31501)).toThrow();
    expect(() => checkOwner({}, {}, {}, undefined)).toThrow();
  });

  it.skipIf(process.platform !== "linux")("prepares a real isolated worktree and rejects a changed checkout", () => {
    const fixture = profile();
    const { env } = fixture;
    const seed = spawnSync(process.execPath, ["--import", "tsx", "scripts/fixtures/installed-engine-profile.ts", "seed"],
      { env, encoding: "utf8", timeout: 30_000 });
    expect(seed.status, seed.stderr).toBe(0);
    const workspace = storedWorkspace(fixture);
    expect(workspace.path.startsWith(env.HOME + "/")).toBe(true);
    expect(storedWorkspace(fixture)).toEqual(workspace);
    writeFileSync(join(workspace.path, "README.md"), "replaced");
    expect(() => storedWorkspace(fixture)).toThrow();
  }, 35_000);
});
