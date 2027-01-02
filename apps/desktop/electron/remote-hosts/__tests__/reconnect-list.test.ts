import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RemoteHostController } from "../controller";
import { remoteHostRefused } from "../connection-state";
import { EndingList, ListedPairings, OverdueList, ReconnectList } from "../reconnect-list";
import { RemoteHostsService, type RemoteHostsCaller } from "../service";
import { fakePairedHost, fakeOverdue, fakeEndings, fakeReconnects } from "./fake-host";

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

describe("how this device's access ended", () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "zeros-endings-")); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("is kept for one pairing, also over a restart, until it changes or the pairing is gone", () => {
    const list = new EndingList(root), paired = [alias(1), alias(2)];
    expect(list.of(alias(1))).toBeUndefined();
    list.set(alias(1), "revoked", paired);
    list.set(alias(2), "account", paired);
    list.set(alias(1), "computer", paired);
    expect([1, 2].map(n => new EndingList(root).of(alias(n)))).toEqual(["computer", "account"]);
    list.set(alias(2), undefined, [alias(2)]);
    expect([1, 2].map(n => list.of(alias(n)))).toEqual([undefined, undefined]);
    writeFileSync(path.join(root, "endings.json"), "[", { mode: 0o600 });
    expect(new EndingList(root).of(alias(1))).toBeUndefined();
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
      noAccess: fakeReconnects(), takenOff: fakeReconnects(), endings: fakeEndings(), addedAgain: fakeReconnects(), reconnects: fakeReconnects(...hosts.map(host => host.pairingAlias)), overdue: fakeOverdue(),
      connect: (hostId: string) => new Promise(resolve => {
        const end = (reading: object) => { readings.set(hostId, reading); return reading; };
        tries.push({
          hostId, at: Date.now(), fail: (reading = { state: "unreachable" }) => resolve({ ok: false, reading: end(reading) }),
          succeed() {
            let drop!: (reading?: object) => void;
            const session = { host: hosts.find(host => host.hostId === hostId), closed: false, enrolled: true, ended: new Promise(done => { drop = (reading = { state: "unreachable" }) => { session.closed = true; done(end(reading)); }; }), close() {}, watch() {}, focus() {},
              read: async () => ({ ok: false, reason: "not-connected" }) };
            readings.delete(hostId);
            resolve({ ok: true, session });
            return drop;
          },
        });
      }),
      disconnect: () => {}, requireSnapshot: () => {}, shutdown: () => {},
    } as unknown as RemoteHostController;
    const allowed = { yes: true, known: true, online: true };
    const events: unknown[] = [];
    const service = new RemoteHostsService({
      controller: () => controller, identity: () => USER, emit: (_, event) => events.push(event), online: () => allowed.online,
      authorizer: { entitled: () => allowed.yes, decided: () => allowed.known },
    });
    return { service, tries, hosts, allowed, events, controller, tried: () => tries.map(entry => Number(entry.hostId.slice(-2))) };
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
    beforeEach(() => { vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"], now: start }); });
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

    it("leaves a hidden window on the long wait when nothing is pending", async () => {
      const world = await left();
      world.service.watch(OWNER, [id(1)], [], true);
      await long(world);
      expect(await next(world)).toBe(600);
    });

    it.each(["noAccess", "takenOff"] as const)("keeps ordinary waits for %s even with visible queued work", async mark => {
      const world = await left();
      world.controller[mark].set(alias(1), true, [alias(1)]);
      Object.assign(world.controller, { openPromptQueue: () => ({ chats: async () => [{ workspaceId: id(2), chatId: id(3) }] }) });
      world.service.watch(OWNER, [id(1)]);
      await long(world);
      expect(await next(world)).toBe(600);
    });

    it("checks the queue again and keeps the minute wait after a brief reconnection with work still waiting", async () => {
      const world = await left();
      const chats = vi.fn(async () => [{ workspaceId: id(2), chatId: id(3) }]);
      Object.assign(world.controller, { openPromptQueue: () => ({ chats }) });
      await long(world);
      await next(world);
      const drop = world.tries.at(-1)!.succeed();
      await after(2_000);
      chats.mockClear(); // Admission also reads the queue for delivery.
      drop();
      expect(await next(world)).toBe(59); // Second staggered minute wait.
      world.tries.at(-1)!.fail();
      expect(await next(world)).toBe(60);
      expect(chats).toHaveBeenCalledOnce();
    });

    it("keeps backing off through five-second connections with a message waiting until one holds", async () => {
      const world = await left();
      Object.assign(world.controller, { openPromptQueue: () => ({ chats: async () => [{ workspaceId: id(2), chatId: id(3) }] }) });
      world.drop();
      for (const wait of [0, 2, 10, 30, 60]) {
        expect(await next(world)).toBe(wait);
        const drop = world.tries.at(-1)!.succeed();
        await after(5_000);
        drop();
      }
      expect(await next(world)).toBe(59);
      const held = world.tries.at(-1)!.succeed();
      await after(MINUTE);
      held();
      expect(await next(world)).toBe(0);
    });

    it("never speeds up after a refusal when the reconnect setting could not be saved", async () => {
      const world = await left();
      vi.spyOn(world.controller.reconnects, "set").mockImplementation(() => { throw new Error("unavailable"); });
      Object.assign(world.controller, { openPromptQueue: () => ({ chats: async () => [{ workspaceId: id(2), chatId: id(3) }] }) });
      world.service.watch(OWNER, [id(1)]);
      world.drop({ state: "access-expired" });
      for (const wait of [0, 2, 10, 30, 120, 120, 120, 120, 120]) {
        expect(await next(world)).toBe(wait);
        world.tries.at(-1)!.fail({ state: "access-expired" });
      }
      await turn();
      world.service.watch(OWNER, []);
      world.service.watch(OWNER, [id(1)]);
      expect(await next(world)).toBe(600);
    });

    it("needs three consecutive full answers even after repeated absent answers", async () => {
      const world = await left();
      world.drop();
      for (const full of [false, false, false, true, true, false, true, true, true]) {
        await next(world);
        expect(world.service.hosts(OWNER).hosts[0]?.state).not.toBe("relay-full");
        world.tries.at(-1)!.fail(full ? { state: "relay-full" } : { state: "unreachable", cause: "relay-host-offline" });
      }
      await turn();
      expect(world.service.hosts(OWNER).hosts[0]?.state).toBe("relay-full");
    });

    it("counts the same failed admission once when wake, unlock and online overlap", async () => {
      const world = await left();
      const original = world.controller.connect.bind(world.controller);
      const admission = original(id(1));
      const calls = vi.spyOn(world.controller, "connect").mockReturnValue(admission);
      world.drop();
      await turn();
      world.service.reconnect();
      await turn();
      world.service.reconnect();
      await turn();
      expect(calls).toHaveBeenCalledTimes(3);
      world.tries.at(-1)!.fail({ state: "unreachable", cause: "relay-host-offline" });
      await turn();
      expect(world.service.hosts(OWNER).hosts[0]?.recovering).toBe(true);
      calls.mockRestore();
      for (const seconds of [2, 10]) {
        await after(seconds * 1000);
        world.tries.at(-1)!.fail({ state: "unreachable", cause: "relay-host-offline" });
        await turn();
      }
      expect(world.service.hosts(OWNER).hosts[0]?.cause).toBe("relay-host-offline");
    });

    it("does not flash a capacity refusal on a brief break", async () => {
      const world = await left();
      world.drop({ state: "relay-full" });
      await turn();
      for (const seconds of [2, 10, 0]) {
        expect(world.service.hosts(OWNER).hosts[0]?.state).not.toBe("relay-full");
        world.tries.at(-1)!.fail({ state: "relay-full" });
        await after(seconds * 1_000);
      }
      expect(world.service.hosts(OWNER).hosts[0]?.state).toBe("relay-full");
    });

    it.each(["access-expired", "access-revoked"])("shows a later %s over the previous identity warning", async state => {
      const world = await left();
      world.drop();
      await turn();
      world.tries.at(-1)!.fail({ state: "device-key-changed" });
      await turn();
      const attempt = world.service.connect(OWNER, id(1));
      await turn();
      world.tries.at(-1)!.fail({ state });
      await attempt;
      expect(world.service.hosts(OWNER).hosts[0]?.state).toBe(state);
    });

    it("tries every minute for four hours for an unsent message even when hidden", async () => {
      const world = await left();
      Object.assign(world.controller, { openPromptQueue: () => ({ chats: async () => [{ workspaceId: id(2), chatId: id(3) }] }) });
      world.service.watch(OWNER, [], [], true);
      const since = Date.now();
      await long(world);
      expect(await next(world)).toBeLessThanOrEqual(65);
      vi.setSystemTime(since + 240 * MINUTE);
      world.tries.at(-1)!.fail();
      expect(await next(world)).toBe(600);
    });

    it("recovers from a network switch too short to show a line", async () => {
      const world = await left();
      world.allowed.online = false;
      world.drop();
      await after(1000);
      world.allowed.online = true;
      await after(10_000);
      expect(world.tries).toHaveLength(2);
      expect(world.service.hosts(OWNER).hosts[0]?.cause).toBeUndefined();
    });

    it("restarts the four hours on a new saved message and stops on Cancel", async () => {
      const world = await left(), { service, controller, tries } = world;
      const chat = { hostId: id(1), workspaceId: id(2), chatId: id(3) };
      let queued = false;
      Object.assign(controller, { openPromptQueue: () => ({ chats: async () => queued ? [chat] : [] }), repositoryOf: () => undefined });
      vi.spyOn(service["prompts"], "act").mockImplementation(async (_, action) => {
        queued = action.do === "save";
        return { ok: true };
      });
      await long(world);
      vi.setSystemTime(Date.now() + 5 * 60 * MINUTE);
      await service.devicePrompts(OWNER, chat, { do: "save", operationId: id(4), text: "Go" });
      expect(await next(world)).toBeLessThanOrEqual(60);
      tries.at(-1)!.fail();
      await turn();
      await service.devicePrompts(OWNER, chat, { do: "cancel", operationId: id(4) });
      expect(await next(world)).toBe(600);
    });

    it("staggers the minute checks and never dials during sleep", async () => {
      const { service, tries } = several(2);
      service.setEnabled(OWNER, true);
      await turn();
      const drops = tries.map(t => t.succeed());
      await after(2 * MINUTE);
      const notices = { running: () => true };
      Object.assign(service["deps"], { notices });
      drops.forEach(drop => drop());
      await turn();
      for (const seconds of [2, 10, 30, 60]) {
        tries.slice(-2).forEach(t => t.fail());
        await after(seconds * 1_000);
      }
      expect(Math.abs(tries.at(-1)!.at - tries.at(-2)!.at)).toBeGreaterThanOrEqual(1000);
      service.sleeping = true;
      const before = tries.length;
      tries.slice(-2).forEach(t => t.fail());
      await after(10 * MINUTE);
      expect(tries).toHaveLength(before);
    });

    it("does not dial offline, even on resume", async () => {
      const world = await left();
      world.allowed.online = false;
      world.drop();
      await after(30_000);
      world.service.reconnect();
      await after(60_000);
      expect(world.tries).toHaveLength(1);
      expect(world.service.hosts(OWNER).hosts[0]).toMatchObject({ cause: "offline" });
      world.allowed.online = true;
      world.service.reconnect();
      await turn();
      expect(world.tries).toHaveLength(2);
      expect(world.service.hosts(OWNER).hosts[0]?.recovering).toBeUndefined();
    });

    it("holds the previous line for short breaks and publishes a settled cause once", async () => {
      const world = await left();
      world.drop();
      await turn();
      const view = () => world.service.hosts(OWNER).hosts[0];
      expect(view()).toMatchObject({ recovering: true, connected: false });
      for (let n = 0; n < 3; n++) {
        world.tries.at(-1)!.fail({ state: "unreachable", cause: "relay-host-offline" });
        await after([2000, 10000, 0][n]!);
      }
      expect(view()).toMatchObject({ cause: "relay-host-offline" });
      expect(view()?.recovering).toBeUndefined();
      const count = world.events.length;
      await next(world);
      world.tries.at(-1)!.fail({ state: "unreachable", cause: "relay-host-offline" });
      await turn();
      expect(world.events).toHaveLength(count);
    });

    it.each(["relay-full", "relay-allowance-used", "device-key-changed"])("returns %s to Connect", async state => {
      const world = several(1);
      world.controller.reconnects.set(alias(1), false, []);
      world.service.setEnabled(OWNER, true);
      const result = world.service.connect(OWNER, id(1));
      await turn();
      world.tries[0]!.fail({ state });
      expect(await result).toMatchObject({ ok: false, reason: state });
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

    it("stops promising an automatic retry when disconnected during the allowance wait", async () => {
      const world = await left();
      world.drop({ state: "relay-allowance-used", retryAt: Date.now() + MINUTE });
      await turn();
      world.service.disconnect(OWNER, id(1));
      expect(world.service.hosts(OWNER).hosts[0]?.retryAt).toBeUndefined();
      await after(2 * MINUTE);
      expect(world.tries).toHaveLength(1);
    });

    it("counts only a reply that was running when the computer went away", async () => {
      const world = await left();
      let running = false;
      Object.assign(world.service["deps"], { notices: { running: () => running } });
      world.drop();
      await turn();
      // A prompt that wanted an answer expired here during the outage.
      running = true;
      for (const seconds of [2, 10, 30]) {
        world.tries.at(-1)!.fail();
        await after(seconds * 1_000);
      }
      world.tries.at(-1)!.fail();
      expect(await next(world)).toBe(120);
    });

    it("uses an allowance reset sooner than the ordinary wait", async () => {
      const world = await left();
      await long(world);
      await next(world);
      world.tries.at(-1)!.fail({ state: "relay-allowance-used", retryAt: Date.now() + 30_000 });
      expect(await next(world)).toBe(30);
    });

    it("ends recovery at a refusal and retains a changed identity through an inconclusive Connect", async () => {
      const world = await left();
      world.drop();
      await turn();
      world.tries.at(-1)!.fail({ state: "unreachable", cause: "update-required" });
      await turn();
      const view = () => world.service.hosts(OWNER).hosts[0];
      expect(view()?.recovering).toBeUndefined();
      expect(view()?.cause).toBe("update-required");
      for (const state of ["device-key-changed", "unreachable"]) {
        const attempt = world.service.connect(OWNER, id(1));
        await turn();
        world.tries.at(-1)!.fail({ state });
        await attempt;
        expect(view()?.state).toBe("device-key-changed");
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
