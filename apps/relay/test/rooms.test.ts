import { issueHostTicket } from "../src/issuer";
import {
  authenticate,
  encode,
  registrationMessage,
  ticketBody,
  ticketLife,
  ticketMessage,
} from "../src/ticket";
import { ed25519 } from "@noble/curves/ed25519.js";
import { it, expect } from "vitest";
import {
  id,
  key,
  mf,
  start,
  issuer,
  ownerRooms,
  ticket,
  register,
} from "./harness";
it("reserves at most ten room slots atomically per host owner", async () => {
  const owner = key(),
    other = key();
  const service = await ownerRooms(owner);
  const results = await Promise.all(
    Array.from({ length: 201 }, () => service.reserve(owner, id(), key())),
  );
  expect(results.map((r) => r.status).sort()).toEqual([
    ...Array(200).fill("issued"),
    "room-limit",
  ]);
  expect(
    (await (await ownerRooms(other)).reserve(other, id(), key())).status,
  ).toBe("issued");
});

it("does not issue for a controller, an anonymous caller or a switched host session", async () => {
  const owner = key();
  const current = { owner, session: "A" };
  let calls = 0,
    signs = 0;
  const fake = {
    environment: "dev" as const,
    currentHost: () => current,
    reserve: async () => {
      calls++;
      current.session = "B";
      return {
        status: "issued" as const,
        reservation: {
          owner,
          roomId,
          roomKey,
          slot: id(),
          issuedAt: Date.now(),
        },
      };
    },
    sign: () => {
      signs++;
      return new Uint8Array(64);
    },
  };
  const roomId = id(),
    roomKey = key();
  expect(
    (
      await issueHostTicket(
        { ...fake, currentHost: () => undefined },
        roomId,
        roomKey,
      )
    ).status,
  ).toBe("unauthorized");
  expect((await issueHostTicket(fake, roomId, roomKey)).status).toBe(
    "unauthorized",
  );
  expect([calls, signs]).toEqual([1, 0]);
  expect(await register({}, "/tickets")).toBe(404);
  expect(await register({}, "/delete")).toBe(404);
});

it("fails before allocating a room on invalid authorization or a mismatched key", async () => {
  const a = await ticket();
  const b = await ticket();
  const before = await mf.listDurableObjectIds("Room");
  const rejected: Record<string, string>[] = [
    {},
    { Authorization: a.headers.Authorization },
    { ...a.headers, Authorization: b.headers.Authorization },
    {
      ...a.headers,
      Authorization: a.headers.Authorization.replace(".dev.", ".staging."),
    },
    {
      ...a.headers,
      Authorization: a.headers.Authorization.replace(a.roomId, b.roomId),
    },
  ];
  for (const headers of rejected) {
    expect(await register(headers)).toBe(401);
  }
  expect(await register(a.headers, "/register?room=other")).toBe(404);
  expect((await mf.listDurableObjectIds("Room")).length).toBe(before.length);
});

it("enforces the exact ten-minute validity interval and key domains", async () => {
  const { owner, slot, roomId, roomKey, pair } = await ticket();
  const issuedAt = Date.now();
  const body = ticketBody("dev", { owner, slot, roomId, roomKey, issuedAt });
  const signed =
    body + "." + encode(ed25519.sign(ticketMessage(body), issuer.secretKey));
  const headers = new Headers({
    Authorization: "Bearer " + signed,
    "X-Zeros-Room-Proof": encode(
      ed25519.sign(registrationMessage(signed), pair.secretKey),
    ),
  });
  const verify = (at: number) =>
    authenticate(headers, "dev", [encode(issuer.publicKey)], at) !== null;
  expect(
    [
      issuedAt - 1,
      issuedAt,
      issuedAt + ticketLife - 1,
      issuedAt + ticketLife,
    ].map(verify),
  ).toEqual([false, true, true, false]);
  expect(
    authenticate(headers, "staging", [encode(issuer.publicKey)], issuedAt),
  ).toBeNull();
  headers.set(
    "X-Zeros-Room-Proof",
    encode(ed25519.sign(ticketMessage(signed), pair.secretKey)),
  );
  expect(verify(issuedAt)).toBe(false);
});

it("binds a single room even under duplicate registration and survives a workerd restart", async () => {
  const { owner, roomId, headers, roomKey } = await ticket();
  expect(
    (await Promise.all([register(headers), register(headers)])).sort(),
  ).toEqual([201, 204]);
  await mf.dispose();
  await start("0");
  expect(await register(headers)).toBe(503);
  await mf.dispose();
  await start();
  const ledger = await ownerRooms(owner);
  expect(await register(headers)).toBe(204);
  expect((await ledger.reserve(owner, roomId, roomKey)).status).toBe(
    "conflict",
  );
  const other = await ticket(key(), roomId);
  expect(await register(other.headers)).toBe(409);
  expect(await register(headers)).toBe(204);
});

it("uses a new reservation on reissue, and a delayed release cannot remove a replacement", async () => {
  const first = await ticket();
  const a = await ticket(first.owner, first.roomId, first.pair);
  expect(await register(first.headers)).toBe(401);
  expect(await register(a.headers)).toBe(201);
  const { owner, roomId, ledger, slot } = a;
  for (let n = 1; n < 200; n++) await ticket(owner);
  expect((await ledger.reserve(owner, id(), key())).status).toBe("room-limit");
  expect(await ledger.remove(owner, roomId, slot)).toBe("removed");
  expect(await register(a.headers)).toBe(401);
  // A removed room's ID stays reserved for its own key.
  const replacement = await ticket(owner, roomId, a.pair);
  expect(await register(replacement.headers)).toBe(201);
  expect(await ledger.remove(owner, roomId, slot)).toBe("refused");
  expect(await register(replacement.headers)).toBe(204);
  expect((await ledger.reserve(owner, id(), key())).status).toBe("room-limit");
});

it("limits reissues across the account and ages out the rolling hour", async () => {
  const owner = key(),
    roomId = id(),
    roomKey = key();
  const ledger = await ownerRooms(owner);
  const results = await Promise.all(
    Array.from({ length: 401 }, () => ledger.reserve(owner, roomId, roomKey)),
  );
  expect(results.filter((r) => r.status === "issued")).toHaveLength(400);
  expect((await ledger.reserve(owner, id(), key())).status).toBe(
    "ticket-limit",
  );
  const db = await mf.unsafeGetDurableObjectStorage("relay", "OwnerRooms", {
    name: owner,
  });
  await db.exec("UPDATE issues SET at=at-3600000");
  expect((await ledger.reserve(owner, id(), key())).status).toBe("issued");
});

it("reclaims a timed-out reservation without reclaiming an active room", async () => {
  const a = await ticket();
  expect(await register(a.headers)).toBe(201);
  for (let n = 1; n < 200; n++) await ticket(a.owner);
  const db = await mf.unsafeGetDurableObjectStorage("relay", "OwnerRooms", {
    name: a.owner,
  });
  await db.exec("UPDATE slots SET issuedAt=issuedAt-600000");
  const results = await Promise.all(
    Array.from({ length: 200 }, () => a.ledger.reserve(a.owner, id(), key())),
  );
  expect(results.filter((r) => r.status === "issued")).toHaveLength(199);
});

it("cancels an unused reservation without touching another owner's room", async () => {
  const a = await ticket();
  expect(await register(a.headers)).toBe(201);
  const b = await ticket(key(), a.roomId);
  expect(await b.ledger.remove(b.owner, b.roomId, b.slot)).toBe("removed");
  expect(await register(b.headers)).toBe(401);
  expect(await register(a.headers)).toBe(204);
  const c = await ticket(key(), a.roomId);
  expect(await register(c.headers)).toBe(409);
});

it.each(["binding", "deleting"])(
  "holds a slot interrupted while %s until confirmed cleanup",
  async (state) => {
    const a = await ticket();
    expect(await register(a.headers)).toBe(201);
    const db = await mf.unsafeGetDurableObjectStorage("relay", "OwnerRooms", {
      name: a.owner,
    });
    await db.exec("UPDATE slots SET issuedAt=issuedAt-600000, state=?", state);
    for (let n = 1; n < 200; n++) await ticket(a.owner);
    expect((await a.ledger.reserve(a.owner, id(), key())).status).toBe(
      "room-limit",
    );
    expect(await a.ledger.remove(a.owner, a.roomId, a.slot)).toBe("removed");
    const next = await ticket(a.owner, a.roomId, a.pair);
    expect(await register(next.headers)).toBe(201);
  },
);

it("never accepts the ticket issuer key as the room key", async () => {
  const owner = key();
  const roomId = id();
  const ledger = await ownerRooms(owner);
  expect(
    (await ledger.reserve(owner, roomId, encode(issuer.publicKey))).status,
  ).toBe("invalid");
  expect((await ledger.reserve(key(), roomId, key())).status).toBe("invalid");
  expect(
    (await ledger.reserve(owner, roomId, encode(new Uint8Array(32)))).status,
  ).toBe("invalid");
});

it("releases a slot after losing the deletion response, even if a different owner now holds the room", async () => {
  const first = await ticket();
  expect(await register(first.headers)).toBe(201);
  const rooms = await mf.getDurableObjectNamespace("ROOMS");
  const room = rooms.get(rooms.idFromName(first.roomId)) as unknown as {
    removeIfOwned(owner: string, slot: string): Promise<unknown>;
  };
  const db = await mf.unsafeGetDurableObjectStorage("relay", "OwnerRooms", {
    name: first.owner,
  });
  await db.exec("UPDATE slots SET state='deleting'");
  await room.removeIfOwned(first.owner, first.slot);
  const next = await ticket(key(), first.roomId, first.pair);
  expect(await register(next.headers)).toBe(201);
  expect(await first.ledger.remove(first.owner, first.roomId, first.slot)).toBe("removed");
  expect(await register(first.headers)).toBe(401);
  const contender = await ticket(key(), first.roomId);
  expect(await register(contender.headers)).toBe(409);
  await ticket(first.owner);
  await ticket(first.owner);
  await ticket(first.owner);
});

it("keeps a retry alarm when erasing the room fails after route removal", async () => {
  const { inspect } = await import("./client");
  const a = await ticket();
  expect(await register(a.headers)).toBe(201);
  const room = await inspect(a.roomId);
  await room.impair("erase");
  await expect(a.ledger.remove(a.owner, a.roomId, a.slot)).rejects.toThrow();
  // A thrown blockConcurrencyWhile can invalidate both RPC stubs.
  const retry = await inspect(a.roomId);
  const state = await retry.inspect();
  expect(state.binding).toMatchObject({ retiring: true });
  expect(state.deadline).toBeGreaterThan(Date.now());
  expect(state.deadline).toBeLessThanOrEqual(Date.now() + 60000);
  expect(
    await (await ownerRooms(a.owner)).remove(a.owner, a.roomId, a.slot),
  ).toBe("removed");
  expect((await (await inspect(a.roomId)).inspect()).deadline).toBeNull();
});

it.each(["setEnabled", "setBudgetAvailable"] as const)(
  "blocks registration while the room directory is paused by %s, without consuming a reservation",
  async method => {
    const pending = await ticket();
    const ns = await mf.getDurableObjectNamespace("DIRECTORY");
    const directory = ns.get(ns.idFromName("dev")) as unknown as {
      setEnabled(value: boolean): Promise<void>;
      setBudgetAvailable(value: boolean): Promise<void>;
      lookup(id: string): Promise<unknown>;
    };
    await directory[method](false);
    try {
      expect(await register(pending.headers)).toBe(503);
      expect(await directory.lookup(pending.roomId)).toBeUndefined();
      expect(await register({})).toBe(401);
    } finally {
      await directory[method](true);
    }
    expect(await register(pending.headers)).toBe(201);
    expect(await register(pending.headers)).toBe(204);
  },
);

it.each(["setEnabled", "setBudgetAvailable"] as const)(
  "returns an unpublished slot to reserved when %s changes during activation",
  async method => {
    const { inspect } = await import("./client");
    const ns = await mf.getDurableObjectNamespace("DIRECTORY");
    const routes = ns.get(ns.idFromName("dev")) as unknown as {
      pauseAtPublication(id: string, control: string): Promise<void>;
      setEnabled(value: boolean): Promise<void>;
      setBudgetAvailable(value: boolean): Promise<void>;
      lookup(id: string): Promise<unknown>;
      policy(): Promise<{ enabled: boolean; budgetAvailable: boolean }>;
    };
    for (const reuse of [true, false]) {
      const pending = await ticket();
      await routes.pauseAtPublication(pending.roomId, method);
      try {
        expect(await routes.policy()).toMatchObject({ enabled: true, budgetAvailable: true });
        expect(await register(pending.headers)).toBe(503);
        expect((await routes.policy())[method === "setEnabled" ? "enabled" : "budgetAvailable"]).toBe(false);
        expect(await routes.lookup(pending.roomId)).toBeUndefined();
        const state = await (await inspect(pending.roomId)).inspect();
        expect(state.binding).toBeUndefined();
        expect(state.deadline).toBeNull();
      } finally {
        await routes[method](true);
      }
      const next = reuse ? pending : await ticket(pending.owner, pending.roomId, pending.pair);
      if (!reuse) expect(await register(pending.headers)).toBe(401);
      expect(await register(next.headers)).toBe(201);
      expect(await routes.lookup(pending.roomId)).toMatchObject({ slot: next.slot });
    }
  },
);
