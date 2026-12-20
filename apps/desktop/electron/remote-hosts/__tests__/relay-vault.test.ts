import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { issueCertificate, randomToken } from "@zeros/protocol/relay/credentials";
import { PassBook } from "@zeros/protocol/relay/passes";
import { generateDeviceKey } from "../../../src/engine/host/device-keys";
import { tempDir } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { controllerProfile } from "../controller-identity";
import { PairedHostStore, selectedSsh, type PairedHost, type PendingPairing } from "../paired-hosts";
import { fixtureSealing, SSH, SSH_PIN, testController } from "./controller-fixtures";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const now = 1_800_000_000_000;
const yes = () => true;
function profile() {
  const dir = tempDir("zrv-");
  dirs.push(dir);
  const { hosts, root } = controllerProfile(dir);
  const files = () => fs.readdirSync(root).filter(name => name.endsWith(".sealed")).map(name => path.join(root, name));
  return { file: hosts, files, store: new PairedHostStore(hosts), sealing: fixtureSealing() };
}

function fixture() {
  const room = { roomId: randomToken(16), environment: "dev" as const };
  const host = generateDeviceKey().signer;
  const certificate = issueCertificate(host, room, 1, randomToken(32), now);
  const book = new PassBook(generateDeviceKey().signer, room.roomId, 1);
  const pairingAlias = "zeros-" + randomUUID();
  const ssh: PairedHost = {
    pairingAlias, carrier: "ssh", label: SSH.host, carriers: { ssh: { ...SSH, sshPin: SSH_PIN } },
    hostId: randomUUID(), profileId: randomUUID(), hostKey: host.publicKey, controllerId: randomUUID(),
    controllerKey: generateDeviceKey().signer.publicKey, grant: { grantEpoch: 1, repositories: { web: ["read"] } },
    pairedAt: now, lastSeen: now,
  };
  const ref = ({ passId, exp }: { passId: string; exp: number }) => ({ passId, exp });
  const refresh = () => {
    const secrets = { session: book.issue("session", now), reentry: book.issue("reentry", now) };
    const relay = { ...room, certificate, session: ref(secrets.session), reentry: ref(secrets.reentry) };
    return { both: { ...ssh, carriers: { ...ssh.carriers, relay } }, secrets };
  };
  const invitation = { secret: randomToken(32), pairing: book.issue("pairing", now) };
  const waiting: PendingPairing = {
    pairingAlias, pairingId: randomUUID(), hostId: ssh.hostId, profileId: ssh.profileId, hostKey: ssh.hostKey,
    controllerKey: ssh.controllerKey, label: "Test host", carrier: "relay", startedAt: now, expiresAt: now + 60_000,
    carriers: { relay: { ...room, certificate, invitationId: randomToken(16), pairing: ref(invitation.pairing) } },
  };
  return { ...refresh(), refresh, ssh, waiting, invitation };
}

describe("carrier-independent credentials", () => {
  it("attaches without switching, switches explicitly and removes relay without touching the SSH identity", async () => {
    const { file, files, store, sealing } = profile();
    const { both, secrets, ssh } = fixture();
    const { pairingAlias, hostId } = ssh;
    store.add(ssh);
    await store.saveRelay(both, secrets, sealing, now, yes);
    expect(store.get(hostId)).toEqual(both);
    expect(selectedSsh(both)).toEqual({ ...SSH, expectedPin: SSH_PIN, hostKeyAlias: pairingAlias });
    expect(files()).toHaveLength(1);
    expect(fs.statSync(files()[0]!).mode & 0o777).toBe(0o600);
    for (const kept of [...files(), file]) {
      for (const pass of Object.values(secrets)) expect(fs.readFileSync(kept, "utf8")).not.toContain(pass.signature);
    }
    store.selectCarrier(hostId, pairingAlias, "relay");
    const restarted = new PairedHostStore(file);
    const entry = restarted.get(hostId)!;
    expect(entry.carrier).toBe("relay");
    expect(() => selectedSsh(entry)).toThrow();
    expect(() => restarted.removeRelay(hostId, pairingAlias)).toThrow();
    expect(await restarted.relayCredentials(entry, sealing, yes)).toEqual(secrets);
    restarted.selectCarrier(hostId, pairingAlias, "ssh");
    restarted.removeRelay(hostId, pairingAlias);
    expect(files()).toEqual([]);
    expect(store.get(hostId)).toEqual(ssh);
    expect(() => store.selectCarrier(hostId, pairingAlias, "relay")).toThrow();
  });

  it("does not open SSH if the owner switches to relay during key loading", async () => {
    const { file, sealing } = profile();
    let opens = 0;
    const c = await testController(() => { opens++; throw new Error("wrong carrier"); }, {
      dir: path.dirname(path.dirname(file)), sealing,
    });
    const { both, ssh, secrets } = fixture();
    const key = await c.keys.create(ssh.pairingAlias);
    ssh.controllerKey = both.controllerKey = key.publicKey;
    c.store.add(ssh);
    await c.store.saveRelay(both, secrets, sealing, now, yes);
    const pending = c.controller.connect(ssh.hostId);
    c.store.selectCarrier(ssh.hostId, ssh.pairingAlias, "relay");
    expect((await pending).ok).toBe(false);
    expect((await c.controller.connect(ssh.hostId)).ok).toBe(false);
    expect(opens).toBe(0);
  });

  it("seals the invitation, replaces it with registered passes after approval and erases them on Forget", async () => {
    const { store, sealing, files, file } = profile();
    const { waiting, invitation, both, secrets } = fixture();
    await store.saveRelay(waiting, invitation, sealing, now, yes);
    const before = files()[0]!;
    for (const kept of [before, file]) {
      const text = fs.readFileSync(kept, "utf8");
      expect(text).not.toContain(invitation.secret);
      expect(text).not.toContain(invitation.pairing.signature);
    }
    const recovered = new PairedHostStore(file);
    expect(await recovered.relayCredentials(waiting, sealing, yes)).toEqual(invitation);
    const host: PairedHost = { ...both, carrier: "relay", carriers: { relay: both.carriers.relay } };
    await expect(store.saveRelay({ ...host, controllerKey: host.hostKey }, secrets, sealing, now, yes)).rejects.toThrow();
    expect(files()).toEqual([before]);
    await recovered.saveRelay(host, secrets, sealing, now, yes);
    expect(files()).toHaveLength(1);
    expect(files()).not.toContain(before);
    expect(recovered.pending()).toEqual([]);
    expect(await store.relayCredentials(host, sealing, yes)).toEqual(secrets);
    store.forget(host.hostId);
    expect(files()).toEqual([]);
    expect(recovered.list()).toEqual([]);
  });

  it("deletes a pending pairing's secret on abandonment and refuses missing or substituted generations", async () => {
    const { store, sealing, files } = profile();
    const { waiting, invitation, both, secrets, ssh, refresh } = fixture();
    await store.saveRelay(waiting, invitation, sealing, now, yes);
    store.removePending(waiting.pairingAlias);
    expect(files()).toEqual([]);
    store.add(ssh);
    await store.saveRelay(both, secrets, sealing, now, yes);
    const previous = fs.readFileSync(files()[0]!);
    const next = refresh();
    await store.saveRelay(next.both, next.secrets, sealing, now, yes);
    expect(files()).toHaveLength(1);
    const file = files()[0]!;
    fs.writeFileSync(file, previous);
    await expect(store.relayCredentials(next.both, sealing, yes)).rejects.toThrow("relay-credentials-unavailable");
    fs.unlinkSync(file);
    await expect(store.relayCredentials(next.both, sealing, yes)).rejects.toThrow();
    expect(store.list()).toEqual([next.both]);
  });

  it("does not overwrite a working carrier on bad metadata, wrong passes, unavailable sealing or a stale owner", async () => {
    const { file, store, sealing, files } = profile();
    const { ssh, both, secrets, refresh } = fixture();
    store.add(ssh);
    await store.saveRelay(both, secrets, sealing, now, yes);
    const before = fs.readFileSync(file);
    const next = refresh();
    await expect(store.saveRelay(next.both, secrets, sealing, now, yes)).rejects.toThrow();
    await expect(store.saveRelay(next.both, next.secrets, sealing, now, () => false)).rejects.toThrow();
    next.both.carriers.relay.certificate = fixture().both.carriers.relay.certificate;
    await expect(store.saveRelay(next.both, next.secrets, sealing, now, yes)).rejects.toThrow();
    sealing.setAvailable(false);
    await expect(store.saveRelay(both, secrets, sealing, now, yes)).rejects.toThrow();
    await expect(store.relayCredentials(both, sealing, yes)).rejects.toThrow();
    expect(fs.readFileSync(file)).toEqual(before);
    expect(files()).toHaveLength(1);
    sealing.setAvailable(true);
    sealing.rotate = true;
    const saved = fs.readFileSync(files()[0]!);
    expect(await store.relayCredentials(both, sealing, yes)).toEqual(secrets);
    expect(fs.readFileSync(files()[0]!)).not.toEqual(saved);
  });

  it("cannot publish passes or re-seal them after Forget", async () => {
    const { store, sealing, files } = profile();
    const { ssh, both, secrets, refresh } = fixture();
    store.add(ssh);
    await store.saveRelay(both, secrets, sealing, now, yes);
    sealing.rotate = true;
    const next = refresh();
    const loading = store.relayCredentials(both, sealing, yes);
    const writing = store.saveRelay(next.both, next.secrets, sealing, now, yes);
    store.forget(ssh.hostId);
    await expect(loading).rejects.toThrow();
    await expect(writing).rejects.toThrow();
    expect(store.list()).toEqual([]);
    expect(files()).toEqual([]);
  });
});

describe("recovery pass", () => {
  it("keeps one sealed recovery pass across welcomes, apart from the pair, and removes it with the Relay route or the pairing", async () => {
    const { files, store, sealing, file } = profile();
    const f = fixture();
    const { pairingAlias, hostId } = f.ssh;
    const book = new PassBook(generateDeviceKey().signer, f.both.carriers.relay!.roomId, 1);
    store.add(f.ssh);
    await store.saveRelay(f.both, f.secrets, sealing, now, yes);
    expect(await store.recoveryPass(f.both, sealing, now, yes)).toBeNull();
    const first = book.issue("recovery", now);
    await store.saveRecovery(f.both, first, sealing, now, yes);
    const sealed = files().filter(name => path.basename(name).startsWith("recovery-"));
    expect(sealed).toHaveLength(1);
    // One descriptor for both checks, so the mode and the contents are of the same file.
    const fd = fs.openSync(sealed[0]!, "r");
    try {
      expect(fs.fstatSync(fd).mode & 0o777).toBe(0o600);
      expect(fs.readFileSync(fd, "utf8")).not.toContain(first.signature);
    } finally { fs.closeSync(fd); }
    expect(await store.recoveryPass(f.both, sealing, now, yes)).toEqual(first);
    // The pair's own credentials read exactly as before, as an app that predates recovery passes reads them.
    expect(await store.relayCredentials(f.both, sealing, yes)).toEqual(f.secrets);

    // A welcome replaces the pair and keeps the recovery pass; a new pass replaces the old one.
    const next = f.refresh();
    await store.saveRelay(next.both, next.secrets, sealing, now, yes);
    expect(await store.recoveryPass(next.both, sealing, now, yes)).toEqual(first);
    const second = book.issue("recovery", now);
    await store.saveRecovery(next.both, second, sealing, now, yes);
    expect(await store.recoveryPass(next.both, sealing, now, yes)).toEqual(second);
    expect(files().filter(name => path.basename(name).startsWith("recovery-"))).toHaveLength(1);

    // Read as none once it ended, for a stale record, or when sealing is unavailable; never another room's or scope's.
    expect(await store.recoveryPass(next.both, sealing, second.exp, yes)).toBeNull();
    expect(await store.recoveryPass(f.both, sealing, now, yes)).toBeNull();
    expect(await store.recoveryPass(next.both, sealing, now, () => false)).toBeNull();
    sealing.setAvailable(false);
    expect(await store.recoveryPass(next.both, sealing, now, yes)).toBeNull();
    sealing.setAvailable(true);
    const elsewhere = new PassBook(generateDeviceKey().signer, randomToken(16), 1).issue("recovery", now);
    await expect(store.saveRecovery(next.both, elsewhere, sealing, now, yes)).rejects.toThrow();
    await expect(store.saveRecovery(next.both, book.issue("reentry", now), sealing, now, yes)).rejects.toThrow();
    await expect(store.saveRecovery(f.both, book.issue("recovery", now), sealing, now, yes)).rejects.toThrow("The pairing changed.");
    await expect(store.saveRecovery(next.both, book.issue("recovery", now), sealing, now, () => false)).rejects.toThrow();
    expect(await store.recoveryPass(next.both, sealing, now, yes)).toEqual(second);

    // Removing the Relay route removes it; so does forgetting the pairing.
    store.removeRelay(hostId, pairingAlias);
    expect(files()).toEqual([]);
    await store.saveRelay(next.both, next.secrets, sealing, now, yes);
    await store.saveRecovery(next.both, second, sealing, now, yes);
    expect(files()).toHaveLength(2);
    new PairedHostStore(file).forget(hostId);
    expect(files()).toEqual([]);
  });
});
