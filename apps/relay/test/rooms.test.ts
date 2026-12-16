import { issueHostTicket, type ReservationResult } from "../src/issuer";
import {
  authenticate,
  encode,
  registrationMessage,
  ticketBody,
  ticketLife,
  ticketMessage,
} from "../src/ticket";
import { ed25519 } from "@noble/curves/ed25519.js";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { build } from "esbuild";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, it, expect } from "vitest";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const id = () => randomBytes(16).toString("base64url");
const issuer = ed25519.keygen();
const key = () => Buffer.from(ed25519.keygen().publicKey).toString("base64url");
let mf: Miniflare;
type Owner = {
  reserve: (
    owner: string,
    roomId: string,
    roomKey: string,
  ) => Promise<ReservationResult>;
  remove: (owner: string, roomId: string, slot: string) => Promise<boolean>;
};
async function ownerRooms(owner: string) {
  const ns = await mf.getDurableObjectNamespace("OWNERS");
  return ns.get(ns.idFromName(owner)) as unknown as Owner;
}
const root = mkdtempSync(join(tmpdir(), "zeros-room-"));
async function start(enabled = "1") {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL("../src/index.ts", import.meta.url))],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    external: ["cloudflare:workers"],
  });
  mf = new Miniflare({
    resourcePersistencePath: root,
    host: "127.0.0.1",
    unsafeInspectDurableObjects: true,
    logRequests: false,
    telemetry: { enabled: false },
    enableDevRegistry: false,
    workers: [
      {
        config: {
          name: "relay",
          compatibilityDate: "2026-10-23",
          manifest: {
            mainModule: "worker.mjs",
            modules: {
              "worker.mjs": { type: "esm", contents: outputFiles[0].text },
            },
          },
          env: {
            ENABLED: { type: "text", value: enabled },
            ENVIRONMENT: { type: "text", value: "dev" },
            TICKET_PUBLIC_KEY: {
              type: "text",
              value: Buffer.from(issuer.publicKey).toString("base64url"),
            },
            OWNERS: {
              type: "durable-object",
              worker: "relay",
              exportName: "OwnerRooms",
            },
            ROOMS: {
              type: "durable-object",
              worker: "relay",
              exportName: "Room",
            },
          },
          exports: {
            OwnerRooms: { type: "durable-object", storage: "sqlite" },
            Room: { type: "durable-object", storage: "sqlite" },
          },
        },
      },
    ],
  });
  await mf.ready;
}
beforeAll(() => start());
afterAll(async () => {
  try {
    await mf?.dispose();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
it("reserves at most three room slots atomically per host owner", async () => {
  const owner = key(),
    other = key();
  const service = await ownerRooms(owner);
  const results = await Promise.all(
    Array.from({ length: 4 }, () => service.reserve(owner, id(), key())),
  );
  expect(results.map((r) => r.status).sort()).toEqual([
    "issued",
    "issued",
    "issued",
    "room-limit",
  ]);
  expect(
    (await (await ownerRooms(other)).reserve(other, id(), key())).status,
  ).toBe("issued");
});

async function ticket(owner = key(), roomId = id(), pair = ed25519.keygen()) {
  const ledger = await ownerRooms(owner);
  const roomKey = encode(pair.publicKey);
  const result = await issueHostTicket(
    {
      environment: "dev",
      currentHost: () => ({ owner, session: "session" }),
      reserve: (...args) => ledger.reserve(...args),
      sign: (message) => ed25519.sign(message, issuer.secretKey),
    },
    roomId,
    roomKey,
  );
  if (result.status !== "issued") throw new Error(result.status);
  const proof = encode(
    ed25519.sign(registrationMessage(result.ticket), pair.secretKey),
  );
  const headers = {
    Authorization: "Bearer " + result.ticket,
    "X-Zeros-Room-Proof": proof,
  };
  return { headers, slot: result.slot, ledger, owner, roomId, roomKey, pair };
}

async function register(headers: Record<string, string>, path = "/register") {
  const result = await mf.dispatchFetch("http://relay.invalid" + path, {
    method: "POST",
    headers,
  });
  expect((await result.text()).length).toBe(0);
  return result.status;
}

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
    authenticate(headers, "dev", encode(issuer.publicKey), at) !== null;
  expect(
    [
      issuedAt - 1,
      issuedAt,
      issuedAt + ticketLife - 1,
      issuedAt + ticketLife,
    ].map(verify),
  ).toEqual([false, true, true, false]);
  expect(
    authenticate(headers, "staging", encode(issuer.publicKey), issuedAt),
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
  await ticket(owner);
  await ticket(owner);
  expect((await ledger.reserve(owner, id(), key())).status).toBe("room-limit");
  expect(await ledger.remove(owner, roomId, slot)).toBe(true);
  expect(await register(a.headers)).toBe(401);
  const replacement = await ticket(owner, roomId);
  expect(await register(replacement.headers)).toBe(201);
  expect(await ledger.remove(owner, roomId, slot)).toBe(false);
  expect(await register(replacement.headers)).toBe(204);
  expect((await ledger.reserve(owner, id(), key())).status).toBe("room-limit");
});

it("limits reissues across the account and ages out the rolling hour", async () => {
  const owner = key(),
    roomId = id(),
    roomKey = key();
  const ledger = await ownerRooms(owner);
  const results = await Promise.all(
    Array.from({ length: 11 }, () => ledger.reserve(owner, roomId, roomKey)),
  );
  expect(results.filter((r) => r.status === "issued")).toHaveLength(10);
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
  await ticket(a.owner);
  await ticket(a.owner);
  const db = await mf.unsafeGetDurableObjectStorage("relay", "OwnerRooms", {
    name: a.owner,
  });
  await db.exec("UPDATE slots SET issuedAt=issuedAt-600000");
  const results = await Promise.all(
    Array.from({ length: 3 }, () => a.ledger.reserve(a.owner, id(), key())),
  );
  expect(results.filter((r) => r.status === "issued")).toHaveLength(2);
});

it("cancels an unused reservation without touching another owner's room", async () => {
  const a = await ticket();
  expect(await register(a.headers)).toBe(201);
  const b = await ticket(key(), a.roomId);
  expect(await b.ledger.remove(b.owner, b.roomId, b.slot)).toBe(true);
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
    await ticket(a.owner);
    await ticket(a.owner);
    expect((await a.ledger.reserve(a.owner, id(), key())).status).toBe(
      "room-limit",
    );
    expect(await a.ledger.remove(a.owner, a.roomId, a.slot)).toBe(true);
    const next = await ticket(a.owner, a.roomId);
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
  const next = await ticket(key(), first.roomId);
  expect(await register(next.headers)).toBe(201);
  expect(await first.ledger.remove(first.owner, first.roomId, first.slot)).toBe(
    true,
  );
  expect(await register(first.headers)).toBe(401);
  const contender = await ticket(key(), first.roomId);
  expect(await register(contender.headers)).toBe(409);
  await ticket(first.owner);
  await ticket(first.owner);
  await ticket(first.owner);
});
