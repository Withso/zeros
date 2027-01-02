// The Local development fixture's SSH steps are its own: installed in the
// Local development launch, it never runs the system `ssh-keyscan` and never
// opens the owner's real identity file, and a step it does not provide is
// refused rather than handed the system's.

import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const system = vi.hoisted(() => ({ scans: [] as unknown[], reads: [] as string[], opened: [] as string[], launched: [] as string[] }));
vi.mock("../../../runtime-mode", () => ({ IS_LOCAL_DEVELOPMENT: true, IS_PACKAGED: false }));
vi.mock("../../events", () => ({ getMainWindow: () => native.window, IPC_EVENT_CHANNEL: "zeros:event" }));
vi.mock("../../../sidecar", () => ({ attachHandovers: () => ({ write: () => false, any: () => {} }) }));
vi.mock("../app", () => ({ getAppSetting: () => null, setAppSetting: () => {} }));
vi.mock("../auth-session", () => ({
  getSessionUserForMain: () => null,
  onMainAuthSessionChanged: () => {},
  onMainAuthSessionRetired: () => {},
  onMainAccountsLeft: () => {},
  getValidAccessTokenForMain: async () => null,
  onBeforeMainSignOut: () => {},
  onMainSignOutFailed: () => {},
}));
vi.mock("node:child_process", async importOriginal => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFile: (file: string, ...rest: unknown[]) => {
      system.launched.push(file);
      return (actual.execFile as (...args: unknown[]) => unknown)(file, ...rest);
    },
  };
});
vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: (file: string, ...rest: unknown[]) => {
      system.opened.push(String(file));
      return (actual.openSync as (...args: unknown[]) => number)(file, ...rest);
    },
  };
});
vi.mock("../../../remote-hosts/ssh-enrollment", async importOriginal => {
  const actual = await importOriginal<typeof import("../../../remote-hosts/ssh-enrollment")>();
  return {
    ...actual,
    systemSshHostScanner: () => async (target: { host: string; port: number }) => {
      system.scans.push(target);
      return { ok: false, reason: "scan-failed" } as const;
    },
    readSshIdentity: (file: string) => {
      system.reads.push(file);
      return actual.readSshIdentity(file);
    },
  };
});

const native = vi.hoisted(() => ({ window: null as null | { webContents: unknown } }));

import { installRemoteHostsLocalFixture, remoteHostsFeature, remoteHostsSshIdentity, remoteHostsSshScan } from "../remote-hosts";
import { sshKeyFingerprint } from "../../../remote-hosts/ssh-enrollment";
import { testHostKey } from "../../../remote-hosts/__tests__/ssh-keys";
import type { RemoteHostController } from "../../../remote-hosts/controller";
import { fakeEndings, fakeReconnects } from "../../../remote-hosts/__tests__/fake-host";

let nextId = 1;
function contents() {
  const emitter = new EventEmitter() as EventEmitter & {
    id: number; mainFrame: object; sent: unknown[]; isDestroyed(): boolean; send(channel: string, payload: unknown): void;
  };
  emitter.id = nextId++;
  emitter.mainFrame = {};
  emitter.sent = [];
  emitter.isDestroyed = () => false;
  emitter.send = (_channel, payload) => void emitter.sent.push(payload);
  return emitter;
}
const from = (sender: ReturnType<typeof contents>) => ({ sender, senderFrame: sender.mainFrame }) as never;

const controller = {
  paired: () => [], repositoryLabels: () => ({}), pendingPairings: () => [], shutdown: () => {},
  noAccess: fakeReconnects(), addedAgain: fakeReconnects(), takenOff: fakeReconnects(), endings: fakeEndings(), reconnects: fakeReconnects(),
} as unknown as RemoteHostController;
const fixture = { identity: { account: "local", session: "local" }, authorizer: { entitled: () => true }, controller: () => controller };

let app: ReturnType<typeof contents>;
let dir: string;
let identityFile: string;
const ownerKey = testHostKey();
beforeEach(() => {
  app = contents();
  native.window = { webContents: app };
  system.scans = [];
  system.reads = [];
  system.opened = [];
  system.launched = [];
  // The owner's real identity file: the fixture must never open it.
  dir = mkdtempSync(path.join(tmpdir(), "zeros-fixture-identity-"));
  identityFile = path.join(dir, "zeros_controller.pub");
  writeFileSync(identityFile, `${ownerKey.algorithm} ${ownerKey.key} owner@studio\n`);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("remote_hosts_* Local development fixture", () => {
  it("uses the fixture's own scanner and identity reader, never the system's", async () => {
    const fixtureKey = testHostKey();
    const view = { ...fixtureKey, fingerprint: sshKeyFingerprint(fixtureKey.key) };
    const asked = { scans: 0, reads: [] as string[] };
    installRemoteHostsLocalFixture({
      ...fixture,
      scanSshHost: async () => {
        asked.scans += 1;
        return { ok: true, keys: [view] };
      },
      readSshIdentity: file => {
        asked.reads.push(file);
        return { ok: true, identity: view };
      },
    });
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    expect(await remoteHostsSshScan({ host: "studio.local", port: 22 }, from(app))).toEqual({ ok: true, result: { keys: [view] } });
    expect(await remoteHostsSshIdentity({ identityFile }, from(app))).toEqual({ ok: true, result: view });
    expect(asked).toEqual({ scans: 1, reads: [identityFile] });
    expect(system).toEqual({ scans: [], reads: [], opened: [], launched: [] });
  });

  it("refuses the SSH steps a fixture does not provide, without running the system's", async () => {
    installRemoteHostsLocalFixture(fixture);
    expect(await remoteHostsFeature({ enabled: true }, from(app))).toEqual({ enabled: true });
    expect(await remoteHostsSshScan({ host: "studio.local", port: 22 }, from(app))).toEqual({ ok: false, reason: "not-available" });
    expect(await remoteHostsSshIdentity({ identityFile }, from(app))).toEqual({ ok: false, reason: "not-available" });
    expect(system.opened.filter(file => file === identityFile)).toEqual([]);
    expect(system).toEqual({ scans: [], reads: [], opened: [], launched: [] });
  });
});
