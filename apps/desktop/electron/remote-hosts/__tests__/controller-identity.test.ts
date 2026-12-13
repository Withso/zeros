import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nodeRemoteCrypto as crypto } from "../../../src/engine/host/device-keys";
import { tempDir } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { controllerProfile, loadControllerDeviceKey, safeStorageSealing, ControllerIdentityError } from "../controller-identity";
import { PairedHostStore, PairedHostStoreError, type PairedHost } from "../paired-hosts";
import { fixtureSealing, SSH, SSH_PIN } from "./controller-fixtures";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const fresh = () => {
  const dir = tempDir("zci-");
  dirs.push(dir);
  return dir;
};

const errorCode = async (work: Promise<unknown>) => {
  try {
    await work;
  } catch (error) {
    if (error instanceof ControllerIdentityError) return error.code;
    throw error;
  }
  return "resolved";
};

describe("the controller's sealed device key", () => {
  it("is made once, sealed, private, and the same key on the next start", async () => {
    const profile = controllerProfile(fresh());
    const sealing = fixtureSealing();
    const first = await loadControllerDeviceKey(profile, sealing);
    const again = await loadControllerDeviceKey(profile, sealing);
    expect(again.publicKey).toBe(first.publicKey);
    expect(sealing.seals).toBe(1);
    const message = new TextEncoder().encode("challenge");
    expect(crypto.verify(first.publicKey, message, again.sign(message))).toBe(true);
    const stat = fs.statSync(profile.deviceKey);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(fs.statSync(profile.root).mode & 0o777).toBe(0o700);
    // Only the sealed form is on disk.
    const onDisk = fs.readFileSync(profile.deviceKey, "utf8");
    expect(onDisk).not.toContain("PRIVATE KEY");
    expect(JSON.parse(onDisk)).toEqual({ version: 1, publicKey: first.publicKey, sealed: expect.any(String) });
    expect(fs.readdirSync(profile.root).filter(name => name.endsWith(".tmp"))).toEqual([]);
  });

  it("refuses to make or use a key when the OS can't seal it, and writes nothing", async () => {
    const profile = controllerProfile(fresh());
    expect(await errorCode(loadControllerDeviceKey(profile, fixtureSealing({ available: false })))).toBe("encryption-unavailable");
    expect(fs.existsSync(profile.deviceKey)).toBe(false);

    const sealing = fixtureSealing();
    await loadControllerDeviceKey(profile, sealing);
    sealing.setAvailable(false);
    expect(await errorCode(loadControllerDeviceKey(profile, sealing))).toBe("encryption-unavailable");
  });

  it("treats safeStorage's Linux basic_text backend as unavailable", async () => {
    const storage = (backend: string, available = true) => ({
      isAsyncEncryptionAvailable: async () => available,
      encryptStringAsync: async (text: string) => Buffer.from(text),
      decryptStringAsync: async (buffer: Buffer) => ({ result: buffer.toString(), shouldReEncrypt: false }),
      getSelectedStorageBackend: () => backend,
    });
    expect(await safeStorageSealing(storage("basic_text"), "linux").available()).toBe(false);
    expect(await safeStorageSealing(storage("gnome_libsecret"), "linux").available()).toBe(true);
    expect(await safeStorageSealing(storage("unknown", false), "darwin").available()).toBe(false);
    expect(await safeStorageSealing(storage("unknown"), "darwin").available()).toBe(true);
  });

  it("records exactly one key when several first starts race", async () => {
    const profile = controllerProfile(fresh());
    const sealing = fixtureSealing();
    const keys = await Promise.all(Array.from({ length: 6 }, () => loadControllerDeviceKey(profile, sealing)));
    expect(new Set(keys.map(key => key.publicKey)).size).toBe(1);
    expect(JSON.parse(fs.readFileSync(profile.deviceKey, "utf8")).publicKey).toBe(keys[0]!.publicKey);
    expect(fs.readdirSync(profile.root).filter(name => name.endsWith(".tmp"))).toEqual([]);
  });

  it("never replaces a key it can't use: tampered, swapped, unsealable, shared or linked records stop the controller", async () => {
    const make = async () => {
      const profile = controllerProfile(fresh());
      const sealing = fixtureSealing();
      await loadControllerDeviceKey(profile, sealing);
      return { profile, sealing, before: fs.readFileSync(profile.deviceKey, "utf8") };
    };

    const swapped = await make();
    const other = await make();
    // A sealed key whose recorded public half is someone else's.
    const record = JSON.parse(swapped.before);
    fs.writeFileSync(swapped.profile.deviceKey, JSON.stringify({ ...record, publicKey: JSON.parse(other.before).publicKey }));
    expect(await errorCode(loadControllerDeviceKey(swapped.profile, swapped.sealing))).toBe("unverifiable");

    const garbled = await make();
    fs.writeFileSync(garbled.profile.deviceKey, `${garbled.before.slice(0, -2)}}`);
    expect(await errorCode(loadControllerDeviceKey(garbled.profile, garbled.sealing))).toBe("unverifiable");

    const extra = await make();
    fs.writeFileSync(extra.profile.deviceKey, JSON.stringify({ ...JSON.parse(extra.before), plain: "x" }));
    expect(await errorCode(loadControllerDeviceKey(extra.profile, extra.sealing))).toBe("unverifiable");

    // Another Mac's keychain can't unseal it.
    const moved = await make();
    expect(await errorCode(loadControllerDeviceKey(moved.profile, fixtureSealing()))).toBe("sealed-key-rejected");
    expect(fs.readFileSync(moved.profile.deviceKey, "utf8")).toBe(moved.before);

    const shared = await make();
    fs.chmodSync(shared.profile.deviceKey, 0o644);
    expect(await errorCode(loadControllerDeviceKey(shared.profile, shared.sealing))).toBe("unverifiable");

    const linked = await make();
    fs.linkSync(linked.profile.deviceKey, path.join(linked.profile.root, "second-name"));
    expect(await errorCode(loadControllerDeviceKey(linked.profile, linked.sealing))).toBe("unverifiable");

    const symlinked = await make();
    const elsewhere = path.join(symlinked.profile.root, "elsewhere.json");
    fs.renameSync(symlinked.profile.deviceKey, elsewhere);
    fs.symlinkSync(elsewhere, symlinked.profile.deviceKey);
    expect(await errorCode(loadControllerDeviceKey(symlinked.profile, symlinked.sealing))).toBe("unverifiable");
  });

  it("refuses a profile folder that is shared or a link", () => {
    const dir = fresh();
    fs.mkdirSync(path.join(dir, "remote-hosts"), { mode: 0o755 });
    fs.chmodSync(path.join(dir, "remote-hosts"), 0o755);
    expect(() => controllerProfile(dir)).toThrow(ControllerIdentityError);

    const other = fresh();
    const target = fresh();
    fs.symlinkSync(target, path.join(other, "remote-hosts"));
    expect(() => controllerProfile(other)).toThrow(ControllerIdentityError);
  });
});

const record = (n: number, change: Partial<PairedHost> = {}): PairedHost => ({
  hostId: `00000000-0000-4000-8000-00000000000${n}`,
  profileId: "00000000-0000-4000-8000-000000000100",
  hostKey: "A".repeat(43),
  controllerId: `00000000-0000-4000-8000-00000000020${n}`,
  ssh: { ...SSH, hostKeyAlias: `zeros-host-${n}` },
  sshPin: SSH_PIN,
  grant: { grantEpoch: 1, repositories: { web: ["read"] } },
  pairedAt: 1_800_000_000_000,
  lastSeen: null,
  ...change,
});

describe("the paired-host records", () => {
  it("keeps only identity, reachability, pins and the confirmed grant, written atomically", () => {
    const profile = controllerProfile(fresh());
    const store = new PairedHostStore(profile.hosts);
    expect(store.list()).toEqual([]);
    store.add(record(1));
    store.add(record(2));
    store.seen(record(1).hostId, { lastSeen: 5, grant: { grantEpoch: 2, repositories: { web: ["read", "edit"] } } });
    expect(store.get(record(1).hostId)).toMatchObject({ lastSeen: 5, grant: { grantEpoch: 2 } });
    expect(fs.statSync(profile.hosts).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(profile.root).filter(name => name.endsWith(".tmp"))).toEqual([]);
    expect(() => store.add(record(1))).toThrow(PairedHostStoreError);
    expect(() => store.add(record(3, { ssh: { ...SSH, hostKeyAlias: "zeros-host-2" } }))).toThrow(PairedHostStoreError);
    expect(store.forget(record(2).hostId)?.hostId).toBe(record(2).hostId);
    expect(store.list().map(host => host.hostId)).toEqual([record(1).hostId]);
  });

  it("refuses any record that carries more than the schema, and never resets the file", () => {
    const profile = controllerProfile(fresh());
    const store = new PairedHostStore(profile.hosts);
    store.add(record(1));
    const good = fs.readFileSync(profile.hosts, "utf8");
    const parsed = JSON.parse(good);
    const cases = [
      { ...parsed, hosts: [{ ...parsed.hosts[0], transcript: ["hello"] }] },
      { ...parsed, hosts: [{ ...parsed.hosts[0], ssh: { ...parsed.hosts[0].ssh, proxyCommand: "nc" } }] },
      { ...parsed, hosts: [{ ...parsed.hosts[0], hostId: "00000000-0000-4000-8000-00000000000A" }] },
      { ...parsed, hosts: [parsed.hosts[0], parsed.hosts[0]] },
      { ...parsed, version: 2 },
      { ...parsed, hosts: [{ ...parsed.hosts[0], grant: { grantEpoch: 1, repositories: { web: ["read", "admin"] } } }] },
    ];
    for (const tampered of cases) {
      fs.writeFileSync(profile.hosts, JSON.stringify(tampered));
      expect(() => store.list()).toThrow(PairedHostStoreError);
      expect(() => store.add(record(2))).toThrow(PairedHostStoreError);
      expect(JSON.parse(fs.readFileSync(profile.hosts, "utf8"))).toEqual(tampered);
    }
    fs.writeFileSync(profile.hosts, good);
    fs.chmodSync(profile.hosts, 0o640);
    expect(() => store.list()).toThrow(PairedHostStoreError);
    fs.chmodSync(profile.hosts, 0o600);
    expect(store.list()).toHaveLength(1);
  });
});
