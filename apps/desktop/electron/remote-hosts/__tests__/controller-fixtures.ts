// Fixtures for controller tests: a fixture sealing in place of safeStorage,
// a carrier that reaches a test harness's controller socket directly (the
// SSH leg is covered by the carrier and journey tests), and helpers that pair
// a controller with the owner approving on the harness.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { Duplex } from "node:stream";
import type { RemoteGrant } from "@zeros/protocol/remote-host";
import type { RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import { startHarness, settle, tempDir, type Harness } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { RemoteHostController, type OpenCarrier } from "../controller";
import { controllerProfile, loadControllerDeviceKey, type ControllerProfile, type DeviceKeySealing } from "../controller-identity";
import { PairedHostStore } from "../paired-hosts";
import { readSshHostPin, type SshCarrierEvidence, type SshHostPin } from "../ssh-carrier";

/** AES-GCM under a key held in memory: a stand-in for the Keychain. One instance is one Mac's keychain. */
export function fixtureSealing(options: { available?: boolean } = {}): DeviceKeySealing & { available(): Promise<boolean>; setAvailable(value: boolean): void; seals: number } {
  const key = randomBytes(32);
  let available = options.available ?? true;
  const sealing = {
    seals: 0,
    setAvailable(value: boolean) {
      available = value;
    },
    async available() {
      return available;
    },
    async seal(plainText: string) {
      if (!available) throw new Error("sealing unavailable");
      sealing.seals += 1;
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },
    async unseal(sealed: Buffer) {
      if (!available) throw new Error("sealing unavailable");
      const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
      decipher.setAuthTag(sealed.subarray(12, 28));
      return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString("utf8");
    },
  };
  return sealing;
}

export const SSH_PIN: SshHostPin = { algorithm: "ssh-ed25519", key: "AAAAC3NzaC1lZDI1NTE5AAAAIGq9QfJcI0yRk0Tqv1xYz3lmyQbH8C9p7bZ0QfY0aB1c" };
export const SSH = { user: "owner", host: "studio.local", port: 22, identityFile: "/Users/owner/.ssh/zeros_controller_ed25519.pub" };

/** Drops the next frame written while armed: a send that never reaches the host. */
export interface DropGate { dropNext: boolean }

function droppingStream(socket: net.Socket, gate: DropGate): Duplex {
  const duplex = new Duplex({
    write(chunk, _encoding, callback) {
      if (gate.dropNext) {
        gate.dropNext = false;
        callback();
        return;
      }
      socket.write(chunk, callback);
    },
    read() {},
    final(callback) {
      socket.end();
      callback();
    },
    destroy(error, callback) {
      socket.destroy();
      callback(error);
    },
  });
  socket.on("data", chunk => duplex.push(chunk));
  socket.on("end", () => duplex.push(null));
  socket.on("close", () => duplex.destroy());
  socket.on("error", () => undefined);
  return duplex;
}

/**
 * A carrier straight to a harness's controller socket. It checks the pin
 * file the way the SSH carrier does and reports the run's pin; its end is an
 * ordinary `ended`.
 */
export function socketCarrier(socketPath: () => string, gate: DropGate = { dropNext: false }): OpenCarrier & { opened: number } {
  const open = ((target) => {
    open.opened += 1;
    const reading = readSshHostPin(target.pinDirectory, target.hostKeyAlias);
    if (reading.kind === "none") return { ok: false, evidence: { kind: "ssh-host-key-unpinned" } };
    if (reading.kind === "unverifiable") return { ok: false, evidence: { kind: "ssh-host-key-pin-unverifiable" } };
    const socket = net.createConnection(socketPath());
    const ended = new Promise<SshCarrierEvidence>(resolve => socket.once("close", () => resolve({ kind: "ended", code: 0, signal: null })));
    const stream = droppingStream(socket, gate);
    return { ok: true, connection: { stream, ended, close: () => socket.end(), pin: reading.pin } };
  }) as OpenCarrier & { opened: number };
  open.opened = 0;
  return open;
}

/** Counts signatures, to prove nothing was signed for a host that failed its pin. */
export function countingSigner(signer: RemoteDeviceSigner): RemoteDeviceSigner & { signatures: number } {
  const counted = {
    publicKey: signer.publicKey,
    signatures: 0,
    sign(message: Uint8Array) {
      counted.signatures += 1;
      return signer.sign(message);
    },
  };
  return counted;
}

export interface TestController {
  dir: string;
  profile: ControllerProfile;
  store: PairedHostStore;
  signer: RemoteDeviceSigner & { signatures: number };
  controller: RemoteHostController;
}

/** A controller with its own profile folder and sealed device key. */
export async function testController(open: OpenCarrier, options: { dir?: string; sealing?: DeviceKeySealing; timeoutMs?: number; now?: () => number } = {}): Promise<TestController> {
  const dir = options.dir ?? tempDir("zrc-");
  const profile = controllerProfile(dir);
  const store = new PairedHostStore(profile.hosts);
  const signer = countingSigner(await loadControllerDeviceKey(profile, options.sealing ?? fixtureSealing()));
  const controller = new RemoteHostController({
    profile, store, signer, open, timeoutMs: options.timeoutMs ?? 5_000, ...(options.now ? { now: options.now } : {}),
  });
  return { dir, profile, store, signer, controller };
}

/** Pairs, with the owner approving these repositories on the host once the controller confirmed the code. */
export async function pairWithHarness(h: Harness, c: TestController, repositories: RemoteGrant["repositories"], expiresAt?: number) {
  let shown: string | null = null;
  const pairing = c.controller.pair({
    ssh: SSH, sshPin: SSH_PIN, controllerName: "Studio Mac",
    confirmCode: async view => {
      shown = view.code;
      return true;
    },
  });
  for (let i = 0; i < 400; i += 1) {
    const pending = h.pairings!.pending()[0];
    if (pending?.state === "confirmed") {
      if (pending.comparisonCode !== shown) throw new Error("The codes differ.");
      const approved = h.pairings!.approve(pending.pairingId, { repositories, ...(expiresAt === undefined ? {} : { expiresAt }) });
      if (!approved.ok) throw new Error(approved.reason);
      break;
    }
    await settle(10);
  }
  const outcome = await pairing;
  if (!outcome.ok) throw new Error(`pairing failed: ${outcome.reason}`);
  return outcome.host;
}

/** Stops a harness and starts it again on the same folder: a new boot, with the given host key. */
export async function restartHarness(h: Harness, signer: RemoteDeviceSigner | undefined = h.hostSigner ?? undefined): Promise<Harness> {
  await h.transport.stop();
  h.pairings?.close();
  h.db.close();
  return startHarness(h.dir, { clock: h.clock, port: h.port, device: { ...(signer ? { signer } : {}) } });
}

/** Every file in a folder, recursively, as text. */
export function profileText(dir: string): string {
  const out: string[] = [];
  const walk = (folder: string) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(fs.readFileSync(full, "latin1"));
    }
  };
  walk(dir);
  return out.join("\n");
}
