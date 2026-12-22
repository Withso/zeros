import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RemoteHostController } from "../controller";
import { remoteHostRefused } from "../connection-state";
import { OverdueList, ReconnectList } from "../reconnect-list";
import { RemoteHostsService, type RemoteHostsCaller } from "../service";
import { fakePairedHost, fakeOverdue, fakeReconnects } from "./fake-host";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const alias = (n: number) => `zeros-${id(n)}`;

describe("the list on disk", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "zeros-reconnect-")); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("keeps a pairing until it is taken off, and drops one that is gone", () => {
    const list = new ReconnectList(root);
    expect(list.aliases()).toEqual([]);
    list.set(alias(1), true, [alias(1), alias(2)]);
    list.set(alias(2), true, [alias(1), alias(2)]);
    expect(new ReconnectList(root).aliases()).toEqual([alias(1), alias(2)]);
    list.set(alias(3), true, [alias(2), alias(3)]);
    expect(list.aliases()).toEqual([alias(2), alias(3)]);
    list.set(alias(2), false, [alias(2), alias(3)]);
    expect(new ReconnectList(root).aliases()).toEqual([alias(3)]);
  });

  it("names nothing when it can't be read, and a Disconnect still replaces it", () => {
    writeFileSync(path.join(root, "reconnect.json"), JSON.stringify(["studio.local"]), { mode: 0o600 });
    const list = new ReconnectList(root);
    expect(list.aliases()).toEqual([]);
    list.set(alias(1), false, [alias(1)]);
    list.set(alias(1), true, [alias(1)]);
    expect(list.aliases()).toEqual([alias(1)]);
  });
});

describe("the computers that have to answer first", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "zeros-overdue-")); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("are remembered until each answers", () => {
    const list = new OverdueList(root), paired = [alias(1), alias(2)];
    expect(list.has(alias(1))).toBe(false);
    list.set(alias(1), true, paired);
    const again = new OverdueList(root);
    expect([again.has(alias(1)), again.has(alias(2))]).toEqual([true, false]);
    again.set(alias(1), false, paired);
    expect(new OverdueList(root).has(alias(1))).toBe(false);
  });

  it("are all of them when the list can't be read, each until it answers", () => {
    writeFileSync(path.join(root, "overdue.json"), "[", { mode: 0o600 });
    const list = new OverdueList(root), paired = [alias(1), alias(2)];
    expect([list.has(alias(1)), list.has(alias(2))]).toEqual([true, true]);
    list.set(alias(1), false, paired);
    for (const each of [list, new OverdueList(root)]) expect([each.has(alias(1)), each.has(alias(2))]).toEqual([false, true]);
  });

  it("stay closed in this window also when the list can't be written", () => {
    const list = new OverdueList(path.join(root, "gone"));
    expect(() => list.set(alias(1), true, [alias(1)])).toThrow();
    expect(list.has(alias(1))).toBe(true);
  });
});

it("tells a refusal from a computer that can't answer yet", () => {
  for (const state of ["access-revoked", "access-expired", "device-key-changed", "ssh-key-changed", "verify-ssh-key", "ssh-access-denied"] as const)
    expect(remoteHostRefused({ state }), state).toBe(true);
  for (const cause of ["not-a-member", "update-required"]) expect(remoteHostRefused({ state: "unreachable", cause }), cause).toBe(true);
  for (const cause of ["device-not-listed", "directory-required", "directory-expired", "disconnected"])
    expect(remoteHostRefused({ state: "unreachable", cause }), cause).toBe(false);
  for (const state of ["unreachable", "host-not-running", "relay-allowance-used", "permissions-changed"] as const)
    expect(remoteHostRefused({ state }), state).toBe(false);
});

describe("several computers", () => {
  const OWNER: RemoteHostsCaller = { contents: 1, document: 0, appWindow: true };
  const USER = { account: "account-a", session: "session-1" };
  /** `count` computers, all left connected. Each try waits until the test ends it. */
  function several(count: number) {
    const tries: { hostId: string; fail(): void }[] = [];
    const hosts = Array.from({ length: count }, (_, n) => ({ ...fakePairedHost(id(n + 1), { web: ["read"] }), pairingAlias: alias(n + 1) }));
    const controller = {
      paired: () => hosts, repositoryLabels: () => ({}), status: () => ({ paired: true, connected: false, reading: null }),
      reconnects: fakeReconnects(...hosts.map(host => host.pairingAlias)), overdue: fakeOverdue(),
      connect: (hostId: string) => new Promise(resolve => {
        tries.push({ hostId, fail: () => resolve({ ok: false, reading: { state: "unreachable" } }) });
      }),
      disconnect: () => {}, requireSnapshot: () => {}, shutdown: () => {},
    } as unknown as RemoteHostController;
    const allowed = { yes: true, known: true };
    const service = new RemoteHostsService({
      controller: () => controller, identity: () => USER, emit: () => {},
      authorizer: { entitled: () => allowed.yes, decided: () => allowed.known },
    });
    return { service, tries, allowed, tried: () => tries.map(entry => Number(entry.hostId.slice(-2))) };
  }
  const turn = () => new Promise(resolve => setImmediate(resolve));

  it("tries each once, three at a time", async () => {
    const { service, tries, tried } = several(5);
    service.setEnabled(OWNER, true);
    await turn();
    expect(tried()).toEqual([1, 2, 3]);
    tries[1]!.fail();
    await turn();
    expect(tried()).toEqual([1, 2, 3, 4]);
    // One told to stop before its turn is passed over.
    expect(service.disconnect(OWNER, id(5))).toEqual({ ok: true });
    for (const entry of [...tries]) entry.fail();
    await turn();
    expect(tried()).toEqual([1, 2, 3, 4]);
  });

  it("starts none after the feature went off, and tries again one the role's revalidation cut short", async () => {
    const { service, tries, tried } = several(4);
    service.setEnabled(OWNER, true);
    await turn();
    const token = service.suspend()!;
    tries[0]!.fail();
    await turn();
    expect(tried()).toEqual([1, 2, 3]);
    service.resume(token);
    await turn();
    expect(tried()).toEqual([1, 2, 3, 1]);
    service.setEnabled(OWNER, false);
    for (const entry of [...tries]) entry.fail();
    await turn();
    expect(tried()).toEqual([1, 2, 3, 1]);
  });

  it("waits for the person's role to be known", async () => {
    const { service, tried, allowed } = several(1);
    Object.assign(allowed, { yes: false, known: false });
    expect(service.setEnabled(OWNER, true)).toMatchObject({ enabled: false });
    await turn();
    expect(tried()).toEqual([]);
    Object.assign(allowed, { yes: true, known: true });
    service.setEnabled(OWNER, true);
    await turn();
    expect(tried()).toEqual([1]);
  });
});
