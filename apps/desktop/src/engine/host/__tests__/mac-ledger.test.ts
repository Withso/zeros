import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { claimProfile } from "../../profile-owner";
import { runningMacHosts, refusedMacHost } from "../direct-registration";
import { openMacLedger } from "../mac-ledger";
import { inviteMachine } from "../machine-invite";
import { MAC_REFUSALS, MacRefusedError } from "../../../../shared/mac-access";

it.skipIf(process.platform === "win32")("binds the remote ledger to the live app writer and one owner, without opening a second Local database", () => {
  const data = realpathSync(mkdtempSync(join(tmpdir(), "mac-profile-")));
  const open = (account: string, key: Buffer) => openMacLedger(data, account, key);
  const key = randomBytes(32), owner = randomUUID();
  const lock = claimProfile(data, "service");
  onTestFinished(() => { key.fill(0); lock.release(); rmSync(data, { recursive: true, force: true }); });
  const first = open(owner, key);
  const identity = first.identity, pin = first.signer.publicKey;
  const location = join(data, "remote", "data");
  first.close();
  expect(readdirSync(location)).not.toContain("zeros.db");
  expect(existsSync(join(data, "zeros.db"))).toBe(false);
  expect(statSync(join(location, "host.db")).mode & 0o077).toBe(0);
  expect(() => open(randomUUID(), key)).toThrow(MacRefusedError);
  expect(() => open(owner, randomBytes(32))).toThrow();
  const second = open(owner, key);
  expect(second.identity).toEqual(identity);
  expect(second.signer.publicKey === pin).toBe(true);
  second.close();
  lock.release();
  expect(() => open(owner, key)).toThrow();
});

it.skipIf(process.platform === "win32")("goes on with a ledger whose record was never written, and never replaces one that is gone", () => {
  const data = realpathSync(mkdtempSync(join(tmpdir(), "mac-profile-")));
  const key = randomBytes(32), owner = randomUUID(), lock = claimProfile(data, "service");
  onTestFinished(() => { key.fill(0); lock.release(); rmSync(data, { recursive: true, force: true }); });
  const first = openMacLedger(data, owner, key), { identity } = first;
  first.close();
  const file = join(data, "remote", "data", "host.db"), record = join(data, "remote", "runtime", "ledger.json"), written = readFileSync(record, "utf8");
  rmSync(record);
  const second = openMacLedger(data, owner, key);
  expect(second.identity).toEqual(identity);
  second.close();
  expect(readFileSync(record, "utf8")).toBe(written);
  rmSync(file);
  expect(() => openMacLedger(data, owner, key)).toThrow("This Mac's remote profile is unavailable.");
  expect(existsSync(file)).toBe(false);
});

it.skipIf(process.platform === "win32")("enrolls only for the owner, waits for the connector and stops without releasing Local", async () => {
  const { startMacServing } = await import("../mac-serving");
  const { generateDeviceKey } = await import("../device-keys");
  const data = realpathSync(mkdtempSync(join(tmpdir(), "owner-")));
  const key = randomBytes(32), accountId = randomUUID(), lock = claimProfile(data, "service");
  vi.stubEnv("HOME", data);
  onTestFinished(() => { vi.unstubAllEnvs(); key.fill(0); lock.release(); rmSync(data, { recursive: true, force: true }); });
  const posts: string[] = [];
  const machineId = randomUUID();
  const input = {
    data, profileKey: key, accountId, origin: "https://zeros-relay-staging.example.workers.dev",
    base: "https://example.test", ports: {} as never, projects: () => "all" as const,
    request: async (path: string, body: unknown) => {
      posts.push(path);
      expect(body).toMatchObject({ organizationId: null });
      return { status: 200, data: { machineId, trust: { key: generateDeviceKey().signer.publicKey, sequence: 1 } } };
    },
  };
  for (let i = 0; i < 2; ++i) {
    const stop = new AbortController();
    const session = await startMacServing({ ...input, signal: stop.signal }, options => {
      const ended = new Promise<void>(resolve => options.signal.addEventListener("abort", () => resolve(), { once: true }));
      queueMicrotask(options.ready);
      return { ended, pid: 123 };
    });
    await session.ready;
    expect(existsSync(join(data, "remote", "runtime", "admin", "admin.sock"))).toBe(false);
    stop.abort();
    await session.ended;
    lock.verify();
  }
  expect(posts).toEqual(["/v1/remote-hosts/machines"]);
});

it.skipIf(process.platform === "win32")("tells zeros host invite at once that it isn't online yet, and the switch after 30 seconds without any answer", async () => {
  const { startMacServing } = await import("../mac-serving");
  const { generateDeviceKey } = await import("../device-keys");
  const data = realpathSync(mkdtempSync(join(tmpdir(), "owner-")));
  const key = randomBytes(32), lock = claimProfile(data, "service"), stop = new AbortController();
  vi.stubEnv("HOME", data);
  onTestFinished(() => { vi.useRealTimers(); vi.unstubAllEnvs(); lock.release(); rmSync(data, { recursive: true, force: true }); });
  const invite = async () => {
    const said: string[] = [];
    const write = (line: string) => { said.push(line); };
    expect(await inviteMachine(["--app"], { out: write, err: write, prompt: async () => "" })).toBe(1);
    return said;
  };
  let enroll!: () => void;
  const enrolling = new Promise<void>(resolve => { enroll = resolve; });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const starting = startMacServing({
    data, profileKey: key, accountId: randomUUID(), origin: "https://zeros-relay-staging.example.workers.dev", base: "https://example.test",
    ports: {} as never, projects: () => "all", signal: stop.signal,
    request: async () => {
      await enrolling;
      return { status: 200, data: { machineId: randomUUID(), trust: { key: generateDeviceKey().signer.publicKey, sequence: 1 } } };
    },
  }, options => {
    queueMicrotask(options.ready);
    return { ended: new Promise<void>(resolve => options.signal.addEventListener("abort", () => resolve(), { once: true })), pid: 123 };
  });
  expect(await invite()).toEqual([MAC_REFUSALS.other]);
  enroll();
  const session = await starting, told = vi.fn();
  void session.outcome.then(told);
  await vi.advanceTimersByTimeAsync(29_000);
  expect(told).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(told.mock.calls).toEqual([["other"]]);
  expect([await invite(), runningMacHosts()]).toEqual([[MAC_REFUSALS.other], []]);
  stop.abort();
  await session.ended;
  expect(refusedMacHost()).toBeUndefined();
});
