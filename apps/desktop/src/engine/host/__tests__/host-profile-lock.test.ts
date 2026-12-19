import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireHostProfileLock, HostProfileBusyError } from "../profile-lock";
import { hostProfileLayout } from "../profile";
import { assertWindowsStorage } from "../windows-profile";
import { lockOwnerIdentity } from "../../../../../../scripts/exclusive-file-lock.mjs";
import { onWindows, profileRoot } from "./profile-fixtures";

const repo = path.resolve(__dirname, "../../../../../..");
const fixture = path.join(__dirname, "fixtures", "host-race-child.ts");
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function tempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-host-lock-"));
  dirs.push(dir);
  return path.join(dir, "profile");
}

type RaceResult = { ok: boolean; message?: string; bootId?: string };

/** A separate process that tries to own the profile, reports, and holds any
 * lock it took until the parent says release, so both attempts overlap. */
function racer(root: string) {
  const child = spawn(process.execPath, ["--import", "tsx", fixture, "lock", root], { cwd: repo, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.on("error", () => {});
  const exited = new Promise<void>(resolve => child.on("exit", () => resolve()));
  const reported = new Promise<RaceResult>((resolve, reject) => {
    let out = "", err = "";
    child.stdout.on("data", d => {
      out += d;
      const line = out.split("\n")[0];
      if (out.includes("\n")) {
        try { resolve(JSON.parse(line)); } catch { reject(new Error(`racer output: ${out} ${err}`)); }
      }
    });
    child.stderr.on("data", d => { err += d; });
    child.on("error", reject);
    child.on("exit", () => reject(new Error(`racer exited without a report: ${out} ${err}`)));
  });
  return { reported, release: async () => { child.stdin.end("release\n"); await exited; } };
}

/** Starts two racers, waits until both have reported, then lets the winner go. */
async function race(root: string): Promise<RaceResult[]> {
  const racers = [racer(root), racer(root)];
  try {
    return await Promise.all(racers.map(r => r.reported));
  } finally {
    await Promise.all(racers.map(r => r.release()));
  }
}

describe("host profile ownership", () => {
  it("lets exactly one of two concurrent processes own a profile", async () => {
    const root = tempRoot();
    const results = await race(root);
    expect(results.filter(r => r.ok)).toHaveLength(1);
    expect(results.find(r => !r.ok)?.message).toMatch(/already running|recovering|changed/);
  }, 30_000);

  it("lets exactly one of two racers recover a stale owner", async () => {
    const root = tempRoot();
    const layout = hostProfileLayout(root);
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
    fs.mkdirSync(layout.runtimeDir, { recursive: true });
    fs.writeFileSync(layout.lockFile, JSON.stringify({ kind: "zeros-host", bootId: randomUUID(), profileRoot: layout.root, pid: Number(dead.stdout), token: "stale", at: 1 }));
    const results = await race(root);
    expect(results.filter(r => r.ok)).toHaveLength(1);
    expect(results.find(r => !r.ok)?.message).toMatch(/already running|recovering|changed/);
    expect(fs.existsSync(layout.lockFile)).toBe(false);
  }, 30_000);

  it("refuses a second owner in the same process and admits one after release", () => {
    const layout = hostProfileLayout(profileRoot(path.join(fs.realpathSync.native(path.dirname(tempRoot())), "profile")));
    const first = acquireHostProfileLock(layout);
    expect(first.bootId).toMatch(/^[0-9a-f-]{36}$/);
    expect(() => acquireHostProfileLock(layout)).toThrow(HostProfileBusyError);
    const owner = JSON.parse(fs.readFileSync(layout.lockFile, "utf8"));
    expect(owner).toMatchObject({ kind: "zeros-host", bootId: first.bootId, profileRoot: layout.root, pid: process.pid, token: first.token });
    // Windows reports 0666 for every writable file; the lock inherits the profile's private access list instead.
    if (onWindows) assertWindowsStorage(layout.root, [layout.runtimeDir, layout.lockFile]);
    else expect(fs.statSync(layout.lockFile).mode & 0o777).toBe(0o600);
    first.release();
    const second = acquireHostProfileLock(layout);
    expect(second.bootId).not.toBe(first.bootId);
    second.release();
  });

  it.each([
    ["a malformed boot id", { bootId: "old" }],
    ["a missing token", { token: undefined }],
    ["another profile", { profileRoot: "/hosts/other" }],
  ])("never recovers a dead owner's lock with %s", (_label, change) => {
    const layout = hostProfileLayout(tempRoot());
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
    fs.mkdirSync(layout.runtimeDir, { recursive: true });
    const record = { kind: "zeros-host", bootId: randomUUID(), profileRoot: layout.root, pid: Number(dead.stdout), token: "stale", at: 1, ...change };
    fs.writeFileSync(layout.lockFile, JSON.stringify(record));
    expect(() => acquireHostProfileLock(layout)).toThrow(/invalid or names another profile/);
    expect(JSON.parse(fs.readFileSync(layout.lockFile, "utf8"))).toEqual(JSON.parse(JSON.stringify(record)));
  });

  it("never takes over a lock that is not a host lock", () => {
    const layout = hostProfileLayout(tempRoot());
    fs.mkdirSync(layout.runtimeDir, { recursive: true });
    fs.writeFileSync(layout.lockFile, JSON.stringify({ pid: 999999, token: "x" }));
    expect(() => acquireHostProfileLock(layout)).toThrow(/not a Zeros host lock/);
    expect(fs.existsSync(layout.lockFile)).toBe(true);
  });
});

// A lock outlives a power loss or a container restart, and the PID it names
// is then likely alive again as an unrelated process, or as this one.
describe("a host lock left by a run that no longer exists", () => {
  const sleepers: ReturnType<typeof spawn>[] = [];
  afterEach(() => { for (const child of sleepers.splice(0)) child.kill(); });
  async function sleeper() {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    sleepers.push(child);
    await new Promise(resolve => child.once("spawn", resolve));
    return child.pid!;
  }
  function leave(layout: ReturnType<typeof hostProfileLayout>, owner: Record<string, unknown>) {
    fs.mkdirSync(layout.runtimeDir, { recursive: true });
    fs.writeFileSync(layout.lockFile, JSON.stringify({ kind: "zeros-host", bootId: randomUUID(), profileRoot: layout.root, token: "earlier", ...owner }));
  }
  const identity = lockOwnerIdentity();

  it.runIf(identity.machineBoot !== null)("takes over a live PID recorded in an earlier boot", async () => {
    const layout = hostProfileLayout(tempRoot());
    leave(layout, { pid: await sleeper(), at: Date.now(), machineBoot: "an-earlier-boot", started: null });
    acquireHostProfileLock(layout).release();
  });

  it("takes over a live PID whose process started after the lock was written", async () => {
    const layout = hostProfileLayout(tempRoot());
    const pid = await sleeper();
    leave(layout, { pid, at: Date.now() - 3_600_000, machineBoot: identity.machineBoot, started: identity.started === null ? null : "1" });
    acquireHostProfileLock(layout).release();
  });

  it("still refuses the live owner of the same boot, and names its PID", async () => {
    const layout = hostProfileLayout(tempRoot());
    const pid = await sleeper();
    await new Promise(resolve => setTimeout(resolve, 50));
    leave(layout, { pid, at: Date.now(), ...lockOwnerIdentity(pid) });
    expect(() => acquireHostProfileLock(layout)).toThrow(new RegExp(`process ${pid}\\b.*already running`));
  });

  it("takes over a lock naming this process when this process does not hold it", () => {
    const layout = hostProfileLayout(tempRoot());
    leave(layout, { pid: process.pid, at: Date.now(), ...identity });
    acquireHostProfileLock(layout).release();
  });

  it("judges an older record without an identity by when it was written", async () => {
    const layout = hostProfileLayout(tempRoot());
    const pid = await sleeper();
    const booted = Date.now() - os.uptime() * 1000;
    leave(layout, { pid, at: booted - 600_000 });
    acquireHostProfileLock(layout).release();
    leave(layout, { pid, at: Date.now() });
    expect(() => acquireHostProfileLock(layout)).toThrow(/already running/);
  });
});
