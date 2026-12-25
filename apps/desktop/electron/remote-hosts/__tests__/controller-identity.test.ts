import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nodeRemoteCrypto as crypto } from "../../../src/engine/host/device-keys";
import { tempDir } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import {
  accountControllerProfile, controllerProfile, createPairingKey, forgetPairingKey, loadPairingKey, pairingKeyAliases, readPrivateFile, safeStorageSealing,
  writeNewPrivateFile, ControllerIdentityError,
} from "../controller-identity";
import { PAIRED_HOSTS_BYTE_LIMIT, PAIRED_HOSTS_LIMIT, PairedHostStore, PairedHostStoreError, type PairedHost, type PendingPairing } from "../paired-hosts";
import { UncertainSendStore, type UncertainNotice } from "../uncertain-sends";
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

/** One file, opened once without following a link: its mode, identity and contents through that descriptor. */
const fileRecord = (file: string) => {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    return { mode: stat.mode & 0o777, ino: stat.ino, text: fs.readFileSync(fd, "utf8") };
  } finally {
    fs.closeSync(fd);
  }
};

/** Runs as a user the file mode applies to: root reads and syncs whatever the mode says. */
const asOwner = process.getuid?.() !== 0;

const ALIAS = "zeros-00000000-0000-4000-8000-0000000000a1";
const keyFile = (profile: ReturnType<typeof controllerProfile>, alias = ALIAS) => path.join(profile.keys, `${alias}.json`);

describe("each account's controller folders", () => {
  it("keeps every account's keys, records, pins and notices apart, under a name that does not carry the account id", () => {
    const userData = fresh();
    const a = accountControllerProfile(userData, "account-a");
    const b = accountControllerProfile(userData, "account-b");
    expect(accountControllerProfile(userData, "account-a")).toEqual(a);
    for (const key of ["root", "keys", "hosts", "pins", "sshRuns", "uncertain"] as const) expect(a[key]).not.toBe(b[key]);
    expect(path.dirname(a.root)).toBe(path.join(userData, "remote-hosts", "accounts"));
    expect(path.basename(a.root)).toMatch(/^[0-9a-f]{32}$/);
    expect(a.root).not.toContain("account-a");
    for (const dir of [a.root, a.keys, a.pins, a.uncertain, path.dirname(a.root)]) expect(fs.statSync(dir).mode & 0o077).toBe(0);
    expect(() => accountControllerProfile(userData, "")).toThrow(ControllerIdentityError);
  });
});

describe("the controller's sealed pairing keys", () => {
  it("makes one sealed, private key per pairing, the same key on every load", async () => {
    const profile = controllerProfile(fresh());
    const sealing = fixtureSealing();
    const first = await createPairingKey(profile, sealing, ALIAS);
    const again = await loadPairingKey(profile, sealing, ALIAS);
    expect(again.publicKey).toBe(first.publicKey);
    expect(sealing.seals).toBe(1);
    const message = new TextEncoder().encode("challenge");
    expect(crypto.verify(first.publicKey, message, again.sign(message))).toBe(true);
    const key = fileRecord(keyFile(profile));
    expect(key.mode).toBe(0o600);
    expect(fs.statSync(profile.keys).mode & 0o777).toBe(0o700);
    // Only the sealed form is on disk.
    const onDisk = key.text;
    expect(onDisk).not.toContain("PRIVATE KEY");
    expect(JSON.parse(onDisk)).toEqual({ version: 1, publicKey: first.publicKey, sealed: expect.any(String) });
    expect(fs.readdirSync(profile.keys).filter(name => name.endsWith(".tmp"))).toEqual([]);

    // Another pairing gets another key; forgetting one leaves the other.
    const other = "zeros-00000000-0000-4000-8000-0000000000a2";
    const second = await createPairingKey(profile, sealing, other);
    expect(second.publicKey).not.toBe(first.publicKey);
    expect(pairingKeyAliases(profile).sort()).toEqual([ALIAS, other]);
    forgetPairingKey(profile, ALIAS);
    expect(await errorCode(loadPairingKey(profile, sealing, ALIAS))).toBe("unverifiable");
    expect((await loadPairingKey(profile, sealing, other)).publicKey).toBe(second.publicKey);
  });

  it("never makes a second key under one pairing alias, and refuses names that are not pairing aliases", async () => {
    const profile = controllerProfile(fresh());
    const sealing = fixtureSealing();
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => createPairingKey(profile, sealing, ALIAS)));
    const made = results.filter(result => result.status === "fulfilled");
    expect(made).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(keyFile(profile), "utf8")).publicKey).toBe((made[0] as PromiseFulfilledResult<{ publicKey: string }>).value.publicKey);
    expect(fs.readdirSync(profile.keys).filter(name => name.endsWith(".tmp"))).toEqual([]);
    for (const name of ["../escape", "zeros-host-1", "ZEROS-00000000-0000-4000-8000-0000000000A1"])
      expect(await errorCode(createPairingKey(profile, sealing, name)), name).toBe("unverifiable");
  });

  it("refuses to make or use a key when the OS can't seal it, and writes nothing", async () => {
    const profile = controllerProfile(fresh());
    expect(await errorCode(createPairingKey(profile, fixtureSealing({ available: false }), ALIAS))).toBe("encryption-unavailable");
    expect(fs.readdirSync(profile.keys)).toEqual([]);

    const sealing = fixtureSealing();
    await createPairingKey(profile, sealing, ALIAS);
    sealing.setAvailable(false);
    expect(await errorCode(loadPairingKey(profile, sealing, ALIAS))).toBe("encryption-unavailable");
  });

  it("treats safeStorage's Linux basic_text backend as unavailable, and passes on its reseal request", async () => {
    const storage = (backend: string, available = true) => ({
      isAsyncEncryptionAvailable: async () => available,
      encryptStringAsync: async (text: string) => Buffer.from(text),
      decryptStringAsync: async (buffer: Buffer) => ({ result: buffer.toString(), shouldReEncrypt: true }),
      getSelectedStorageBackend: () => backend,
    });
    expect(await safeStorageSealing(storage("basic_text"), "linux").available()).toBe(false);
    expect(await safeStorageSealing(storage("gnome_libsecret"), "linux").available()).toBe(true);
    expect(await safeStorageSealing(storage("unknown", false), "darwin").available()).toBe(false);
    expect(await safeStorageSealing(storage("unknown"), "darwin").available()).toBe(true);
    expect(await safeStorageSealing(storage("unknown"), "darwin").unseal(Buffer.from("pem"))).toEqual({ plainText: "pem", shouldReEncrypt: true });
  });

  it("reseals a key the OS asks to seal again, keeping the same signing key, and loads it again afterwards", async () => {
    const profile = controllerProfile(fresh());
    const sealing = fixtureSealing();
    const made = await createPairingKey(profile, sealing, ALIAS);
    const before = fileRecord(keyFile(profile));
    sealing.rotate = true;
    const loaded = await loadPairingKey(profile, sealing, ALIAS);
    expect(loaded.publicKey).toBe(made.publicKey);
    const after = fileRecord(keyFile(profile));
    // A new sealed record, replaced whole, for the same public key.
    expect(after.text).not.toBe(before.text);
    expect(JSON.parse(after.text).publicKey).toBe(made.publicKey);
    expect(after.ino).not.toBe(before.ino);
    expect(after.mode).toBe(0o600);
    expect(fs.readdirSync(profile.keys).filter(name => name.endsWith(".tmp"))).toEqual([]);
    sealing.rotate = false;
    expect((await loadPairingKey(profile, sealing, ALIAS)).publicKey).toBe(made.publicKey);

    // Concurrent loads that each reseal: every one gets the same key, and one valid record remains.
    sealing.rotate = true;
    const loads = await Promise.all(Array.from({ length: 5 }, () => loadPairingKey(profile, sealing, ALIAS)));
    expect(new Set(loads.map(key => key.publicKey))).toEqual(new Set([made.publicKey]));
    sealing.rotate = false;
    expect((await loadPairingKey(profile, sealing, ALIAS)).publicKey).toBe(made.publicKey);
    expect(fs.readdirSync(profile.keys).filter(name => name.endsWith(".tmp"))).toEqual([]);
  });

  it("keeps the old record when a reseal can't finish, and sweeps only stale temporary records", async () => {
    const profile = controllerProfile(fresh());
    const sealing = fixtureSealing();
    const made = await createPairingKey(profile, sealing, ALIAS);
    const before = fs.readFileSync(keyFile(profile), "utf8");
    // The OS asks for a reseal, but sealing fails: the key still loads, and the record is untouched.
    sealing.rotate = true;
    const seal = sealing.seal;
    sealing.seal = async () => {
      throw new Error("keychain locked");
    };
    expect((await loadPairingKey(profile, sealing, ALIAS)).publicKey).toBe(made.publicKey);
    expect(fs.readFileSync(keyFile(profile), "utf8")).toBe(before);
    sealing.seal = seal;

    // A crash left a temporary record behind: a fresh one is kept (its writer may still own it), an old one is swept.
    const young = path.join(profile.keys, ".key.fresh.tmp");
    const stale = path.join(profile.keys, ".key.stale.tmp");
    fs.writeFileSync(young, "sealed", { mode: 0o600, flag: "wx" });
    fs.writeFileSync(stale, "sealed", { mode: 0o600, flag: "wx" });
    const old = new Date(Date.now() - 60 * 60_000);
    fs.utimesSync(stale, old, old);
    expect((await loadPairingKey(profile, sealing, ALIAS)).publicKey).toBe(made.publicKey);
    expect(fs.readdirSync(profile.keys).filter(name => name.endsWith(".tmp"))).toEqual([".key.fresh.tmp"]);
  });

  it("never replaces a key it can't use: tampered, swapped, unsealable, shared or linked records stop the pairing", async () => {
    const make = async () => {
      const profile = controllerProfile(fresh());
      const sealing = fixtureSealing();
      await createPairingKey(profile, sealing, ALIAS);
      return { profile, sealing, before: fs.readFileSync(keyFile(profile), "utf8") };
    };

    const swapped = await make();
    const other = await make();
    // A sealed key whose recorded public half is someone else's.
    const record = JSON.parse(swapped.before);
    fs.writeFileSync(keyFile(swapped.profile), JSON.stringify({ ...record, publicKey: JSON.parse(other.before).publicKey }));
    expect(await errorCode(loadPairingKey(swapped.profile, swapped.sealing, ALIAS))).toBe("unverifiable");

    const garbled = await make();
    fs.writeFileSync(keyFile(garbled.profile), `${garbled.before.slice(0, -2)}}`);
    expect(await errorCode(loadPairingKey(garbled.profile, garbled.sealing, ALIAS))).toBe("unverifiable");

    const extra = await make();
    fs.writeFileSync(keyFile(extra.profile), JSON.stringify({ ...JSON.parse(extra.before), plain: "x" }));
    expect(await errorCode(loadPairingKey(extra.profile, extra.sealing, ALIAS))).toBe("unverifiable");

    // Another Mac's keychain can't unseal it.
    const moved = await make();
    expect(await errorCode(loadPairingKey(moved.profile, fixtureSealing(), ALIAS))).toBe("sealed-key-rejected");
    expect(fs.readFileSync(keyFile(moved.profile), "utf8")).toBe(moved.before);

    const shared = await make();
    fs.chmodSync(keyFile(shared.profile), 0o644);
    expect(await errorCode(loadPairingKey(shared.profile, shared.sealing, ALIAS))).toBe("unverifiable");

    const linked = await make();
    fs.linkSync(keyFile(linked.profile), path.join(linked.profile.root, "second-name"));
    expect(await errorCode(loadPairingKey(linked.profile, linked.sealing, ALIAS))).toBe("unverifiable");

    const symlinked = await make();
    const elsewhere = path.join(symlinked.profile.root, "elsewhere.json");
    fs.renameSync(keyFile(symlinked.profile), elsewhere);
    fs.symlinkSync(elsewhere, keyFile(symlinked.profile));
    expect(await errorCode(loadPairingKey(symlinked.profile, symlinked.sealing, ALIAS))).toBe("unverifiable");
  });

  it("never links a sealed key that would not load again", async () => {
    const profile = controllerProfile(fresh());
    const sealing = fixtureSealing();
    sealing.seal = async () => Buffer.alloc(0);
    expect(await errorCode(createPairingKey(profile, sealing, ALIAS))).toBe("unverifiable");
    expect(fs.readdirSync(profile.keys)).toEqual([]);
  });

  it("writes files the profile can read back, whatever the umask", () => {
    const profile = controllerProfile(fresh());
    const file = path.join(profile.root, "probe.json");
    const umask = process.umask(0o422);
    try {
      writeNewPrivateFile(file, "{}");
    } finally {
      process.umask(umask);
    }
    expect(fileRecord(file)).toMatchObject({ mode: 0o600, text: "{}" });
    expect(readPrivateFile(file)).toBe("{}");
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

const id = (prefix: string, n: number) => `00000000-0000-4000-8000-${prefix}${n.toString().padStart(12 - prefix.length, "0")}`;
const alias = (n: number) => `zeros-${id("a", n)}`;
const record = (n: number, change: Partial<PairedHost> = {}): PairedHost => ({
  hostId: id("1", n),
  profileId: "00000000-0000-4000-8000-000000000100",
  hostKey: "A".repeat(43),
  controllerId: id("2", n),
  controllerKey: "B".repeat(43),
  label: SSH.host, carrier: "ssh", pairingAlias: alias(n), carriers: { ssh: { ...SSH, sshPin: SSH_PIN } },
  grant: { grantEpoch: 1, repositories: { web: ["read"] } },
  pairedAt: 1_800_000_000_000,
  lastSeen: null,
  ...change,
});

describe("the paired-host records", () => {
  it("keeps local approval separate and preserves the previous network store through a downgrade", () => {
    const profile = controllerProfile(fresh());
    const store = new PairedHostStore(profile.hosts);
    const local = record(2, { carrier: "local", label: "This Mac", carriers: { local: true } });
    store.add(record(1));
    const network = fs.readFileSync(profile.hosts);
    store.add(local);
    store.seen(local.hostId, { lastSeen: 100, grant: local.grant });
    expect(fs.readFileSync(profile.hosts)).toEqual(network);
    expect(new PairedHostStore(profile.hosts).get(local.hostId)).toMatchObject({ lastSeen: 100, carrier: "local" });
    expect(() => store.selectCarrier(local.hostId, local.pairingAlias, "ssh")).toThrow(PairedHostStoreError);
    expect(() => store.add(record(3, { carrier: "local", carriers: { local: true, ssh: record(1).carriers.ssh } }))).toThrow(PairedHostStoreError);
    expect(() => store.add(record(2))).toThrow(PairedHostStoreError);
    store.forget(local.hostId);
    expect(store.list()).toEqual([record(1)]);
    expect(fs.readFileSync(profile.hosts)).toEqual(network);
    fs.writeFileSync(profile.hosts + ".local", network);
    expect(() => store.list()).toThrow(PairedHostStoreError);
  });

  it("counts three codes in ten minutes for each computer, kept over a restart and out of what an earlier version reads", () => {
    const profile = controllerProfile(fresh()), at = 1_800_000_000_000, minute = 60_000, studio = id("1", 1), tower = id("1", 2);
    new PairedHostStore(profile.hosts).add(record(1));
    const network = fs.readFileSync(profile.hosts), count = (hostId: string, now: number) => new PairedHostStore(profile.hosts).countCode(hostId, now);
    expect([count(studio, at), count(studio, at + minute), count(studio, at + 2 * minute), count(studio, at + 3 * minute), count(tower, at + 3 * minute)]).toEqual([true, true, true, false, true]);
    // The first one is over then, and the others still count. A refused one never does.
    expect([count(studio, at + 10 * minute - 1), count(studio, at + 10 * minute), count(studio, at + 10 * minute)]).toEqual([false, true, false]);
    // A clock that was set back doesn't lock a computer out for longer.
    expect(count(studio, at - 60 * minute)).toBe(true);
    expect(fs.readFileSync(profile.hosts)).toEqual(network);
    fs.writeFileSync(profile.hosts + ".codes", "{}");
    expect(() => count(studio, at)).toThrow();
  });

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
    expect(() => store.add(record(3, { pairingAlias: alias(2) }))).toThrow(PairedHostStoreError);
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
      { ...parsed, hosts: [{ ...parsed.hosts[0], carriers: { ssh: { ...parsed.hosts[0].carriers.ssh, proxyCommand: "nc" } } }] },
      { ...parsed, hosts: [{ ...parsed.hosts[0], hostId: "00000000-0000-4000-8000-00000000000A" }] },
      { ...parsed, hosts: [parsed.hosts[0], parsed.hosts[0]] },
      { ...parsed, version: 3 },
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

const pending = (n: number, change: Partial<PendingPairing> = {}): PendingPairing => ({
  hostId: id("3", n), profileId: "00000000-0000-4000-8000-000000000100", hostKey: "A".repeat(43), controllerKey: "C".repeat(43),
  pairingId: id("4", n), label: SSH.host, carrier: "ssh", pairingAlias: alias(100 + n), carriers: { ssh: { ...SSH, sshPin: SSH_PIN } }, startedAt: 1, expiresAt: 2, ...change,
});

describe("the paired-host records: limits and pending pairings", () => {
  it("refuses a write the reader could not read back, and keeps the previous file", () => {
    const profile = controllerProfile(fresh());
    const store = new PairedHostStore(profile.hosts);
    for (let n = 1; n <= PAIRED_HOSTS_LIMIT; n += 1) store.add(record(n));
    const full = fs.readFileSync(profile.hosts, "utf8");
    // The 65th host would make the whole file unreadable: refused, and the 64 stay readable.
    expect(() => store.add(record(PAIRED_HOSTS_LIMIT + 1))).toThrow(PairedHostStoreError);
    expect(fs.readFileSync(profile.hosts, "utf8")).toBe(full);
    expect(store.list()).toHaveLength(PAIRED_HOSTS_LIMIT);
    expect(fs.readdirSync(profile.root).filter(name => name.endsWith(".tmp"))).toEqual([]);
    // Within the count but past the byte limit: large records that are each valid, until the file would be too large to read.
    const big = controllerProfile(fresh());
    const bigStore = new PairedHostStore(big.hosts);
    const long = `/Users/owner/${"x".repeat(4000)}.pub`;
    const repositories: PairedHost["grant"]["repositories"] = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [
      `repository-${"r".repeat(200)}-${i}`, ["read", "edit", "create-workspace", "commit-local", "push-publish", "run-agent", "terminal"],
    ]));
    const large = (n: number) => record(n, { carriers: { ssh: { ...SSH, identityFile: long, sshPin: SSH_PIN } }, grant: { grantEpoch: 1, repositories: { ...repositories } } });
    let written = 0;
    let error: unknown = null;
    let before: string | null = null;
    for (let n = 1; n <= PAIRED_HOSTS_LIMIT; n += 1) {
      before = readPrivateFile(big.hosts, PAIRED_HOSTS_BYTE_LIMIT);
      try {
        bigStore.add(large(n));
        written += 1;
      } catch (caught) {
        error = caught;
        break;
      }
    }
    // The same shape was written before, and the host count was still valid when the size refused the next one.
    expect(written).toBeGreaterThan(0);
    expect(written).toBeLessThan(PAIRED_HOSTS_LIMIT);
    expect(error).toBeInstanceOf(PairedHostStoreError);
    expect((error as Error).message).toMatch(/too large/);
    expect(readPrivateFile(big.hosts, PAIRED_HOSTS_BYTE_LIMIT)).toBe(before);
    expect(bigStore.list()).toHaveLength(written);
  });

  it("holds a paired-host slot for every pending pairing, so an approval can always be recorded", () => {
    const profile = controllerProfile(fresh());
    const store = new PairedHostStore(profile.hosts);
    for (let n = 1; n < PAIRED_HOSTS_LIMIT; n += 1) store.add(record(n));
    store.addPending(pending(1));
    const before = readPrivateFile(profile.hosts);
    // 63 hosts and one pending pairing fill every slot.
    expect(() => store.addPending(pending(2))).toThrow(PairedHostStoreError);
    expect(readPrivateFile(profile.hosts)).toBe(before);
    store.completePending(alias(101), record(PAIRED_HOSTS_LIMIT, { pairingAlias: pending(1).pairingAlias }));
    expect(store.list()).toHaveLength(PAIRED_HOSTS_LIMIT);
    expect(() => store.addPending(pending(2))).toThrow(PairedHostStoreError);
  });

  it.runIf(asOwner)("refuses a change whose folder can't be synced, and replaces nothing", () => {
    const profile = controllerProfile(fresh());
    const store = new PairedHostStore(profile.hosts);
    store.add(record(1));
    const before = readPrivateFile(profile.hosts);
    // Writable and searchable but not readable: entries can change, but the folder can't be opened to sync.
    fs.chmodSync(profile.root, 0o300);
    try {
      expect(() => store.add(record(2))).toThrow();
    } finally {
      fs.chmodSync(profile.root, 0o700);
    }
    expect(readPrivateFile(profile.hosts)).toBe(before);
    expect(fs.readdirSync(profile.root).filter(name => name.endsWith(".tmp"))).toEqual([]);
  });

  it.runIf(asOwner)("syncs a folder into its parent again on retry, after a sync that failed once it was created", () => {
    const userData = fresh();
    // Writable and searchable but not readable: the folder can be created in it, but it can't be opened to sync.
    fs.chmodSync(userData, 0o300);
    try {
      expect(() => controllerProfile(userData)).toThrow();
      expect(fs.lstatSync(path.join(userData, "remote-hosts")).isDirectory()).toBe(true);
      // The folder already exists now; the retry must still sync it, not go on as if it were durable.
      expect(() => controllerProfile(userData)).toThrow();
    } finally {
      fs.chmodSync(userData, 0o700);
    }
    expect(controllerProfile(userData).root).toBe(path.join(userData, "remote-hosts"));
  });

  it("keeps a confirmed pairing until it completes or is abandoned, and never lets two entries share an alias", () => {
    const profile = controllerProfile(fresh());
    const store = new PairedHostStore(profile.hosts);
    store.addPending(pending(1));
    expect(store.pending()).toEqual([pending(1)]);
    expect(() => store.addPending(pending(2, { pairingAlias: pending(1).pairingAlias }))).toThrow(PairedHostStoreError);
    const host = record(7, { pairingAlias: pending(1).pairingAlias });
    store.completePending(alias(101), host);
    expect(store.pending()).toEqual([]);
    expect(store.list()).toEqual([host]);
    expect(() => store.completePending(alias(101), host)).toThrow(PairedHostStoreError);
    store.addPending(pending(3));
    expect(store.removePending(alias(103))?.pairingId).toBe(pending(3).pairingId);
    expect(store.removePending(alias(103))).toBeUndefined();
  });
});

describe("the sealed notices of sends that may have run", () => {
  const notice = (n: number): UncertainNotice => ({
    hostId: id("1", n), alias: alias(n), controllerId: id("2", n), operationId: id("5", n), operation: "AGENT_PROMPT", sentAt: 10, lastStatus: "sent",
  });

  it("keeps only the minimal notice, sealed, and lists unreadable ones instead of dropping them", async () => {
    const profile = controllerProfile(fresh());
    const sealing = fixtureSealing();
    const store = new UncertainSendStore(profile.uncertain, sealing);
    await store.record(notice(1));
    await store.record(notice(2));
    const onDisk = fs.readFileSync(path.join(profile.uncertain, `${notice(1).operationId}.json`), "utf8");
    expect(onDisk).not.toContain("AGENT_PROMPT");
    expect(onDisk).not.toContain(notice(1).hostId);
    expect(await store.list()).toEqual([{ ok: true, notice: notice(1) }, { ok: true, notice: notice(2) }]);
    // A notice with more than the minimal fields is refused before anything is written.
    await expect(store.record({ ...notice(3), prompt: "fix it" } as UncertainNotice)).rejects.toThrow();
    expect(fs.readdirSync(profile.uncertain)).toHaveLength(2);
    // Another keychain can't read them: listed as unreadable.
    expect(await new UncertainSendStore(profile.uncertain, fixtureSealing()).list()).toEqual([
      { ok: false, operationId: notice(1).operationId }, { ok: false, operationId: notice(2).operationId },
    ]);
    store.remove(notice(1).operationId);
    store.remove(notice(1).operationId);
    expect(await store.list()).toEqual([{ ok: true, notice: notice(2) }]);
    // Nothing is kept when the OS can't seal.
    sealing.setAvailable(false);
    await expect(store.record(notice(4))).rejects.toThrow(ControllerIdentityError);
    expect(fs.readdirSync(profile.uncertain)).toHaveLength(1);
  });

  it.runIf(asOwner)("keeps no notice for a send it refused because the folder can't be synced", async () => {
    const profile = controllerProfile(fresh());
    const store = new UncertainSendStore(profile.uncertain, fixtureSealing());
    await store.record(notice(1));
    fs.chmodSync(profile.uncertain, 0o300);
    try {
      await expect(store.record(notice(2))).rejects.toThrow();
    } finally {
      fs.chmodSync(profile.uncertain, 0o700);
    }
    // The earlier notice stays; the refused one never reads as a send that may have run.
    expect(await store.list()).toEqual([{ ok: true, notice: notice(1) }]);
  });
});
describe("v1 SSH pairing migration", () => {
  const legacy = (n: number) => ({
    hostId: id("1", n), profileId: id("3", n), hostKey: "A".repeat(43), controllerKey: "B".repeat(43),
    ssh: { ...SSH, hostKeyAlias: alias(n) }, sshPin: SSH_PIN,
  });

  it.each([0, 1, 16])("migrates a full profile with %i pending pairings exactly once", count => {
    const profile = controllerProfile(fresh());
    const hosts = Array.from({ length: 64 - count }, (_, i) => ({
      ...legacy(i), controllerId: id("2", i), grant: record(1).grant, pairedAt: 10, lastSeen: 20,
    }));
    const waiting = Array.from({ length: count }, (_, i) => ({
      ...legacy(i + 64), pairingId: id("4", i), startedAt: 100, expiresAt: 200,
    }));
    writeNewPrivateFile(profile.hosts, JSON.stringify({ version: 1, hosts, pending: waiting }));
    const migrate = ({ ssh, sshPin, ...rest }: ReturnType<typeof legacy>) => ({
      ...rest, pairingAlias: ssh.hostKeyAlias, label: SSH.host, carrier: "ssh", carriers: { ssh: { ...SSH, sshPin } },
    });
    const store = new PairedHostStore(profile.hosts);
    expect(store.list()).toEqual(hosts.map(migrate));
    const after = fileRecord(profile.hosts);
    expect(store.pending()).toEqual(waiting.map(migrate));
    expect(JSON.parse(readPrivateFile(profile.hosts)!)).toEqual({ version: 2, hosts: hosts.map(migrate), pending: waiting.map(migrate) });
    expect(fileRecord(profile.hosts)).toEqual(after);
  });

  it("can reopen a v1 store that reaches the old byte limit before adding the carrier fields", () => {
    const profile = controllerProfile(fresh());
    const repositories: Record<string, string[]> = {};
    const host = { ...legacy(1), controllerId: id("2", 1), grant: { grantEpoch: 1, repositories }, pairedAt: 1, lastSeen: 1 };
    const encoded = () => JSON.stringify({ version: 1, hosts: [host], pending: [] });
    const limit = 1024 * 1024;
    const cost = (key: string) => JSON.stringify({ [key]: ["read"] }).length - 1;
    let remaining = limit - encoded().length + 1;
    while (remaining > cost("x".repeat(240))) {
      const key = String(remaining).padEnd(200, "x");
      repositories[key] = ["read"];
      remaining -= cost(key);
    }
    repositories["y".repeat(remaining - cost(""))] = ["read"];
    expect(encoded().length).toBe(limit);
    writeNewPrivateFile(profile.hosts, encoded());
    const store = new PairedHostStore(profile.hosts);
    expect(store.list()).toHaveLength(1);
    expect(store.list()[0]?.grant).toEqual(host.grant);
  });

  it("leaves an invalid v1 store untouched, including unknown fields that migration would drop", () => {
    const profile = controllerProfile(fresh());
    const bad = { ...legacy(1), pairingId: id("4", 1), startedAt: 1, expiresAt: 2, label: "conflict" };
    writeNewPrivateFile(profile.hosts, JSON.stringify({ version: 1, hosts: [], pending: [bad] }));
    const before = fileRecord(profile.hosts);
    expect(() => new PairedHostStore(profile.hosts).list()).toThrow(PairedHostStoreError);
    expect(fileRecord(profile.hosts)).toEqual(before);
  });
});
