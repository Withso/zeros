import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteHostController } from "../controller";
import { remoteHostRefused } from "../connection-state";
import { ListedPairings, OverdueList, ReconnectList } from "../reconnect-list";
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

describe("the pairings Zeros has named", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "zeros-listed-")); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("are registered under one sign-in, and stay named under the next", () => {
    const list = new ListedPairings(root), paired = [alias(1), alias(2)];
    list.add(alias(1), paired);
    expect(list.registered("first", alias(1))).toBe(false);
    for (const n of [1, 2]) list.register("first", alias(n), paired);
    const again = new ListedPairings(root);
    expect([again.registered("first", alias(1)), again.registered("first", alias(2)), again.registered("second", alias(1))]).toEqual([true, true, false]);
    again.register("second", alias(2), paired);
    expect([list.registered("second", alias(2)), list.registered("second", alias(1)), list.registered("first", alias(1)), list.has(alias(1))]).toEqual([true, false, false, true]);
    writeFileSync(path.join(root, "registered.json"), "[", { mode: 0o600 });
    expect(list.registered("second", alias(2))).toBe(false);
  });
});

describe("the computers that have to answer first", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "zeros-overdue-")); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("writes a countdown with millisecond differences once and keeps it apart from another pairing and another account", () => {
    const list = new OverdueList(root), until = 1_800_000_000_000;
    list.answered(alias(1), until);
    const file = path.join(root, "host-limits.json");
    utimesSync(file, 1, 1);
    for (let i = 1; i < 100; i++) list.answered(alias(1), until + i * 3);
    expect(list.until(alias(1))).toBe(until + 297);
    expect(statSync(file).mtimeMs).toBe(1_000);
    const restarted = new OverdueList(root);
    expect(restarted.until(alias(1))).toBe(until);
    expect(restarted.until(alias(2))).toBeUndefined();
    expect(new OverdueList(mkdtempSync(path.join(root, "account-"))).until(alias(1))).toBeUndefined();
  });

  it("measures an extension or a shorter deadline from the last write", () => {
    const list = new OverdueList(root), key = alias(1), first = 1_800_000_000_000;
    const saved = () => new OverdueList(root).until(key);
    list.answered(key, first);
    list.answered(key, first + 299_999);
    expect([list.until(key), saved()]).toEqual([first + 299_999, first]);
    const later = first + 300_000;
    list.answered(key, later);
    expect(saved()).toBe(later);
    list.answered(key, later - 10_000);
    expect([list.until(key), saved()]).toEqual([later - 10_000, later]);
    list.answered(key, later - 10_001);
    expect(saved()).toBe(later - 10_001);
    list.answered(key, undefined);
    expect(saved()).toBeUndefined();
  });

  it("tries a failed deadline write again on the next answer", () => {
    const list = new OverdueList(root), key = alias(1), until = 1_800_000_000_000;
    const file = path.join(root, "host-limits.json");
    mkdirSync(file);
    list.answered(key, until);
    expect(list.until(key)).toBe(until);
    rmSync(file, { recursive: true });
    expect(new OverdueList(root).until(key)).toBeUndefined();
    list.answered(key, until);
    expect(new OverdueList(root).until(key)).toBe(until);
  });

  it("keeps the other deadlines when one entry is damaged", () => {
    writeFileSync(path.join(root, "host-limits.json"), JSON.stringify([[alias(1), "yesterday"], [alias(2), 1234]]), { mode: 0o600 });
    const list = new OverdueList(root);
    expect(list.until(alias(1))).toBeUndefined();
    expect(list.until(alias(2))).toBe(1234);
  });

  it("leaves unrelated refusals alone when the account's saved limits go", () => {
    const list = new OverdueList(root), paired = [alias(1), alias(2)];
    list.answered(alias(1), 1234);
    for (const key of paired) list.set(key, true, paired);
    OverdueList.forgetLimits(root);
    const restarted = new OverdueList(root);
    expect(paired.map(key => restarted.has(key))).toEqual([false, true]);
  });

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
    const tries: { hostId: string; at: number; fail(reading?: object): void; succeed(): (reading?: object) => void }[] = [];
    const readings = new Map<string, object>();
    const hosts = Array.from({ length: count }, (_, n) => ({ ...fakePairedHost(id(n + 1), { web: ["read"] }), pairingAlias: alias(n + 1) }));
    const controller = {
      paired: () => hosts, repositoryLabels: () => ({}), status: (hostId: string) => ({ paired: true, connected: false, reading: readings.get(hostId) ?? null }),
      noAccess: fakeReconnects(), takenOff: fakeReconnects(), addedAgain: fakeReconnects(), reconnects: fakeReconnects(...hosts.map(host => host.pairingAlias)), overdue: fakeOverdue(),
      connect: (hostId: string) => new Promise(resolve => {
        const end = (reading: object) => { readings.set(hostId, reading); return reading; };
        tries.push({
          hostId, at: Date.now(), fail: (reading = { state: "unreachable" }) => resolve({ ok: false, reading: end(reading) }),
          succeed() {
            let drop!: (reading?: object) => void;
            const session = { closed: false, enrolled: true, ended: new Promise(done => { drop = (reading = { state: "unreachable" }) => { session.closed = true; done(end(reading)); }; }), close() {}, watch() {},
              read: async () => ({ ok: false, reason: "not-connected" }) };
            readings.delete(hostId);
            resolve({ ok: true, session });
            return drop;
          },
        });
      }),
      disconnect: () => {}, requireSnapshot: () => {}, shutdown: () => {},
    } as unknown as RemoteHostController;
    const allowed = { yes: true, known: true };
    const service = new RemoteHostsService({
      controller: () => controller, identity: () => USER, emit: () => {},
      authorizer: { entitled: () => allowed.yes, decided: () => allowed.known },
    });
    return { service, tries, hosts, allowed, tried: () => tries.map(entry => Number(entry.hostId.slice(-2))) };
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

  describe("one the person left connected", () => {
    const MINUTE = 60_000, start = Date.UTC(2026, 11, 22, 12);
    beforeEach(() => { vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: start }); });
    afterEach(() => { vi.useRealTimers(); });
    const after = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await turn(); };
    /** One computer, connected for a while. */
    async function left() {
      const world = several(1);
      world.service.setEnabled(OWNER, true);
      await turn();
      const drop = world.tries[0]!.succeed();
      await after(5 * MINUTE);
      return { ...world, drop };
    }
    /** How long until the next try, in seconds. Null: none within the hour. */
    const next = async ({ tries }: Pick<ReturnType<typeof several>, "tries">) => {
      const before = tries.length, from = Date.now();
      await turn();
      for (let waited = 0; tries.length === before && waited < 60 * MINUTE; waited += 1_000) await after(1_000);
      return tries.length === before ? null : (tries.at(-1)!.at - from) / 1_000;
    };

    it("comes back at once after a drop, then waits longer each time and never gives up", async () => {
      const world = await left(), { service, tries } = world, waits: (number | null)[] = [];
      world.drop();
      for (let n = 0; n < 12; n++) {
        waits.push(await next(world));
        tries.at(-1)!.fail();
      }
      expect(waits).toEqual([0, 2, 10, 30, 120, 120, 120, 120, 120, 600, 600, 600]);
      await turn();
      const before = tries.length;
      // This Mac woke, was unlocked or has its network back.
      service.reconnect();
      await turn();
      expect(tries).toHaveLength(before + 1);
    });

    /** Every wait of the first ten minutes, each try unanswered. */
    async function long(world: Awaited<ReturnType<typeof left>>, tries = 9) {
      world.drop();
      for (let n = 0; n < tries; n++) { await next(world); world.tries.at(-1)!.fail(); }
      await turn();
    }

    it("is tried every minute while its work is on screen, and every ten once nobody looks", async () => {
      const world = await left(), { service, tries } = world, waits: (number | null)[] = [];
      service.watch(OWNER, [id(1)]);
      world.drop();
      for (let n = 0; n < 40; n++) { waits.push(await next(world)); tries.at(-1)!.fail(); }
      expect(waits.slice(0, 5)).toEqual([0, 2, 10, 30, 60]);
      expect(new Set(waits.slice(5))).toEqual(new Set([60]));
      await turn();
      service.watch(OWNER, []);
      expect([await next(world), tries.at(-1)!.fail(), await next(world)]).toEqual([60, undefined, 600]);
    });

    it("is tried every minute while Zeros has paused connections, on screen or not, and as before after that", async () => {
      const world = await left(), { tries } = world, waits: (number | null)[] = [];
      world.drop();
      for (let n = 0; n < 20; n++) { waits.push(await next(world)); tries.at(-1)!.fail({ state: "unreachable", cause: "remote-access-paused" }); }
      expect(waits).toEqual([0, 2, 10, 30, ...Array<number>(16).fill(60)]);
      expect([await next(world), tries.at(-1)!.fail(), await next(world)]).toEqual([60, undefined, 600]);
    });

    it("is tried at once when somebody comes back to its work, but not twice in a row", async () => {
      const world = await left(), { service, tries } = world;
      await long(world);
      await after(MINUTE);
      expect(tries).toHaveLength(10);
      service.watch(OWNER, [id(1)]);
      await turn();
      expect(tries).toHaveLength(11);
      // Under way: another look at the window changes nothing.
      service.watch(OWNER, []);
      service.watch(OWNER, [id(1)]);
      await turn();
      expect(tries).toHaveLength(11);
      tries.at(-1)!.fail();
      expect([await next(world), tries.at(-1)!.fail(), await next(world), tries.at(-1)!.fail(), await next(world), tries.at(-1)!.fail()]).toEqual([2, undefined, 10, undefined, 30, undefined]);
      await after(3_000);
      for (let n = 0; n < 5; n++) { service.watch(OWNER, []); service.watch(OWNER, [id(1)]); await turn(); }
      expect(await next(world)).toBe(10);
      tries.at(-1)!.fail();
      expect(await next(world)).toBe(30);
      const drop = tries.at(-1)!.succeed();
      await turn();
      service.watch(OWNER, []);
      service.watch(OWNER, [id(1)]);
      expect(await next(world)).toBeNull();
      drop();
      expect(await next(world)).toBe(0);
    });

    it("is not tried because its work is on screen once the person disconnected it", async () => {
      const world = await left(), { service } = world;
      await long(world);
      service.disconnect(OWNER, id(1));
      service.watch(OWNER, [id(1)]);
      expect(await next(world)).toBeNull();
    });

    it("isn't dialled in a loop when its connections don't hold", async () => {
      const world = await left(), waits: (number | null)[] = [];
      world.drop();
      for (let n = 0; n < 4; n++) {
        waits.push(await next(world));
        const drop = world.tries.at(-1)!.succeed();
        await after(5_000);
        drop();
      }
      expect(waits).toEqual([0, 2, 10, 30]);
    });

    it("is left alone once they disconnect, remove it, turn the feature off or are refused", async () => {
      for (const end of ["disconnect", "forget", "off", "refused"] as const) {
        const { service, tries, hosts, drop } = await left();
        drop(end === "refused" ? { state: "unreachable", cause: "not-a-member" } : undefined);
        await turn();
        if (end !== "refused") tries[1]!.fail();
        await turn();
        if (end === "disconnect") service.disconnect(OWNER, id(1));
        if (end === "forget") hosts.length = 0;
        if (end === "off") service.setEnabled(OWNER, false);
        const before = tries.length;
        await after(10 * MINUTE);
        service.reconnect();
        await after(10 * MINUTE);
        expect(tries.length, end).toBe(before);
      }
    });

    it("waits for the Relay's allowance, also when this Mac wakes before", async () => {
      const { service, tries, drop } = await left(), retryAt = Date.now() + 3 * 60 * MINUTE;
      drop({ state: "relay-allowance-used", cause: "relay-quota-daily", retryAt });
      await after(MINUTE);
      service.reconnect();
      await after(60 * MINUTE);
      expect(tries).toHaveLength(1);
      await after(3 * 60 * MINUTE);
      expect(tries.map(entry => entry.at).slice(1)).toEqual([retryAt]);
    });

    it("comes back when the fresh start the window asked for fails", async () => {
      const world = await left(), { service, tries } = world;
      const resync = service.resync(OWNER, id(1));
      world.drop();
      await turn();
      expect(tries).toHaveLength(2);
      tries[1]!.fail();
      expect(await resync).toMatchObject({ ok: false });
      expect(await next(world)).toBe(2);
    });

    it("is tried again after a Connect it didn't answer", async () => {
      const { service, tries } = several(1);
      service.setEnabled(OWNER, true);
      await turn();
      service.disconnect(OWNER, id(1));
      tries[0]!.fail();
      await turn();
      const pressed = service.connect(OWNER, id(1));
      await turn();
      tries[1]!.fail();
      expect(await pressed).toMatchObject({ ok: false });
      await after(2_000);
      expect(tries).toHaveLength(3);
    });
  });
});
