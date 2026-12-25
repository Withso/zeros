import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { newSealKey, REMOTE_ADDING_CONTEXTS, REMOTE_ADDING_LIMITS, remoteAddingDigest, RemoteAddingWishSchema, sealForWish } from "@zeros/protocol/remote-adding";
import type { RemoteSignedText } from "@zeros/protocol/remote-directory";
import { pairingInvitationId } from "@zeros/protocol/relay/credentials";
import { generateDeviceKey, nodeRemoteCrypto } from "../../../src/engine/host/device-keys";
import { hostSigned } from "../../../src/engine/host/named-room";
import { OwnComputerAdding } from "../adding-client";
import type { MachineRequest } from "../device-registration";

const random = (length = 32) => randomBytes(length).toString("base64url");

function setup() {
  const host = generateDeviceKey().signer, account = randomUUID();
  const row = { machineId: randomUUID(), kind: "personal", organizationId: null, name: "studio", hostId: randomUUID(), profileId: randomUUID(), hostKey: host.publicKey, lastAnsweredAt: null, administer: true, devices: [] };
  const room = { roomId: random(16), environment: "staging" as const };
  const invitation = (change: object = {}) => ({
    version: 4, mode: "pair", ...room, hostId: row.hostId, profileId: row.profileId, hostKey: row.hostKey, invitationId: pairingInvitationId("required"), secret: random(),
    certificate: { ...room, generation: 1, relayKey: generateDeviceKey().signer.publicKey, notBefore: 0, notAfter: Date.now() + 60_000, signature: random(64) },
    pass: { roomId: room.roomId, passId: random(16), scope: "pairing", exp: Date.now() + 60_000, epoch: 1, signature: random(64) }, ...change,
  });
  const says = (value: object, { by = host, about = row, context = REMOTE_ADDING_CONTEXTS.answer as string } = {}) => hostSigned(by, context, { hostId: about.hostId, profileId: about.profileId, ...value });
  const invited = (wish: RemoteSignedText, what: object = invitation()) => ({ wish: remoteAddingDigest(wish.payload), answer: { state: "invited", sealed: sealForWish(JSON.stringify(what), wish.payload) } });
  const world = {
    listed: [row] as object[], listening: random() as string | null, wishes: [] as RemoteSignedText[], cancelled: [] as string[], waits: [] as unknown[],
    asked: undefined as { status: number; code?: string } | undefined,
    /** What the computer and Zeros between them answer to this wish. */
    answer: ((wish: RemoteSignedText) => says(invited(wish))) as (wish: RemoteSignedText, look: number) => RemoteSignedText | { status: number; code?: string } | null,
  };
  const at = `/v1/remote-hosts/machines/${row.machineId}/adding`;
  const request: MachineRequest = async (method, path, body, options) => {
    options?.signal?.throwIfAborted();
    if (method === "GET" && path === "/v1/remote-hosts/machines") return { status: 200, data: { machines: world.listed } };
    if (method === "GET" && path === at) return world.listening ? { status: 200, data: { listening: world.listening } } : { status: 409, code: "machine_not_listening", data: null };
    if (path === at) {
      if (world.asked) return { data: null, ...world.asked };
      world.wishes.push(body as RemoteSignedText);
      return { status: 201, data: { id: remoteAddingDigest((body as RemoteSignedText).payload) } };
    }
    if (path === `${at}/cancel`) { world.cancelled.push((body as { id: string }).id); return { status: 204, data: null }; }
    expect(path).toBe(`${at}/wait`);
    world.waits.push(options?.timeoutMs);
    const wish = world.wishes.at(-1)!;
    expect(body).toEqual({ id: remoteAddingDigest(wish.payload) });
    const reply = world.answer(wish, world.waits.length);
    if (!reply) return { status: 200, data: { state: "waiting" } };
    return "payload" in reply ? { status: 200, data: { state: "answered", answer: reply } } : { data: null, ...reply };
  };
  const paused: number[] = [], stop = new AbortController(), idle = vi.fn();
  const adding = new OwnComputerAdding({ account, request, wait: async (ms, signal) => { paused.push(ms); await new Promise(resolve => setImmediate(resolve)); signal.throwIfAborted(); } });
  return { host, account, row, world, says, invited, invitation, paused, stop, idle, ask: () => adding.invitation(row.machineId, "Arun’s MacBook", stop.signal, idle) };
}

describe("adding one's own computer from its row", () => {
  it("asks for an invitation in its own name, and opens only what the computer sealed for it", async () => {
    const w = setup(), given = w.invitation();
    w.world.answer = wish => w.says(w.invited(wish, given));
    expect(await w.ask()).toEqual({ ok: true, name: "studio", invitation: given });
    const [{ payload, signature }] = w.world.wishes as [RemoteSignedText], wish = RemoteAddingWishSchema.parse(JSON.parse(payload));
    expect(wish).toMatchObject({ machineId: w.row.machineId, hostId: w.row.hostId, profileId: w.row.profileId, accountId: w.account, deviceName: "Arun’s MacBook", listening: w.world.listening });
    expect(nodeRemoteCrypto.verify(wish.deviceKey, new TextEncoder().encode(`${REMOTE_ADDING_CONTEXTS.wish}\0${payload}`), signature)).toBe(true);
    expect([w.idle.mock.calls.length, w.world.cancelled]).toEqual([0, []]);
    // Zeros holds the question open for that long.
    expect(w.world.waits[0]).toBeGreaterThan(REMOTE_ADDING_LIMITS.holdMs);
    // Another try is the same device, with a key of its own to seal for.
    await w.ask();
    const again = RemoteAddingWishSchema.parse(JSON.parse(w.world.wishes[1]!.payload));
    expect([again.deviceKey === wish.deviceKey, again.sealKey === wish.sealKey]).toEqual([true, false]);
  });

  it("waits for setup to run there, and says so once", async () => {
    const w = setup(), number = w.world.listening;
    w.world.listening = null;
    const asked = w.ask();
    await vi.waitFor(() => expect(w.paused.length).toBeGreaterThan(3));
    expect([w.idle.mock.calls.length, w.world.wishes.length]).toEqual([1, 0]);
    w.world.listening = number;
    expect((await asked).ok).toBe(true);
    expect(w.idle).toHaveBeenCalledOnce();
  });

  it("asks once more with the new number when setup began anew meanwhile", async () => {
    const w = setup(), stale = [(wish: RemoteSignedText) => w.says({ wish: remoteAddingDigest(wish.payload), answer: { state: "refused" } }), () => ({ status: 404 }), () => ({ status: 409, code: "machine_not_listening" })];
    for (const answer of stale) {
      const before = w.world.wishes.length;
      w.world.answer = wish => {
        if (w.world.wishes.length > before + 1) return w.says(w.invited(wish));
        w.world.listening = random();
        return answer(wish);
      };
      expect((await w.ask()).ok).toBe(true);
      expect(w.world.wishes.slice(before).map(wish => JSON.parse(wish.payload).listening)).toEqual([expect.any(String), w.world.listening]);
    }
    w.world.answer = stale[0]!;
    expect(await w.ask()).toEqual({ ok: false, reason: "unavailable" });
    expect(w.world.wishes).toHaveLength(8);
  });

  const elsewhere = { hostId: randomUUID(), profileId: randomUUID() };
  type World = ReturnType<typeof setup>;
  it.each<[string, (w: World, wish: RemoteSignedText) => RemoteSignedText]>([
    ["signed by another key", (w, wish) => w.says(w.invited(wish), { by: generateDeviceKey().signer })],
    ["signed as something else", (w, wish) => w.says(w.invited(wish), { context: REMOTE_ADDING_CONTEXTS.listen })],
    ["changed on its way", (w, wish) => { const said = w.says(w.invited(wish)); return { ...said, payload: said.payload.replace("invited", "Invited") }; }],
    ["about another wish", (w, wish) => w.says({ ...w.invited(wish), wish: random() })],
    ["about another computer", (w, wish) => w.says(w.invited(wish), { about: { ...w.row, hostId: elsewhere.hostId } })],
    ["about another profile", (w, wish) => w.says(w.invited(wish), { about: { ...w.row, profileId: elsewhere.profileId } })],
    ["sealed for another device", (w, wish) => w.says({ ...w.invited(wish), answer: w.invited({ ...wish, payload: JSON.stringify({ ...JSON.parse(wish.payload), sealKey: newSealKey().publicKey }) }).answer })],
    ["with an invitation to another computer", (w, wish) => w.says(w.invited(wish, w.invitation({ hostId: elsewhere.hostId })))],
    ["with an invitation to another profile", (w, wish) => w.says(w.invited(wish, w.invitation({ profileId: elsewhere.profileId })))],
    ["with an invitation of another key", (w, wish) => w.says(w.invited(wish, w.invitation({ hostKey: generateDeviceKey().signer.publicKey })))],
    ["with an invitation that also takes an earlier code", (w, wish) => w.says(w.invited(wish, w.invitation({ invitationId: pairingInvitationId("offered") })))],
    ["with an invitation that says nothing of its code", (w, wish) => w.says(w.invited(wish, w.invitation({ invitationId: random(16) })))],
    ["with an invitation back for a device it knows", (w, wish) => w.says(w.invited(wish, w.invitation({ mode: "reentry" })))],
  ])("takes no answer %s", async (_what, answer) => {
    const w = setup();
    w.world.answer = wish => answer(w, wish);
    expect(await w.ask()).toEqual({ ok: false, reason: "unavailable" });
    expect(w.world.wishes).toHaveLength(1);
  });

  it("says why it can't be added now", async () => {
    const w = setup();
    for (const [code, reason] of [["machine_adding_another", "adding-another"], ["machine_wishes_limit", "too-many-tries"], ["anything", "unavailable"]]) {
      w.world.asked = { status: 409, code };
      expect(await w.ask()).toEqual({ ok: false, reason });
    }
    w.world.asked = undefined;
    for (const [state, reason] of [["busy", "adding-another"], ["too-many", "too-many-tries"]] as const) {
      w.world.answer = wish => w.says({ wish: remoteAddingDigest(wish.payload), answer: { state } });
      expect(await w.ask()).toEqual({ ok: false, reason });
    }
    w.world.listed = [];
    expect(await w.ask()).toEqual({ ok: false, reason: "unavailable" });
    w.world.listed = [{ ...w.row, kind: "organization", organizationId: randomUUID() }];
    expect(await w.ask()).toEqual({ ok: false, reason: "unavailable" });
  });

  it("takes its wish back when the person cancels", async () => {
    const w = setup();
    w.world.answer = (_wish, look) => { if (look === 3) w.stop.abort(); return null; };
    expect(await w.ask()).toEqual({ ok: false, reason: "cancelled" });
    expect(w.world.cancelled).toEqual([remoteAddingDigest(w.world.wishes[0]!.payload)]);
    // Zeros held none of those questions open, so it left a second between them.
    expect(w.paused.every(ms => ms > 900)).toBe(true);
  });

  it("asks anew at the next press when the answer was lost on its way", async () => {
    const w = setup();
    w.world.answer = () => { throw new Error("socket hang up"); };
    expect(await w.ask()).toEqual({ ok: false, reason: "unavailable" });
    // Zeros has handed that answer out, so it has it no more.
    w.world.answer = (wish, look) => look === 2 ? { status: 404 } : w.says(w.invited(wish));
    expect((await w.ask()).ok).toBe(true);
    expect(w.world.wishes).toHaveLength(3);
  });

  it("gives up after ten minutes, whether setup never ran or never answered", async () => {
    const now = performance.now.bind(performance);
    let later = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + later);
    try {
      for (const listening of [null, random()]) {
        const w = setup();
        w.world.listening = listening;
        w.world.answer = () => { later += REMOTE_ADDING_LIMITS.lifeMs; return null; };
        w.idle.mockImplementation(() => { later += REMOTE_ADDING_LIMITS.lifeMs; });
        expect(await w.ask()).toEqual({ ok: false, reason: "expired" });
      }
    } finally { clock.mockRestore(); }
  });
});
