import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { acquireHostProfileLock, HostProfileBusyError } from "../profile-lock";
import { hostProfileLayout } from "../profile";

const repo = path.resolve(__dirname, "../../../../../..");
const tsx = path.join(repo, "node_modules", ".bin", "tsx");
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

function tempRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-host-lock-"));
  dirs.push(dir);
  return path.join(dir, "profile");
}

/** A separate process that tries to own the profile, holds it briefly and reports. */
function racer(root: string, holdMs: number): Promise<{ ok: boolean; message?: string; bootId?: string }> {
  const script = `
    import { acquireHostProfileLock } from ${JSON.stringify(path.join(__dirname, "..", "profile-lock.ts"))};
    import { hostProfileLayout } from ${JSON.stringify(path.join(__dirname, "..", "profile.ts"))};
    try {
      const own = acquireHostProfileLock(hostProfileLayout(${JSON.stringify(root)}));
      process.stdout.write(JSON.stringify({ ok: true, bootId: own.bootId }));
      setTimeout(() => { own.release(); process.exit(0); }, ${holdMs});
    } catch (error) {
      process.stdout.write(JSON.stringify({ ok: false, message: error.message }));
      process.exit(0);
    }`;
  return new Promise((resolve, reject) => {
    const child = spawn(tsx, ["--eval", script], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", d => { out += d; });
    child.stderr.on("data", d => { err += d; });
    child.on("error", reject);
    child.on("exit", () => {
      try { resolve(JSON.parse(out)); } catch { reject(new Error(`racer output: ${out} ${err}`)); }
    });
  });
}

describe("host profile ownership", () => {
  it("lets exactly one of two concurrent processes own a profile", async () => {
    const root = tempRoot();
    const results = await Promise.all([racer(root, 3000), racer(root, 3000)]);
    expect(results.filter(r => r.ok)).toHaveLength(1);
    expect(results.find(r => !r.ok)?.message).toMatch(/already running|recovering|changed/);
  }, 30_000);

  it("lets exactly one of two racers recover a stale owner", async () => {
    const root = tempRoot();
    const layout = hostProfileLayout(root);
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
    fs.mkdirSync(layout.runtimeDir, { recursive: true });
    fs.writeFileSync(layout.lockFile, JSON.stringify({ kind: "zeros-host", bootId: "old", profileRoot: root, pid: Number(dead.stdout), token: "stale", at: 1 }));
    const results = await Promise.all([racer(root, 3000), racer(root, 3000)]);
    expect(results.filter(r => r.ok)).toHaveLength(1);
    expect(results.find(r => !r.ok)?.message).toMatch(/already running|recovering|changed/);
    expect(fs.existsSync(layout.lockFile)).toBe(false);
  }, 30_000);

  it("refuses a second owner in the same process and admits one after release", () => {
    const layout = hostProfileLayout(tempRoot());
    const first = acquireHostProfileLock(layout);
    expect(first.bootId).toMatch(/^[0-9a-f-]{36}$/);
    expect(() => acquireHostProfileLock(layout)).toThrow(HostProfileBusyError);
    const owner = JSON.parse(fs.readFileSync(layout.lockFile, "utf8"));
    expect(owner).toMatchObject({ kind: "zeros-host", bootId: first.bootId, profileRoot: layout.root, pid: process.pid, token: first.token });
    expect(fs.statSync(layout.lockFile).mode & 0o777).toBe(0o600);
    first.release();
    const second = acquireHostProfileLock(layout);
    expect(second.bootId).not.toBe(first.bootId);
    second.release();
  });

  it("never takes over a lock that is not a host lock", () => {
    const layout = hostProfileLayout(tempRoot());
    fs.mkdirSync(layout.runtimeDir, { recursive: true });
    fs.writeFileSync(layout.lockFile, JSON.stringify({ pid: 999999, token: "x" }));
    expect(() => acquireHostProfileLock(layout)).toThrow(/not a Zeros host lock/);
    expect(fs.existsSync(layout.lockFile)).toBe(true);
  });
});
