import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SERVICE_LOCK_FILE, stopRunningSupervisor } from "../service-runner";

const disk = vi.hoisted(() => ({ code: "" }));
vi.mock("../private-file", async original => {
  const files = await original<typeof import("../private-file")>();
  return { ...files, writePrivateFile: (...args: Parameters<typeof files.writePrivateFile>) => {
    if (disk.code) throw Object.assign(new Error("write failed"), { code: disk.code });
    return files.writePrivateFile(...args);
  } };
});

const cleanups: Array<() => void> = [];
afterEach(() => {
  disk.code = "";
  for (const step of cleanups.splice(0)) step();
});

/** A stand-in for the supervisor: it holds the service lock and ends in order on SIGTERM, as the real one does. */
async function supervisor() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "service-stop-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { acquireExclusiveLock } from ${JSON.stringify(resolve("scripts/exclusive-file-lock.mjs"))};
    let release = () => {};
    process.once("SIGTERM", () => { release(); process.exit(0); });
    release = acquireExclusiveLock({ file: ${JSON.stringify(join(dir, SERVICE_LOCK_FILE))}, record: { kind: "test-service", profileRoot: ${JSON.stringify(dir)} }, classify: () => "live" });
    setInterval(() => {}, 1000);`], { stdio: "ignore" });
  cleanups.push(() => child.kill("SIGKILL"));
  await vi.waitFor(() => expect(existsSync(join(dir, SERVICE_LOCK_FILE))).toBe(true), 5000);
  const exit = new Promise(done => child.once("exit", code => done(code)));
  return { dir, exit, stop: () => stopRunningSupervisor(dir, "test-service", { what: "host service", wait: () => new Promise(done => setTimeout(done, 20)) }) };
}

it.skipIf(process.platform === "win32").each(["ENOSPC", "EDQUOT", "EROFS"])("stops the service when the request cannot be written (%s)", async code => {
  const service = await supervisor();
  disk.code = code;
  expect(await service.stop()).toBe(true);
  expect(await service.exit).toBe(0);
});

it.skipIf(process.platform === "win32")("reports any other failure to write the request, and signals nothing", async () => {
  const service = await supervisor();
  disk.code = "EACCES";
  await expect(service.stop()).rejects.toThrow("write failed");
  disk.code = "ENOSPC";
  expect(await service.stop()).toBe(true);
});
