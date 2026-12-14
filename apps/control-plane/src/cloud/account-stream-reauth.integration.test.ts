import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { exportJWK, generateKeyPair, SignJWT, type KeyLike } from "jose";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { AUTH_CLAIM_NAMESPACE } from "../auth-token-contract.js";
import type { Config } from "../config.js";
import { withSystemTx } from "../db.js";
import { postgresNotificationSubscription, type PostgresNotificationSubscription } from "../postgres-notifications.js";
import { startSessionVerdicts, type SessionVerdictRuntime } from "../session-verdicts.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { ACCOUNT_STREAM_PATH, ACCOUNT_STREAM_PROTOCOL, type AccountStreamServerFrame } from "./account-stream-contract.js";
import { createAccountStream } from "./account-stream-runtime.js";
import type { AuthedUser } from "../auth.js";
import { AccountStreamStore } from "./account-stream-authority.js";
import { accountStreamSubscription, type AccountStream } from "./account-stream.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const ISSUER = "https://identity.example.test/user_management/client_desktop", AUDIENCE = "https://api.example.test";
const budget = JSON.parse(readFileSync(new URL("./db-budget.json", import.meta.url), "utf8")) as
  { accountStream: Record<string, { transactions: number; statements: number }> };
type Client = { ws: WebSocket; frames: AccountStreamServerFrame[]; closed: Promise<{ code: number; reason: string }> };

// reauth-v1 (CLOUD_V2_ACCOUNT_STREAM_REAUTH) through the real bearer verification, AUTH_SESSION_VERDICTS and PostgreSQL:
// a renewal on the open socket, what it costs, and what still ends the socket.
database("account stream reauthentication through PostgreSQL", () => {
  let pool: pg.Pool, listenerPool: pg.Pool, proofPool: pg.Pool, jwks: Server, privateKey: KeyLike, otherKey: KeyLike, config: Config;
  let stream: AccountStream, server: Server, listener: PostgresNotificationSubscription, sessions: SessionVerdictRuntime | undefined, port = 0;
  const apiClients = new Set<pg.Client>(), listenerSessions: pg.PoolClient[] = [];
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 });
    pool.on("connect", client => apiClients.add(client as pg.Client));
    listenerPool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 3 });
    listenerPool.on("acquire", client => listenerSessions.push(client));
    proofPool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 });
    const keys = await generateKeyPair("RS256");
    privateKey = keys.privateKey; otherKey = (await generateKeyPair("RS256")).privateKey;
    const jwk = { ...await exportJWK(keys.publicKey), kid: "test", alg: "RS256", use: "sig" };
    jwks = createServer((_, response) => { response.setHeader("content-type", "application/json"); response.end(JSON.stringify({ keys: [jwk] })); });
    await new Promise<void>(resolve => jwks.listen(0, "127.0.0.1", resolve));
    config = { auth: { provider: "workos", issuer: ISSUER, jwksUrl: `http://127.0.0.1:${(jwks.address() as AddressInfo).port}/jwks`,
      audience: AUDIENCE, webClientId: "client_web", desktopClientId: "client_desktop" } } as unknown as Config;
  });
  beforeEach(() => resetMigratedTestDatabase(pool));
  afterEach(async () => {
    stream?.close(); await listener?.stop(); await sessions?.stop(); sessions = undefined;
    await new Promise<void>(resolve => server ? server.close(() => resolve()) : resolve());
  });
  afterAll(async () => {
    await new Promise(resolve => jwks.close(resolve));
    await proofPool.end(); await listenerPool.end(); await pool.end();
  });

  /** One replica: the stream, its LISTEN session (with the sign-in channel reauth-v1 adds) and its upgrade server. */
  const replica = async (options: { reauth: boolean; renew?: boolean; verdicts?: boolean }) => {
    if (options.verdicts !== false) {
      sessions = startSessionVerdicts("on", listenerPool, { pool: proofPool, intervalMs: 300 }, { log: () => {}, error: () => {} });
      await vi.waitFor(() => expect(sessions!.healthy()).toBe(true), { timeout: 5_000 });
    }
    stream = createAccountStream(config, pool, { snapshots: async () => new Map() } as never,
      { receipts: false, renew: options.renew === true, reauth: options.reauth, wakes: "off" }, undefined, sessions?.verdicts);
    // As composition.ts wires it: with reauth-v1 the subscription proves it hears, on the same proof pool as the verdicts.
    listener = postgresNotificationSubscription(listenerPool, accountStreamSubscription(stream,
      { live: false, wakes: "off", reauth: options.reauth }, { pool: proofPool, intervalMs: 300 }));
    await listener.start();
    await vi.waitFor(() => expect(listener.healthy()).toBe(true));
    server = createServer();
    server.on("upgrade", (request, socket, head) => { if (!stream.handleUpgrade(request, socket, head)) socket.destroy(); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  };

  const person = () => ({ sub: `user_${randomUUID()}`, sid: `session_${randomUUID()}` });
  let renewal = 0;
  /** A new access token of the session: another jti and a later expiry. */
  const token = (who: { sub: string; sid: string }, options: { exp?: number; key?: KeyLike } = {}) => {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ sid: who.sid, client_id: "client_desktop", [`${AUTH_CLAIM_NAMESPACE}email`]: `${who.sub}@example.test`,
      [`${AUTH_CLAIM_NAMESPACE}email_verified`]: true })
      .setProtectedHeader({ alg: "RS256", kid: "test" }).setIssuer(ISSUER).setAudience(AUDIENCE).setSubject(who.sub)
      .setJti(randomUUID()).setIssuedAt(options.exp ? options.exp - 300 : now).setExpirationTime(options.exp ?? now + 300 + ++renewal)
      .sign(options.key ?? privateKey);
  };
  const open = async (bearer: string): Promise<Client> => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${ACCOUNT_STREAM_PATH}`, ACCOUNT_STREAM_PROTOCOL, { headers: { authorization: `Bearer ${bearer}` } });
    const client: Client = { ws, frames: [], closed: new Promise(resolve => ws.on("close", (code, reason) => resolve({ code, reason: reason.toString() }))) };
    ws.on("message", data => client.frames.push(JSON.parse(data.toString())));
    await new Promise((resolve, reject) => { ws.on("open", resolve); ws.on("error", reject); });
    await vi.waitFor(() => expect(client.frames.some(frame => frame.type === "ready")).toBe(true));
    return client;
  };
  let request = 0;
  /** Sends a fresh token in-band and resolves with the answer (`renewed`/`reauthenticated`) or the close. */
  const renew = async (client: Client, bearer: string, type: "renew" | "reauthenticate" = "reauthenticate") => {
    const id = `r${++request}`;
    client.ws.send(JSON.stringify({ type, id, token: bearer }));
    return Promise.race([client.closed, vi.waitFor(() => {
      const answer = client.frames.find(frame => (frame.type === "renewed" || frame.type === "reauthenticated") && frame.id === id);
      expect(answer).toBeDefined();
      return answer!;
    }, { timeout: 5_000 })]);
  };
  /** Transactions and statements the API pool runs (not the LISTEN or proof sessions). */
  const counted = async (run: () => Promise<unknown>) => {
    const query = pg.Client.prototype.query;
    const seen = { transactions: 0, statements: 0 };
    const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      if (apiClients.has(this)) {
        const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string } | undefined)?.text ?? "";
        if (/^BEGIN\b/i.test(text)) seen.transactions += 1;
        else if (!/^(COMMIT|ROLLBACK|SAVEPOINT|RELEASE)\b/i.test(text)) seen.statements += 1;
      }
      return (query as (...values: unknown[]) => unknown).apply(this, args);
    } as never);
    try { await run(); await new Promise(resolve => setTimeout(resolve, 100)); } finally { spy.mockRestore(); }
    return seen;
  };
  /**
   * Returns once the stream has heard every sign-in hint committed so far and finished the session reads they queued,
   * so none is counted with what a test measures next. A hint naming nobody, notified last, arrives last: one LISTEN
   * session delivers in commit order.
   */
  const quiet = async () => {
    const heard = vi.spyOn(stream, "notice"), barrier = `u:${randomUUID()}`;
    try {
      await pool.query("SELECT pg_notify('zeros_sign_in', $1)", [barrier]);
      await vi.waitFor(() => expect(heard.mock.calls.some(([, payload]) => payload === barrier)).toBe(true), { timeout: 5_000 });
      const reads = stream as unknown as { sessionDraining: boolean; sessionQueue: Set<unknown>; sessionRetry?: unknown };
      await vi.waitFor(() => expect({ draining: reads.sessionDraining, queued: reads.sessionQueue.size, retry: !!reads.sessionRetry })
        .toEqual({ draining: false, queued: 0, retry: false }), { timeout: 5_000 });
    } finally { heard.mockRestore(); }
  };
  const revoke = (sid: string) => withSystemTx(pool, tx => tx.query(`UPDATE auth_sessions SET status='revoked', revoked_at=now(),
    revocation_reason='test' WHERE provider='workos' AND provider_session_id=$1`, [sid]));

  it("pins what one token renewal on an idle Mac's open socket costs, before and after", async () => {
    const measured: Record<string, { transactions: number; statements: number }> = {};
    // Before: renew-v1 runs the full database sign-in check for every new token.
    await replica({ reauth: false, renew: true, verdicts: false });
    let who = person(), client = await open(await token(who));
    await renew(client, await token(who), "renew");
    measured["account.renewal"] = await counted(async () => expect(await renew(client, await token(who), "renew")).toMatchObject({ type: "renewed" }));
    client.ws.close(); stream.close(); await listener.stop(); await new Promise<void>(resolve => server.close(() => resolve()));
    // After: reauth-v1 with AUTH_SESSION_VERDICTS. The first renewal reads and keeps the verdict; one within its bound reads nothing.
    await replica({ reauth: true });
    who = person(); client = await open(await token(who));
    measured["account.reauth(miss)"] = await counted(async () => expect(await renew(client, await token(who))).toMatchObject({ type: "reauthenticated" }));
    await expect.poll(async () => (await counted(async () => renew(client, await token(who)))).transactions, { timeout: 5_000 }).toBe(0);
    measured["account.reauth(kept)"] = await counted(async () => expect(await renew(client, await token(who))).toMatchObject({ type: "reauthenticated" }));
    const report = JSON.stringify(measured);
    expect(Object.keys(measured).sort(), report).toEqual(Object.keys(budget.accountStream).sort());
    for (const [name, ceiling] of Object.entries(budget.accountStream)) expect(measured[name], `${name}: ${report}`).toEqual(ceiling);
  }, 30_000);

  it("closes the socket at once when its session is revoked between renewals, through the sign-in hint", async () => {
    await replica({ reauth: true });
    const who = person(), client = await open(await token(who));
    expect(await renew(client, await token(who))).toMatchObject({ type: "reauthenticated" });
    await revoke(who.sid);
    expect(await client.closed).toEqual({ code: 4001, reason: "access_revoked" });
  });

  it("closes when the account is deactivated between renewals", async () => {
    await replica({ reauth: true });
    const who = person(), client = await open(await token(who));
    await withSystemTx(pool, tx => tx.query("UPDATE users SET auth_status='suspended' WHERE id=(SELECT user_id FROM auth_sessions WHERE provider_session_id=$1)", [who.sid]));
    expect(await client.closed).toEqual({ code: 4001, reason: "access_revoked" });
  });

  it.each([
    ["another session of the same person", (who: { sub: string; sid: string }) => token({ sub: who.sub, sid: `session_${randomUUID()}` })],
    ["another person", () => token(person())],
    ["an expired token", (who: { sub: string; sid: string }) => token(who, { exp: Math.floor(Date.now() / 1000) - 60 })],
    ["a token signed by another key", (who: { sub: string; sid: string }) => token(who, { key: otherKey })],
  ])("refuses %s with 4004", async (_name, next) => {
    await replica({ reauth: true });
    const who = person(), client = await open(await token(who));
    expect(await renew(client, await next(who))).toEqual({ code: 4004, reason: "reauth_refused" });
  });

  it("refuses the next renewal of a session revoked while the replica's own hint was lost", async () => {
    await replica({ reauth: true });
    const who = person(), client = await open(await token(who));
    expect(await renew(client, await token(who))).toMatchObject({ type: "reauthenticated" });
    // Only the stream's LISTEN session goes deaf: the session verdicts' own listener still hears the revocation.
    await listener.stop();
    await revoke(who.sid);
    await vi.waitFor(async () => expect((sessions!.verdicts.cache.size)).toBe(0));
    expect(await renew(client, await token(who))).toEqual({ code: 4004, reason: "reauth_refused" });
  });

  /** Each open socket's verified person, as the stream holds it. */
  const held = () => [...(stream as unknown as { people: Map<string, { streams: Set<{ user: AuthedUser }> }> }).people.values()]
    .flatMap(entry => [...entry.streams].map(value => value.user));

  it("reads many sockets' sessions in one statement, each as the single read answers it", async () => {
    await replica({ reauth: true, verdicts: false });
    const people = Array.from({ length: 5 }, person), clients: Client[] = [];
    for (const who of people) clients.push(await open(await token(who)));
    const users = held();
    expect(users).toHaveLength(5);
    const store = new AccountStreamStore(pool, { snapshots: async () => new Map() } as never, { receipts: false });
    const bySession = (sid: string) => users.find(value => value.authentication.sessionId === sid)!;
    await revoke(people[1]!.sid);
    await withSystemTx(pool, tx => tx.query("UPDATE users SET auth_status='suspended' WHERE id=$1", [bySession(people[2]!.sid).id]));
    for (const index of [1, 2]) expect(await clients[index]!.closed).toEqual({ code: 4001, reason: "access_revoked" });
    // The stream reads hinted people's sessions on this pool too (each sign-in, the revocation, the suspension).
    await quiet();
    const other = bySession(people[3]!.sid), cases: AuthedUser[] = [...users,
      { ...other, authentication: { ...other.authentication, clientKind: "web" } },
      { ...other, authentication: { ...other.authentication, sessionId: null } },
      { ...other, authentication: { ...other.authentication, tokenExpiresAt: Math.floor(Date.now() / 1000) - 1 } },
      { ...other, accountRevision: other.accountRevision + 1 }];
    const single = await Promise.all(cases.map(async value => (await store.read(value, [])).session));
    expect(single.filter(Boolean).length).toBeGreaterThan(0);
    expect(single.filter(value => !value).length).toBeGreaterThanOrEqual(4);
    let batched: boolean[] = [];
    const cost = await counted(async () => { batched = await store.sessions(cases); });
    expect(batched).toEqual(single);
    expect(cost).toEqual({ transactions: 1, statements: 1 });
    expect(await store.sessions([])).toEqual([]);
  });

  it("reads every socket's session in one transaction when its LISTEN session is regained", async () => {
    await replica({ reauth: true, verdicts: false });
    const people = Array.from({ length: 30 }, person), clients: Client[] = [];
    for (const who of people) clients.push(await open(await token(who)));
    await revoke(people[4]!.sid);
    await new Promise(resolve => setTimeout(resolve, 200));
    const cost = await counted(async () => {
      stream.notifications(false);
      stream.notifications(true);
      expect(await clients[4]!.closed).toEqual({ code: 4001, reason: "access_revoked" });
    });
    expect(cost).toEqual({ transactions: 1, statements: 1 });
    expect(clients.filter(client => client.ws.readyState === WebSocket.OPEN)).toHaveLength(29);
  }, 30_000);

  it("closes a revoked socket once a deaf LISTEN session loses its proof and is heard again", async () => {
    // No verdict runtime: the stream's own deliveryProof is the only thing that can notice the session went deaf.
    await replica({ reauth: true, verdicts: false });
    const who = person(), client = await open(await token(who));
    await listenerSessions.at(-1)!.query("UNLISTEN *");
    await revoke(who.sid);
    await vi.waitFor(() => expect(client.frames.some(frame => frame.type === "state" && frame.state === "paused")).toBe(true), { timeout: 5_000 });
    expect(await client.closed).toEqual({ code: 4001, reason: "access_revoked" });
  }, 20_000);

  it("never serves the upgrade itself from a kept session verdict", async () => {
    await replica({ reauth: true });
    const who = person(), client = await open(await token(who));
    await renew(client, await token(who));
    await expect.poll(async () => (await counted(async () => renew(client, await token(who)))).transactions, { timeout: 5_000 }).toBe(0);
    let second: Client | undefined;
    const cost = await counted(async () => { second = await open(await token(who)); });
    expect(second!.ws.readyState).toBe(WebSocket.OPEN);
    expect(cost.transactions).toBeGreaterThan(0);
  });

  it("offers no reauth-v1 while the flag is off", async () => {
    await replica({ reauth: false, renew: true, verdicts: false });
    const client = await open(await token(person()));
    expect(client.frames.find(frame => frame.type === "ready")).toMatchObject({ features: ["renew-v1"] });
  });
});
