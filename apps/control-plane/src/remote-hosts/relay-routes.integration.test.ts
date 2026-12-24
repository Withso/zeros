import { generateKeyPairSync, randomBytes, randomUUID, verify, createPublicKey } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AuthedUser } from "../auth.js";
import { withSystemTx } from "../db.js";
import { seedCredentialOwner } from "../agent-credentials/test-fixtures.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { relayIssuer } from "./relay-issuer.js";
import { createRelayIssuerRoutes } from "./relay-routes.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const id = (bytes: number) => randomBytes(bytes).toString("base64url");
const raw = (key: string) => createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key }, format: "jwk" });

suite("the Dev preview's Relay issuer", () => {
  let pool: pg.Pool;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 }); });
  afterAll(() => pool.end());
  beforeEach(async () => { await resetMigratedTestDatabase(pool); });

  async function setup() {
    const { userId } = await seedCredentialOwner(pool);
    const sessionId = randomUUID();
    const accountRevision = await withSystemTx(pool, async tx => {
      await tx.query(`INSERT INTO auth_sessions(provider_session_id,provider_sub,user_id,client_kind,last_token_expires_at)
        VALUES($1,$2,$3,'desktop',now()+interval '1 hour')`, [sessionId, "workos|" + userId, userId]);
      return Number((await tx.query("SELECT auth_revision FROM users WHERE id=$1", [userId])).rows[0].auth_revision);
    });
    let now = Date.now();
    const user = {
      id: userId, accountRevision, accountStatus: "active", staffRole: "developer",
      identity: { provider: "workos", subject: "workos|" + userId },
      authentication: { sessionId, clientKind: "desktop", authTime: null, tokenExpiresAt: Math.floor(now / 1000) + 3600 },
    } as unknown as AuthedUser;
    const issuer = relayIssuer(randomBytes(32), "staging", () => now);
    let actor: AuthedUser | undefined = user;
    const app = new Hono();
    app.use("*", async (c, next) => { if (actor) c.set("user", actor); await next(); });
    app.route("/", createRelayIssuerRoutes({ pool, issuer, now: () => now }));
    const post = (path: string, body: unknown, type = "application/json") => app.request("/v1/remote-hosts/relay/" + path, {
      method: "POST", body: JSON.stringify(body), headers: { "content-type": type },
    });
    return {
      user, userId, sessionId, issuer, post, app,
      act: (next: AuthedUser | undefined) => { actor = next; },
      advance: (ms: number) => { now += ms; }, now: () => now,
    };
  }

  it("signs a reservation for the account's own owner and a ticket after checking the session again", async () => {
    const w = await setup();
    const { roomKey } = { roomKey: generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x! };
    const roomId = id(16);
    const reserved = await w.post("reserve", { roomId, roomKey });
    expect(reserved.status).toBe(200);
    expect(reserved.headers.get("cache-control")).toBe("no-store");
    const { request } = await reserved.json() as { request: { body: string; proof: string } };
    const body = JSON.parse(request.body);
    expect(body).toMatchObject({ v: 1, action: "reserve", environment: "staging", owner: w.issuer.owner(w.userId), roomId, roomKey });
    expect(request.body).not.toContain(w.userId);
    expect(verify(null, Buffer.from("zeros.relay.v1/issuer\0" + request.body), raw(w.issuer.publicKeys.request),
      Buffer.from(request.proof, "base64url"))).toBe(true);

    const slot = id(16);
    const reservation = { roomId, roomKey, slot, issuedAt: w.now() };
    w.advance(1000);
    const issued = await w.post("ticket", reservation);
    expect(issued.status).toBe(200);
    expect(await issued.json()).toEqual({
      ticket: w.issuer.ticket(w.issuer.owner(w.userId), reservation), expiresAt: reservation.issuedAt + 600_000,
    });
    expect((await w.post("ticket", { ...reservation, issuedAt: w.now() - 60_000 })).status).toBe(400);
    expect((await w.post("ticket", { ...reservation, issuedAt: w.now() + 6_000 })).status).toBe(400);

    const removal = await w.post("remove", { roomId, slot });
    expect(removal.status).toBe(200);
    const removeRequest = (await removal.json() as { request: { body: string } }).request;
    expect(JSON.parse(removeRequest.body)).toMatchObject({ action: "remove", owner: w.issuer.owner(w.userId), roomId, slot });

    const keys = await w.app.request("/v1/remote-hosts/relay/issuer");
    expect(await keys.json()).toEqual({ environment: "staging", requestKey: w.issuer.publicKeys.request, ticketKey: w.issuer.publicKeys.ticket });
  });

  it("refuses a ticket once the session, account revision or staff role changes after reservation", async () => {
    const w = await setup();
    const reservation = () => ({ roomId: id(16), roomKey: id(32), slot: id(16), issuedAt: w.now() });
    const revision = async () => Number((await pool.query("SELECT auth_revision FROM users WHERE id=$1", [w.userId])).rows[0].auth_revision);
    expect((await w.post("ticket", reservation())).status).toBe(200);
    await pool.query("UPDATE users SET staff_role=NULL WHERE id=$1", [w.userId]);
    expect((await w.post("ticket", reservation())).status).toBe(403);
    // A regrant moves the revision again, so the earlier session's admission stays stale.
    await pool.query("UPDATE users SET staff_role='platform_owner' WHERE id=$1", [w.userId]);
    expect((await w.post("ticket", reservation())).status).toBe(403);
    w.act({ ...w.user, accountRevision: await revision() });
    expect((await w.post("ticket", reservation())).status).toBe(200);
    // A cached admission can still name a staff role the account no longer has.
    await pool.query("UPDATE users SET staff_role='support_admin' WHERE id=$1", [w.userId]);
    w.act({ ...w.user, accountRevision: await revision() });
    expect((await w.post("ticket", reservation())).status).toBe(403);
    await pool.query("UPDATE users SET staff_role='developer' WHERE id=$1", [w.userId]);
    w.act({ ...w.user, accountRevision: await revision() });
    expect((await w.post("ticket", reservation())).status).toBe(200);
    await pool.query("UPDATE auth_sessions SET status='revoked',revoked_at=now() WHERE provider_session_id=$1", [w.sessionId]);
    expect((await w.post("ticket", reservation())).status).toBe(403);
  });

  it("notes the room of a computer it tickets, and gives a removed one neither a reservation nor a ticket", async () => {
    const w = await setup(), hosts = [0, 1].map(() => ({ hostId: randomUUID(), profileId: randomUUID() }));
    const enroll = async (host: typeof hosts[number], owner = w.userId) => (await withSystemTx(pool, tx => tx.query(`INSERT INTO remote_machines
      (id, owner_user_id, host_id, profile_id, host_key, name, offline_history) VALUES ($1, $2, $3, $4, $5, 'Mac', 'allowed') RETURNING id`,
    [randomUUID(), owner, host.hostId, host.profileId, id(32)]))).rows[0].id as string;
    const rooms = async () => new Map((await pool.query("SELECT id, room_id, room_slot FROM remote_machines")).rows.map(row => [row.id, [row.room_id, row.room_slot]]));
    const room = { roomId: Buffer.from(randomBytes(16)).toString("base64url"), roomKey: id(32) };
    const both = async (machine: unknown, slot = id(16)) => [(await w.post("reserve", { ...room, machine })).status,
      (await w.post("ticket", { ...room, slot, issuedAt: w.now(), machine })).status];
    // One Zeros doesn't know is as before.
    expect(await both(hosts[0])).toEqual([200, 200]);
    const first = await enroll(hosts[0]!), second = await enroll(hosts[1]!), slot = id(16);
    expect((await w.post("reserve", { ...room, machine: hosts[0] })).status).toBe(200);
    expect((await rooms()).get(first)).toEqual([null, null]);
    expect(await both(hosts[0], slot)).toEqual([200, 200]);
    expect((await rooms()).get(first)).toEqual([room.roomId, slot]);
    expect(await both(hosts[1], slot)).toEqual([200, 200]);
    expect([...(await rooms()).entries()].sort()).toEqual([[first, [null, null]], [second, [room.roomId, slot]]].sort());
    await pool.query("UPDATE remote_machines SET released_at = now(), name = NULL WHERE id = $1", [second]);
    for (const [path, body] of [["reserve", room], ["ticket", { ...room, slot: id(16), issuedAt: w.now() }]] as const) {
      const refused = await w.post(path, { ...body, machine: hosts[1] });
      expect([refused.status, await refused.json()]).toEqual([410, { ok: false, error: { code: "machine_released" } }]);
      expect((await w.post(path, body)).status).toBe(200);
    }
    expect((await rooms()).get(second)).toEqual([room.roomId, slot]);
    const again = await enroll(hosts[1]!);
    expect(await both(hosts[1], slot)).toEqual([200, 200]);
    expect((await rooms()).get(again)).toEqual([room.roomId, slot]);
    expect((await w.post("reserve", { ...room, machine: { ...hosts[0], name: "x" } })).status).toBe(400);
    const { userId: stranger } = await seedCredentialOwner(pool), theirs = { hostId: randomUUID(), profileId: randomUUID() };
    await enroll(theirs, stranger);
    await pool.query("UPDATE remote_machines SET released_at = now(), name = NULL WHERE owner_user_id = $1", [stranger]);
    expect(await both(theirs)).toEqual([200, 200]);
  });

  it("serves only an active staff session, with JSON bodies of the exact shape", async () => {
    const w = await setup();
    const valid = { roomId: id(16), roomKey: id(32) };
    expect((await w.post("reserve", valid, "text/plain")).status).toBe(415);
    for (const body of [{ ...valid, owner: id(32) }, { roomId: id(15), roomKey: valid.roomKey }, { roomId: valid.roomId },
      { ...valid, roomKey: w.issuer.publicKeys.ticket }, { ...valid, roomKey: w.issuer.publicKeys.request }, "x".repeat(2000)])
      expect((await w.post("reserve", body)).status).toBe(400);
    expect((await w.post("remove", { roomId: valid.roomId, slot: "short" })).status).toBe(400);
    for (const actor of [undefined, { ...w.user, accountStatus: "suspended" }, { ...w.user, authentication: { ...w.user.authentication, sessionId: null } }]) {
      w.act(actor as AuthedUser | undefined);
      expect((await w.post("reserve", valid)).status).toBe(403);
      expect((await w.app.request("/v1/remote-hosts/relay/issuer")).status).toBe(403);
    }
    // The role is the account's now, whatever a cached sign-in says. Without it a room can still be given back.
    w.act(w.user);
    for (const role of [null, "support_admin"]) {
      await pool.query("UPDATE users SET staff_role=$2 WHERE id=$1", [w.userId, role]);
      const refused = await w.post("reserve", valid);
      expect([refused.status, await refused.json()]).toEqual([403, { error: { code: "remote_machines_not_available", message: "Your account can't connect computers yet." } }]);
      expect((await w.app.request("/v1/remote-hosts/relay/issuer")).status).toBe(403);
      expect((await w.post("remove", { roomId: valid.roomId, slot: id(16) })).status).toBe(200);
    }
  });
});
