import { setup } from "./client";
import { frame, hostCarrier, settled, stream, wires } from "./carriers";
import { ed25519 } from "@noble/curves/ed25519.js";
import { expect, it } from "vitest";
import type { Reservation } from "../src/ticket";
import { encode, issuerMessage, registrationMessage, ticketBody, ticketMessage } from "../src/ticket";
import { id, issuer, key, mf, register, start } from "./harness";

const requester = ed25519.keygen();
const requesterKey = encode(requester.publicKey);

function signed(action: "reserve" | "remove" | "usage", fields: Record<string, unknown>, options: {
  secret?: Uint8Array; at?: number; environment?: string; extra?: Record<string, unknown>;
} = {}) {
  const body = JSON.stringify({
    v: 1, action, environment: options.environment ?? "dev", at: options.at ?? Date.now(), nonce: id(),
    ...fields, ...options.extra,
  });
  return {
    body,
    headers: {
      "Content-Type": "application/json",
      "Content-Length": String(Buffer.byteLength(body)),
      "X-Zeros-Issuer-Proof": encode(ed25519.sign(issuerMessage(body), options.secret ?? requester.secretKey)),
    },
  };
}

const send = (path: string, request: { body: string; headers: Record<string, string> }) =>
  mf.dispatchFetch("http://relay.invalid" + path, { method: "POST", ...request });

async function reserve(owner: string, roomId: string, roomKey: string) {
  const response = await send("/issuer/reserve", signed("reserve", { owner, roomId, roomKey }));
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return (await response.json()) as { status: string; reservation?: Reservation };
}

/** The issuer signs a ticket for the reservation; the host proves the room key. */
function registration(reservation: Reservation, pair: { secretKey: Uint8Array }) {
  const body = ticketBody("dev", reservation);
  const ticket = body + "." + encode(ed25519.sign(ticketMessage(body), issuer.secretKey));
  return {
    Authorization: "Bearer " + ticket,
    "X-Zeros-Room-Proof": encode(ed25519.sign(registrationMessage(ticket), pair.secretKey)),
  };
}

it("exists only with an issuer key distinct from the ticket key", async () => {
  const request = signed("reserve", { owner: key(), roomId: id(), roomKey: key() });
  expect((await send("/issuer/reserve", request)).status).toBe(404);
  await mf.dispose();
  await start("1", "dev", { ISSUER_KEY: encode(issuer.publicKey) });
  expect((await send("/issuer/reserve", request)).status).toBe(404);
  await mf.dispose();
  await start("0", "dev", { ISSUER_KEY: requesterKey });
  expect((await send("/issuer/reserve", request)).status).toBe(503);
  await mf.dispose();
  await start("1", "dev", { ISSUER_KEY: requesterKey });
  expect((await send("/issuer/reserve", request)).status).toBe(200);
});

it("registers a room reserved by a signed request, and a replay cannot replace its slot", async () => {
  const owner = key(), roomId = id(), pair = ed25519.keygen(), roomKey = encode(pair.publicKey);
  const request = signed("reserve", { owner, roomId, roomKey });
  const response = await send("/issuer/reserve", request);
  const result = (await response.json()) as { status: string; reservation: Reservation };
  expect(result).toMatchObject({ status: "issued", reservation: { owner, roomId, roomKey } });
  expect(await (await send("/issuer/reserve", request)).json()).toEqual({ status: "invalid" });
  expect(await register(registration(result.reservation, pair))).toBe(201);
  expect(await (await send("/issuer/reserve", request)).json()).toEqual({ status: "invalid" });
});

it("refuses unsigned, misdirected, stale and malformed requests before storage", async () => {
  const owner = key(), roomId = id(), roomKey = key();
  const fields = { owner, roomId, roomKey };
  const valid = signed("reserve", fields);
  const refused = [
    signed("reserve", fields, { secret: ed25519.keygen().secretKey }),
    signed("reserve", fields, { secret: issuer.secretKey }),
    signed("reserve", fields, { environment: "production" }),
    signed("reserve", fields, { at: Date.now() - 31_000 }),
    signed("reserve", fields, { at: Date.now() + 10_000 }),
    signed("reserve", fields, { extra: { account: "someone" } }),
    signed("reserve", { owner, roomId, slot: id() }),
    signed("remove", { owner, roomId, slot: id() }),
    signed("reserve", { ...fields, owner: "short" }),
    signed("reserve", { ...fields, padding: "x".repeat(1024) }),
    { body: valid.body, headers: { ...valid.headers, "Content-Type": "text/plain" } },
    { body: valid.body, headers: { ...valid.headers, "X-Zeros-Issuer-Proof": "" } },
    { body: valid.body.replace(owner, key()), headers: valid.headers },
  ];
  for (const request of refused) {
    const response = await send("/issuer/reserve", request);
    expect(await response.text()).toBe("");
    expect(response.status).toBe(401);
  }
  expect((await send("/issuer/reserve?x=1", valid)).status).toBe(404);
  expect((await send("/issuer/other", valid)).status).toBe(404);
  expect((await mf.dispatchFetch("http://relay.invalid/issuer/reserve", { headers: valid.headers })).status).toBe(404);
  expect((await reserve(owner, roomId, roomKey)).status).toBe("issued");
});

it("keeps the owner's limits and removes only its current slot", async () => {
  const owner = key();
  const issued = [];
  for (let n = 0; n < 200; n++) issued.push((await reserve(owner, id(), key())).reservation!);
  expect((await reserve(owner, id(), key())).status).toBe("room-limit");
  const [first] = issued;
  const remove = (slot: string, who = owner) =>
    send("/issuer/remove", signed("remove", { owner: who, roomId: first!.roomId, slot }));
  expect((await remove(id())).status).toBe(409);
  // Another owner holds no room by that ID.
  expect((await remove(first!.slot, key())).status).toBe(404);
  expect((await remove(first!.slot)).status).toBe(204);
  expect((await remove(first!.slot)).status).toBe(404);
  expect((await reserve(owner, id(), key())).status).toBe("issued");
});

it("reserves nothing while the operator or budget switch is off, but still removes", async () => {
  const owner = key();
  const { reservation } = await reserve(owner, id(), key());
  const ns = await mf.getDurableObjectNamespace("DIRECTORY");
  const admin = ns.get(ns.idFromName("dev")) as unknown as {
    setEnabled(state: boolean): Promise<void>;
    setBudgetAvailable(state: boolean): Promise<void>;
  };
  await admin.setBudgetAvailable(false);
  expect((await send("/issuer/reserve", signed("reserve", { owner, roomId: id(), roomKey: key() }))).status).toBe(503);
  await admin.setBudgetAvailable(true);
  await admin.setEnabled(false);
  expect((await send("/issuer/reserve", signed("reserve", { owner, roomId: id(), roomKey: key() }))).status).toBe(503);
  const removal = signed("remove", { owner, roomId: reservation!.roomId, slot: reservation!.slot });
  expect((await send("/issuer/remove", removal)).status).toBe(204);
  await admin.setEnabled(true);
});

it("takes the present and the next secret of the control-plane issuer while it changes, and only the ones it was given", async () => {
  const { relayIssuer } = await import("../../control-plane/src/remote-hosts/relay-issuer");
  const [present, next, other] = [1, 2, 3].map(() => relayIssuer(Buffer.from(id() + id()), "dev"));
  const now = { ISSUER_KEY: present.publicKeys.request, TICKET_PUBLIC_KEY: present.publicKeys.ticket };
  const both = { ...now, NEXT_ISSUER_KEY: next.publicKeys.request, NEXT_TICKET_PUBLIC_KEY: next.publicKeys.ticket };
  const room = async (service: typeof present) => {
    const owner = present.owner("account"), pair = ed25519.keygen(), roomId = id(), { body, proof } = service.request("reserve", owner, roomId, encode(pair.publicKey));
    const answer = await send("/issuer/reserve", { body, headers: { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)), "X-Zeros-Issuer-Proof": proof } });
    if (answer.status !== 200) return answer.status;
    const { reservation } = (await answer.json()) as { reservation: Reservation }, ticket = service.ticket(owner, reservation);
    return register({ Authorization: "Bearer " + ticket, "X-Zeros-Room-Proof": encode(ed25519.sign(registrationMessage(ticket), pair.secretKey)) });
  };
  for (const [bindings, taken] of [[now, [201, 401, 401]], [both, [201, 201, 401]], [{ ISSUER_KEY: both.NEXT_ISSUER_KEY, TICKET_PUBLIC_KEY: both.NEXT_TICKET_PUBLIC_KEY }, [401, 201, 401]]] as const) {
    await mf.dispose();
    await start("1", "dev", bindings);
    expect([await room(present), await room(next), await room(other)]).toEqual(taken);
  }
  // A next key that is also a ticket key closes the issuer's routes, as the present one does.
  await mf.dispose();
  await start("1", "dev", { ...both, NEXT_ISSUER_KEY: now.TICKET_PUBLIC_KEY });
  expect(await room(present)).toBe(404);
});

it("registers and removes a room with requests and tickets signed by the control-plane issuer", async () => {
  // The control plane deploys without this package; this is the contract between the two copies.
  const { relayIssuer } = await import("../../control-plane/src/remote-hosts/relay-issuer");
  const service = relayIssuer(Buffer.from(id() + id()), "dev");
  await mf.dispose();
  await start("1", "dev", { ISSUER_KEY: service.publicKeys.request, TICKET_PUBLIC_KEY: service.publicKeys.ticket });
  const owner = service.owner("account");
  const pair = ed25519.keygen(), roomId = id(), roomKey = encode(pair.publicKey);
  const { body, proof } = service.request("reserve", owner, roomId, roomKey);
  const headers = { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)), "X-Zeros-Issuer-Proof": proof };
  const reply = (await (await send("/issuer/reserve", { body, headers })).json()) as { status: string; reservation: Reservation };
  expect(reply).toMatchObject({ status: "issued", reservation: { owner, roomId, roomKey } });
  const ticket = service.ticket(owner, reply.reservation);
  const proofs = { Authorization: "Bearer " + ticket, "X-Zeros-Room-Proof": encode(ed25519.sign(registrationMessage(ticket), pair.secretKey)) };
  expect(await register(proofs)).toBe(201);
  expect(await register(proofs)).toBe(204);
  expect(await register({ ...proofs, Authorization: "Bearer " + service.ticket(service.owner("other"), reply.reservation) })).toBe(401);
  const usage = service.request("usage", owner, roomId, reply.reservation.slot);
  const seen = await send("/issuer/usage", { body: usage.body, headers: {
    "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(usage.body)), "X-Zeros-Issuer-Proof": usage.proof } });
  expect(await seen.json()).toEqual({ counterId: expect.any(String), messages: 0, bytes: 0 });
  const removal = service.request("remove", owner, roomId, reply.reservation.slot);
  const removed = await send("/issuer/remove", { body: removal.body, headers: {
    "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(removal.body)), "X-Zeros-Issuer-Proof": removal.proof } });
  expect(removed.status).toBe(204);
  expect(await register(proofs)).toBe(401);
});

it("reads only the signed room and slot, across a restart and a new room of the same name", async () => {
  await mf.dispose();
  const restart = () => start("1", "dev", { ISSUER_KEY: requesterKey });
  await restart();
  const s = await setup(), { owner, roomId, slot } = s;
  const fields = { owner, roomId, slot };
  const path = "/issuer/usage";
  const read = (changes = {}) => send(path, signed("usage", { ...fields, ...changes }));
  try {
    const first = signed("usage", fields);
    const result = await send(path, first);
    expect(result.status).toBe(200);
    expect(result.headers.get("Cache-Control")).toBe("no-store");
    const empty = await result.json() as { counterId: string };
    expect(empty).toEqual({ counterId: expect.any(String), messages: 0, bytes: 0 });
    expect((await send(path, first)).status).not.toBe(200);
    expect((await read({ owner: key() })).status).not.toBe(200);
    expect((await read({ slot: id() })).status).not.toBe(200);
    expect((await send(path, signed("remove", fields))).status).toBe(401);
    expect((await send(path, signed("usage", fields, { at: Date.now() - 60000 }))).status).toBe(401);
    const h = hostCarrier(s), a = await stream(s, h);
    a.hostWire.write(frame(80, 1));
    await settled(() => a.received.frames === 1, a.notices, h.notices);
    const sent = await (await read()).json() as { messages: number; bytes: number };
    expect(sent).toMatchObject({ counterId: empty.counterId });
    expect(sent.messages).toBeGreaterThan(0);
    expect(sent.bytes).toBeGreaterThan(80);
    s.host.socket.close();
    await expect.poll(async () => (await (await read()).json())).toEqual(sent);
    await mf.dispose();
    await restart();
    expect(await (await read()).json()).toEqual(sent);
    expect((await send("/issuer/remove", signed("remove", fields))).status).toBe(204);
    const pair = s.pair;
    const next = (await reserve(owner, roomId, encode(pair.publicKey))).reservation!;
    expect(await register(registration(next, pair))).toBe(201);
    expect((await read()).status).not.toBe(200);
    expect(await (await read({ slot: next.slot })).json()).toEqual({ counterId: expect.not.stringMatching(empty.counterId), messages: 0, bytes: 0 });
  } finally {
    for (const wire of wires.splice(0)) wire.destroy();
  }
});
