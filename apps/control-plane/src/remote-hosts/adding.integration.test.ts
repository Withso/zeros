import { generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { AuthedUser } from "../auth.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { REMOTE_ADDING_CONTEXTS, REMOTE_ADDING_LIMITS, remoteAddingDigest } from "./adding-contract.js";
import { ADDING_CHANNEL, RemoteMachineAdding } from "./adding.js";
import { directorySigner } from "./directory-signer.js";
import { remoteMachineHostProof } from "./machine-contract.js";
import { ADDING_PATHS, createRemoteDirectoryRoute, createRemoteMachineRoutes } from "./machine-routes.js";
import { RemoteMachineSignals } from "./machine-signals.js";
import { RemoteMachines } from "./machines.js";
import { purgeRemoved } from "./removed.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const pair = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { key: publicKey.export({ format: "jwk" }).x!, privateKey };
};
const signed = (text: string, key: KeyObject) => sign(null, Buffer.from(text, "utf8"), key).toString("base64url");
const random = () => randomBytes(32).toString("base64url");

suite("adding one's own computer without a line", () => {
  let pool: pg.Pool, listening: pg.Pool, signals: RemoteMachineSignals;
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 });
    listening = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 });
    signals = new RemoteMachineSignals(listening, [ADDING_CHANNEL]);
    await signals.start();
  });
  afterAll(async () => { await signals.stop(); await listening.end(); await pool.end(); });
  beforeEach(async () => { await resetMigratedTestDatabase(pool); });

  async function setup(holdMs = 0) {
    const machines = new RemoteMachines(pool, directorySigner([{ sequence: 1, secret: randomBytes(32) }]), signals, { holdMs: 0 });
    const adding = new RemoteMachineAdding(pool, signals, { holdMs });
    const person = async (staff: string | null = "developer") => {
      const id = randomUUID();
      await pool.query("INSERT INTO users(id, email, display_name, staff_role) VALUES ($1, $2, 'Priya', $3)", [id, `${id}@example.test`, staff]);
      return id;
    };
    const priya = await person(), sam = await person();
    let actor = priya;
    const app = new Hono();
    app.route("/", createRemoteDirectoryRoute(machines, undefined, adding));
    app.use("*", async (c, next) => { c.set("user", { id: actor } as AuthedUser); await next(); });
    app.route("/", createRemoteMachineRoutes(machines, undefined, adding));
    const post = async (path: string, body: unknown) => {
      const reply = await app.request(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }), text = await reply.text();
      const value = text ? JSON.parse(text) as Record<string, any> : null;
      return { status: reply.status, body: value, code: value?.error?.code as string | undefined };
    };
    const enroll = async (who: string, organizationId: string | null = null) => {
      const host = { ...pair(), hostId: randomUUID(), profileId: randomUUID() }, at = Date.now();
      const { machineId } = await machines.enroll(who, { organizationId, hostId: host.hostId, profileId: host.profileId, hostKey: host.key, name: "studio", at,
        signature: signed(remoteMachineHostProof({ accountId: who, organizationId, hostId: host.hostId, profileId: host.profileId, at }), host.privateKey) });
      const listening = random(), says = (context: string, value: object, by = host) => {
        const payload = JSON.stringify({ hostId: host.hostId, profileId: host.profileId, ...value });
        return { payload, keyId: "k".repeat(16), signature: signed(`${context}\0${payload}`, by.privateKey) };
      };
      return {
        host, machineId, listening, listen: (by = host, number = listening) => post(ADDING_PATHS.listen, says(REMOTE_ADDING_CONTEXTS.listen, { listening: number }, by)),
        answer: (wish: string, answer: object = { state: "invited", sealed: "c2VhbGVk" }) => post(ADDING_PATHS.answer, says(REMOTE_ADDING_CONTEXTS.answer, { wish, answer })),
      };
    };
    const studio = await enroll(priya), mac = pair();
    const wish = (change: Record<string, unknown> = {}, device = mac, to = studio) => {
      const payload = JSON.stringify({ machineId: to.machineId, hostId: to.host.hostId, profileId: to.host.profileId, accountId: actor, deviceKey: device.key, deviceName: "Priya’s MacBook", sealKey: random(), listening: to.listening, ...change });
      return { payload, keyId: "k".repeat(16), signature: signed(`${REMOTE_ADDING_CONTEXTS.wish}\0${payload}`, device.privateKey) };
    };
    const at = (machineId = studio.machineId) => `/v1/remote-hosts/machines/${machineId}/adding`;
    return {
      post, adding, machines, person, priya, sam, studio, mac, wish, enroll, as: (who: string) => { actor = who; },
      ask: (statement = wish(), machineId = studio.machineId) => post(at(machineId), statement), wait: (id: string) => post(`${at()}/wait`, { id }), cancel: (id: string) => post(`${at()}/cancel`, { id }),
      rows: async () => (await pool.query("SELECT id, wish, answer FROM remote_machine_wishes ORDER BY created_at")).rows as { id: string; wish: unknown; answer: unknown }[],
      number: async () => { const reply = await app.request(at()); return { status: reply.status, body: await reply.json() as Record<string, any> }; },
      later: (ms: number) => pool.query("UPDATE remote_machine_wishes SET created_at = created_at - make_interval(secs => $1)", [ms / 1000]),
    };
  }

  it("carries the wish to the computer that listens and its answer back, once, and keeps neither", async () => {
    const w = await setup(5_000), listening = w.studio.listen();
    await expect.poll(async () => (await pool.query("SELECT 1 FROM remote_machine_listening")).rowCount).toBe(1);
    const statement = w.wish(), { status, body } = await w.ask(statement);
    expect([status, body]).toEqual([201, { id: remoteAddingDigest(statement.payload) }]);
    expect((await listening).body).toEqual({ wish: statement });
    const waiting = w.wait(body!.id), from = performance.now();
    expect((await w.studio.answer(body!.id)).status).toBe(204);
    const { body: got } = await waiting;
    // Told at once, and not when its question ends.
    expect(performance.now() - from).toBeLessThan(3_000);
    expect(got).toMatchObject({ state: "answered" });
    expect(JSON.parse(got!.answer.payload)).toMatchObject({ wish: body!.id, answer: { state: "invited", sealed: "c2VhbGVk" } });
    expect(await w.rows()).toEqual([{ id: body!.id, wish: null, answer: null }]);
    expect((await w.wait(body!.id)).status).toBe(404);
    expect((await w.studio.answer(body!.id)).status).toBe(404);
  });

  it("listens beside the same computer's question for its list of people", async () => {
    const w = await setup(5_000), list = signals.open({ machineId: w.studio.machineId, organizationId: null, ownerId: w.priya });
    const listening = w.studio.listen();
    await expect.poll(async () => (await pool.query("SELECT 1 FROM remote_machine_listening")).rowCount).toBe(1);
    expect(list.over()).toBe(false);
    await w.ask();
    expect((await listening).body!.wish).not.toBeNull();
    list.close();
  });

  it("asks nobody unless the computer listens now", async () => {
    const w = await setup();
    expect([(await w.ask()).code, (await w.number()).status]).toEqual(["machine_not_listening", 409]);
    await w.studio.listen();
    expect((await w.number()).body).toEqual({ listening: w.studio.listening });
    await pool.query("UPDATE remote_machine_listening SET heard_at = heard_at - make_interval(secs => $1)", [REMOTE_ADDING_LIMITS.hereMs / 1000]);
    expect((await w.ask()).code).toBe("machine_not_listening");
    await w.studio.listen();
    expect((await w.ask()).status).toBe(201);
    // Setup began anew, so a wish from before counts no more.
    await w.studio.listen(w.studio.host, random());
    expect((await w.ask()).code).toBe("machine_not_listening");
  });

  it("takes a wish only for one's own computer, for oneself and from the device that signed it", async () => {
    const w = await setup();
    await w.studio.listen();
    const { statement } = { statement: w.wish() };
    for (const [wrong, code] of [[w.wish({ accountId: w.sam }), "invalid_request"], [w.wish({ machineId: randomUUID() }), "invalid_request"], [w.wish({ hostId: randomUUID() }), "invalid_request"],
      [w.wish({ profileId: randomUUID() }), "invalid_request"], [w.wish({ deviceKey: pair().key }), "machine_proof_invalid"], [{ ...statement, payload: statement.payload.replace("MacBook", "Macbook") }, "machine_proof_invalid"],
      [w.wish({ listening: random() }), "machine_not_listening"], [w.wish({ extra: 1 }), "invalid_request"]] as const) expect((await w.ask(wrong)).code).toBe(code);
    w.as(w.sam);
    expect([(await w.ask(w.wish())).status, (await w.number()).status]).toEqual([404, 404]);
    expect(await w.rows()).toEqual([]);
    w.as(w.priya);
    const { body } = await w.ask();
    w.as(w.sam);
    expect((await w.wait(body!.id)).status).toBe(404);
    await w.cancel(body!.id);
    expect((await w.rows())[0]!.wish).not.toBeNull();
    // Another computer of the same person answers for this one.
    const other = await w.enroll(w.priya);
    expect((await other.answer(body!.id)).status).toBe(404);
    expect((await w.studio.listen(pair() as never)).code).toBe("machine_proof_invalid");
  });

  it("isn't for an organization's computer, or one that was removed", async () => {
    const w = await setup(), org = randomUUID();
    await pool.query("INSERT INTO organizations(id, slug, name, created_by) VALUES ($1, 'acme', 'Acme', $2)", [org, w.priya]);
    await pool.query("INSERT INTO organization_members(org_id, user_id, role) VALUES ($1, $2, 'owner')", [org, w.priya]);
    const theirs = await w.enroll(w.priya, org);
    expect((await theirs.listen()).code).toBe("not_personal");
    expect((await w.ask(w.wish({}, w.mac, theirs), theirs.machineId)).status).toBe(404);
    await w.studio.listen();
    await w.machines.release(w.priya, w.studio.machineId);
    expect([(await w.ask()).status, (await w.studio.listen()).code]).toEqual([404, "machine_released"]);
  });

  it("lets one device in at a time, which may start again, and three wishes within ten minutes", async () => {
    const w = await setup(), another = pair();
    await w.studio.listen();
    const first = (await w.ask()).body!.id as string;
    expect((await w.ask(w.wish({}, another))).code).toBe("machine_adding_another");
    const second = (await w.ask()).body!.id as string;
    expect([(await w.wait(first)).status, (await w.wait(second)).body]).toEqual([404, { state: "waiting" }]);
    await w.cancel(second);
    expect((await w.ask(w.wish({}, another))).status).toBe(201);
    expect((await w.ask(w.wish({}, another))).code).toBe("machine_wishes_limit");
    await w.later(REMOTE_ADDING_LIMITS.lifeMs);
    expect((await w.studio.listen()).body).toEqual({ wish: null });
    expect(await w.rows()).toEqual([]);
    expect((await w.ask()).status).toBe(201);
  });

  it("tells the device when the computer stops waiting before it has answered", async () => {
    const w = await setup(200);
    await w.studio.listen();
    const { id } = (await w.ask()).body!;
    expect((await w.wait(id)).body).toEqual({ state: "waiting" });
    await pool.query("UPDATE remote_machine_listening SET heard_at = heard_at - make_interval(secs => $1)", [REMOTE_ADDING_LIMITS.hereMs / 1000]);
    expect((await w.wait(id)).code).toBe("machine_not_listening");
    // It took the wish with it, and answers now.
    await w.studio.answer(id);
    expect((await w.wait(id)).body!.state).toBe("answered");
    // Setup began anew: this wish names the time before.
    await w.studio.listen();
    const { id: next } = (await w.ask()).body!;
    await w.studio.listen(w.studio.host, random());
    expect((await w.wait(next)).code).toBe("machine_not_listening");
  });

  it("keeps the answer for a device whose question ended before it, and doesn't count a computer that has gone as listening", async () => {
    const w = await setup(5_000), gone = AbortSignal.abort(), listening = w.studio.listen();
    await expect.poll(async () => (await pool.query("SELECT 1 FROM remote_machine_listening")).rowCount).toBe(1);
    const { id } = (await w.ask()).body!;
    await listening;
    await w.studio.answer(id);
    expect(await w.adding.wait(w.priya, w.studio.machineId, id, gone)).toEqual({ state: "waiting" });
    expect((await w.wait(id)).body!.state).toBe("answered");
    const { rows: [machine] } = await pool.query("SELECT * FROM remote_machines WHERE id = $1", [w.studio.machineId]), heard = async () => (await pool.query("SELECT heard_at FROM remote_machine_listening")).rows;
    const before = await heard();
    await w.adding.listen(machine, { listening: w.studio.listening }, gone);
    expect(await heard()).toEqual(before);
  });

  it("hands out nothing that is older than ten minutes, and keeps it no longer, also when nobody asks again", async () => {
    const w = await setup();
    await w.studio.listen();
    const { id } = (await w.ask()).body!;
    await w.studio.answer(id);
    // Answered, so the computer isn't asked for it again.
    expect((await w.studio.listen()).body).toEqual({ wish: null });
    await purgeRemoved(pool);
    expect(await w.rows()).toHaveLength(1);
    await w.later(REMOTE_ADDING_LIMITS.lifeMs);
    expect((await w.wait(id)).status).toBe(404);
    await purgeRemoved(pool);
    expect(await w.rows()).toEqual([]);
  });

  it("brings the computer's own part and a device together, and gains nothing by exchanging what it carries", async () => {
    const root = new URL("../../../../", import.meta.url), load = (path: string) => import(new URL(path, root).href);
    const { HostAdding } = await load("apps/desktop/src/engine/host/adding.ts"), { openForWish } = await load("packages/protocol/src/remote-adding.ts"), { generateEphemeralKeyPair } = await load("packages/protocol/src/crypto/primitives.ts");
    const w = await setup(5_000), { host, machineId } = w.studio, invited: string[] = [], answers: number[] = [];
    let carried: unknown, exchange = (wish: unknown) => wish;
    const adding = new HostAdding({
      identity: { hostId: host.hostId, profileId: host.profileId }, signer: { publicKey: host.key, sign: (message: Uint8Array) => sign(null, message, host.privateKey).toString("base64url") },
      machine: () => ({ machineId, ownerId: w.priya }), busy: () => false, invite: async () => { invited.push(`secret-${invited.length}`); return { invitationId: invited.at(-1)! }; },
      server: {
        listen: async (question: unknown) => { const { body } = await w.post(ADDING_PATHS.listen, question); return body!.wish ? { wish: exchange(carried = body!.wish) } : body; },
        answer: async (statement: unknown) => { answers.push((await w.post(ADDING_PATHS.answer, statement)).status); },
      },
    });
    /** Its number once setup has begun anew. */
    const number = async (before?: string) => {
      let listening = before;
      await expect.poll(async () => listening = (await w.number()).body.listening ?? before).not.toBe(before);
      return listening!;
    };
    try {
      adding.listen();
      const first = await number(), once = generateEphemeralKeyPair(), statement = w.wish({ listening: first, sealKey: Buffer.from(once.publicKey).toString("base64url") });
      const { body } = await w.ask(statement), { body: got } = await w.wait(body!.id);
      expect(openForWish(JSON.parse(got!.answer.payload).answer.sealed, statement.payload, once.secretKey)).toBe('{"invitationId":"secret-0"}');
      await expect.poll(() => adding.listen()).toMatchObject({ state: "asked", name: "Priya’s MacBook" });
      // A device of the server's own, in the place of hers: the invitation is sealed for that one, and hers can't open it.
      const theirs = pair();
      exchange = wish => { const said = JSON.parse((wish as { payload: string }).payload); return w.wish({ ...said, deviceKey: theirs.key, sealKey: Buffer.from(generateEphemeralKeyPair().publicKey).toString("base64url") }, theirs); };
      adding.listen();
      const second = await number(first);
      await w.ask(w.wish({ listening: second }));
      await expect.poll(() => invited.length).toBe(2);
      // The answer is for that wish, and this server knows only hers.
      await expect.poll(() => answers.at(-1)).toBe(404);
      // A wish from before is no use either: it names another time that the computer listened.
      const old = carried;
      exchange = () => old;
      await expect.poll(() => adding.listen()?.state).toBe("asked");
      await pool.query("DELETE FROM remote_machine_wishes");
      adding.listen();
      await w.ask(w.wish({ listening: await number(second) }));
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(invited).toHaveLength(2);
    } finally { adding.stop(); }
  });
});
