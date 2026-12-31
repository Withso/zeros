// Fixtures for controller tests: a fixture sealing in place of safeStorage,
// a carrier that reaches a test harness's controller socket directly (the
// SSH leg is covered by the carrier and journey tests), and helpers that pair
// a controller with the owner approving on the harness.

import { createWorkspaceStorage } from "../workspace-storage";
import { clearPromptFiles, createPromptFiles } from "../prompt-files";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { Duplex } from "node:stream";
import type { RemoteGrant } from "@zeros/protocol/remote-host";
import type { RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import { startHarness, settle, tempDir, type Harness } from "../../../src/engine/transport/__tests__/remote-host-fixtures";
import { HostReceiptLedger } from "../../../src/engine/host/receipt-ledger";
import { encodeRemoteFrame, RemoteFrameDecoder } from "../../../src/engine/transport/remote-frames";
import { RemoteHostController, type AdmittedChannel, type OpenCarrier, type RemoteHostSession } from "../controller";
import { accountControllerProfile, controllerProfile, sealedPairingKeys, type ControllerProfile, type DeviceKeySealing, type PairingKeys } from "../controller-identity";
import { PairedHostStore } from "../paired-hosts";
import { UncertainSendStore } from "../uncertain-sends";
import { readSshHostPin, type SshCarrierEvidence, type SshHostPin } from "../ssh-carrier";
import { testHostKey } from "./ssh-keys";

/** AES-GCM under a key held in memory: a stand-in for the Keychain. One instance is one Mac's keychain. */
export function fixtureSealing(options: { available?: boolean } = {}): DeviceKeySealing & {
  available(): Promise<boolean>; setAvailable(value: boolean): void; seals: number;
  /** Set: every unseal asks for the record to be sealed again, as after an OS key rotation. */
  rotate: boolean;
} {
  const key = randomBytes(32);
  let available = options.available ?? true;
  const sealing = {
    seals: 0,
    rotate: false,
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
      return { plainText: Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]).toString("utf8"), shouldReEncrypt: sealing.rotate };
    },
  };
  return sealing;
}

export const SSH_PIN: SshHostPin = testHostKey();
export const SSH = { user: "owner", host: "studio.local", port: 22, identityFile: "/Users/owner/.ssh/zeros_controller_ed25519.pub" };

/** Drops the next frame written while armed: a send that never reaches the host. */
export interface DropGate { dropNext: boolean }

type Frame = Record<string, unknown>;

/** How a carrier passes the host's frames to the controller, to reproduce how a byte stream may split or join them. */
export interface CarrierScript {
  /** Each frame from the host: forward it, hold it (and everything after it) until release(), or replace it. */
  inbound?(frame: Frame): "pass" | "hold" | Frame[];
  /** Each frame the controller sends; a frame returned is sent in its place. */
  outbound?(frame: Frame): void | Frame;
  /** Forwarded bytes are delivered one byte per chunk. */
  bytewise?: boolean;
}

function scriptedStream(socket: net.Socket, gate: DropGate, script: CarrierScript, releases: Set<() => void>): Duplex {
  const fromHost = new RemoteFrameDecoder();
  const fromController = new RemoteFrameDecoder();
  const held: Buffer[] = [];
  const push = (bytes: Buffer) => {
    if (!script.bytewise) {
      duplex.push(bytes);
      return;
    }
    for (const byte of bytes) duplex.push(Buffer.from([byte]));
  };
  const release = () => {
    if (!held.length) return;
    // Everything held arrives in one chunk.
    push(Buffer.concat(held.splice(0)));
  };
  const duplex: Duplex = new Duplex({
    write(chunk: Buffer, _encoding, callback) {
      let bytes = chunk;
      if (script.outbound) {
        let replaced = false;
        const frames = fromController.push(chunk).map(frame => {
          const replacement = script.outbound!(frame as Frame);
          if (!replacement) return frame;
          replaced = true;
          return replacement;
        });
        if (replaced) bytes = Buffer.concat(frames.map(frame => encodeRemoteFrame(frame)));
      }
      if (gate.dropNext) {
        gate.dropNext = false;
        callback();
        return;
      }
      socket.write(bytes, callback);
    },
    read() {},
    final(callback) {
      socket.end();
      callback();
    },
    destroy(error, callback) {
      releases.delete(release);
      socket.destroy();
      callback(error);
    },
  });
  releases.add(release);
  socket.on("data", (chunk: Buffer) => {
    if (!script.inbound && !script.bytewise) {
      duplex.push(chunk);
      return;
    }
    const out: Buffer[] = [];
    for (const frame of fromHost.push(chunk)) {
      const decision = script.inbound?.(frame as Frame) ?? "pass";
      const frames = decision === "pass" || decision === "hold" ? [frame] : decision;
      const bytes = frames.map(item => encodeRemoteFrame(item));
      if (decision === "hold" || held.length) held.push(...bytes);
      else out.push(...bytes);
    }
    if (out.length) push(Buffer.concat(out));
  });
  socket.on("end", () => {
    release();
    duplex.push(null);
  });
  socket.on("close", () => duplex.destroy());
  socket.on("error", () => undefined);
  return duplex;
}

export type TestCarrier = OpenCarrier & {
  /** Calls to open. */
  opened: number;
  /** Runs that actually reached a host: what an ssh launch would be. */
  launched: number;
  /** Per pairing alias, which host socket it reaches; others reach the default. */
  routes: Map<string, string>;
  /** Delivers every held frame, in one chunk. */
  release(): void;
  /** Cuts every open connection. */
  drop(): void;
};

/**
 * A carrier straight to a harness's controller socket. It checks the pin
 * file and the confirmed key the way the SSH carrier does and reports the
 * run's pin; its end is an ordinary `ended`.
 */
export function socketCarrier(socketPath: () => string, gate: DropGate = { dropNext: false }, script: CarrierScript = {}): TestCarrier {
  const releases = new Set<() => void>(), sockets = new Set<net.Socket>();
  const open = ((target) => {
    open.opened += 1;
    const reading = readSshHostPin(target.pinDirectory, target.hostKeyAlias);
    if (reading.kind === "none") return { ok: false, evidence: { kind: "ssh-host-key-unpinned" } };
    if (reading.kind === "unverifiable") return { ok: false, evidence: { kind: "ssh-host-key-pin-unverifiable" } };
    if (reading.pin.algorithm !== target.expectedPin.algorithm || reading.pin.key !== target.expectedPin.key)
      return { ok: false, evidence: { kind: "ssh-host-key-pin-mismatch" } };
    open.launched += 1;
    const socket = net.createConnection(open.routes.get(target.hostKeyAlias) ?? socketPath());
    sockets.add(socket.once("close", () => sockets.delete(socket)));
    const ended = new Promise<SshCarrierEvidence>(resolve => socket.once("close", () => resolve({ kind: "ended", code: 0, signal: null })));
    const stream = scriptedStream(socket, gate, script, releases);
    return { ok: true, connection: { stream, ended, close: () => socket.end(), pin: reading.pin } };
  }) as TestCarrier;
  open.opened = 0;
  open.launched = 0;
  open.routes = new Map();
  open.release = () => {
    for (const release of [...releases]) release();
  };
  open.drop = () => { for (const socket of sockets) socket.destroy(); };
  return open;
}

/** Counts signatures by every pairing key, to prove nothing was signed for a host that failed its pin. */
export function countingKeys(keys: PairingKeys): PairingKeys & { signatures: number } {
  const counted = {
    signatures: 0,
    forget: (alias: string) => keys.forget(alias),
    create: async (alias: string) => wrap(await keys.create(alias)),
    load: async (alias: string) => wrap(await keys.load(alias)),
  };
  const wrap = (signer: RemoteDeviceSigner): RemoteDeviceSigner => ({
    publicKey: signer.publicKey,
    sign(message: Uint8Array) {
      counted.signatures += 1;
      return signer.sign(message);
    },
  });
  return counted;
}

export interface TestController {
  dir: string;
  profile: ControllerProfile;
  store: PairedHostStore;
  sealing: DeviceKeySealing;
  keys: PairingKeys & { signatures: number };
  notices: UncertainSendStore;
  controller: RemoteHostController;
}

/** A controller with its own profile folder; each pairing gets its own sealed device key. */
/** The way to a host on this computer. */
function socketChannel(socketPath: string): AdmittedChannel {
  const socket = net.createConnection(socketPath);
  socket.on("error", () => {});
  return {
    ended: new Promise(resolve => socket.once("close", () => resolve({ kind: "ended", code: 0, signal: null }))),
    listen(receive) { socket.on("data", receive); },
    send(bytes) { socket.write(bytes); },
    close() { socket.end(); },
  };
}

export async function testController(
  open: OpenCarrier, options: { dir?: string; account?: string; sealing?: DeviceKeySealing; timeoutMs?: number; now?: () => number; localSocket?: () => string } = {},
): Promise<TestController> {
  const dir = options.dir ?? tempDir("zrc-");
  const profile = options.account === undefined ? controllerProfile(dir) : accountControllerProfile(dir, options.account);
  const store = new PairedHostStore(profile.hosts);
  const sealing = options.sealing ?? fixtureSealing();
  const keys = countingKeys(sealedPairingKeys(profile, sealing));
  const notices = new UncertainSendStore(profile.uncertain, sealing);
  const controller = new RemoteHostController({
    ...(options.account ? { account: options.account } : {}),
    promptQueue: () => createWorkspaceStorage(profile.root, sealing).queue,
    historyCache: () => createWorkspaceStorage(profile.root, sealing, options.now).cache,
    workspaceNames: () => createWorkspaceStorage(profile.root, sealing, options.now).names,
    promptFiles: () => createPromptFiles(profile.root, sealing),
    clearHistory: hostId => createWorkspaceStorage(profile.root, sealing).forgetHost({ accountId: options.account ?? "", hostId }),
    clearFiles: hostId => clearPromptFiles(profile.root, hostId),
    profile, store, keys, notices, open, timeoutMs: options.timeoutMs ?? 5_000, ...(options.now ? { now: options.now } : {}),
    ...(options.localSocket ? { openLocal: () => socketChannel(options.localSocket!()) } : {}),
  });
  await controller.restoreUncertain();
  return { dir, profile, store, sealing, keys, notices, controller };
}

/** For the one answer a test loses. Connecting and every other step keep the normal limit, however slow the machine is. */
export async function waitingOnly<T>(session: RemoteHostSession, timeoutMs: number, work: () => Promise<T>): Promise<T> {
  const { options } = session as unknown as { options: { timeoutMs: number } }, normal = options.timeoutMs, prove = session.prove.bind(session);
  options.timeoutMs = timeoutMs;
  // After a lost answer the session asks whether the computer is still there. That has the normal limit too.
  session.prove = () => { options.timeoutMs = normal; return prove(); };
  try { return await work(); } finally { options.timeoutMs = normal; session.prove = prove; }
}

/** Pairs, with the owner approving these repositories on the host once the controller confirmed the code. */
export async function pairWithHarness(h: Harness, c: TestController, repositories: RemoteGrant["repositories"], expiresAt?: number, localProfile?: string, organizationMachine?: string) {
  let shown: string | null = null;
  const pairing = c.controller.pair({
    ...(localProfile ? { carrier: "local", profileId: localProfile } : { ssh: SSH, sshPin: SSH_PIN }), controllerName: "Studio Mac",
    confirmCode: async view => {
      shown = view.code;
      return true;
    },
  });
  for (let i = 0; i < 400; i += 1) {
    const pending = h.pairings!.pending()[0];
    if (pending?.state === "confirmed") {
      if (pending.comparisonCode !== shown) throw new Error("The codes differ.");
      const approved = h.pairings!.approve(pending.pairingId, { repositories, ...(expiresAt === undefined ? {} : { expiresAt }), ...(organizationMachine && { organizationMachine }) });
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

/** Every regular file in a folder, recursively, as text: each opened once without following a link and read through that descriptor. */
export function profileText(dir: string): string {
  const out: string[] = [];
  const walk = (folder: string) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      const fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        if (fs.fstatSync(fd).isFile()) out.push(fs.readFileSync(fd, "latin1"));
      } finally {
        fs.closeSync(fd);
      }
    }
  };
  walk(dir);
  return out.join("\n");
}

/** The host's receipt of one operation, as its ledger holds it now. */
export function hostReceipt(h: Harness, operationId: string) {
  return new HostReceiptLedger(h.db, h.bootId).get(operationId);
}
