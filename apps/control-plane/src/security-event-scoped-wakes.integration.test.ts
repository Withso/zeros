import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureUser, type AuthedUser } from "./auth.js";
import { resetMigratedTestDatabase } from "./test-database.js";
import { createSecurityEventRoutes, PostgresSecurityEventBroker } from "./security-events.js";
import { CloudLocalCommandSignals, deviceSignal, requestSignal } from "./cloud/local-commands/signals.js";
import { CloudTeamSignals, type TeamHint } from "./cloud/team-sharing/signals.js";
import { grantTestPro } from "./test-pro.js";

// zeros_security_event wakes (0301): a session revocation names its person, an organization event its organization (and
// person). With SECURITY_EVENT_SCOPED_WAKES on, each listener wakes the streams of that person or organization by the
// stream's own ids; anything else (an account event, an older payload, '') wakes every stream, as before.
const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("scoped security event wakes", () => {
  let pool: pg.Pool;
  const closers: Array<() => Promise<void>> = [];
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8, statement_timeout: 10_000 }); });
  afterAll(() => pool.end());
  beforeEach(async () => { await resetMigratedTestDatabase(pool); });
  afterEach(async () => { for (const close of closers.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

  const person = async () => {
    const suffix = randomUUID(), now = Math.floor(Date.now() / 1000);
    const user = await ensureUser(pool, { provider: "workos", providerSubject: `user_wake_${suffix}`, email: `wake-${suffix}@example.test`, displayName: "Wake",
      session: { id: `session_${suffix}`, clientKind: "desktop", authTime: now, tokenExpiresAt: now + 300 } });
    await pool.query(`INSERT INTO auth_sessions(provider_session_id,provider_sub,user_id,client_kind,last_token_expires_at,provider_session_expires_at)
      VALUES($1,$2,$3,'desktop',now()+interval '5 minutes',clock_timestamp()+interval '1 day')`, [user.authentication.sessionId, user.identity.subject, user.id]);
    return user;
  };
  const organization = async (owner: AuthedUser, ...members: AuthedUser[]) => {
    const id = randomUUID();
    await grantTestPro(pool, owner.id);
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Wake',$3,false,true)", [id, `wake-${id}`, owner.id]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [id, owner.id]);
    for (const member of members) await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member')", [id, member.id]);
    return id;
  };
  const revokeSession = (user: AuthedUser) => pool.query(
    "INSERT INTO security_events(kind,user_id,provider_session_id,payload) VALUES('session.revoked',$1,$2,'{\"reason\":\"test\"}'::jsonb)",
    [user.id, user.authentication.sessionId]);
  const organizationEvent = (org: string, user?: AuthedUser) => pool.query(
    "INSERT INTO security_events(kind,user_id,org_id,authorization_revision) VALUES('organization.authorization_changed',$1,$2,1)", [user?.id ?? null, org]);
  const accountEvent = (user: AuthedUser) => pool.query(
    "INSERT INTO security_events(kind,user_id,account_revision,payload) VALUES('account.authorization_changed',$1,1,'{\"reason\":\"test\"}'::jsonb)", [user.id]);
  const listen = async () => {
    const payloads: string[] = [], client = await pool.connect();
    client.on("notification", notice => { if (notice.channel === "zeros_security_event") payloads.push(notice.payload ?? ""); });
    await client.query("LISTEN zeros_security_event");
    closers.push(async () => { await client.query("UNLISTEN *").catch(() => {}); client.release(); });
    return { payloads, settle: async () => { await client.query("SELECT 1"); await new Promise(resolve => setTimeout(resolve, 100)); } };
  };
  /** Gives other listeners time to deliver a wake that must not come. */
  const quiet = () => new Promise(resolve => setTimeout(resolve, 400));

  describe("the trigger payloads", () => {
    it("a session revocation names only its person, once (the revocation trigger's notice is the same one)", async () => {
      const alice = await person(), l = await listen();
      await revokeSession(alice); await l.settle();
      expect(l.payloads).toHaveLength(1);
      expect(l.payloads[0]).toMatch(new RegExp(`^\\d+:u:${alice.id}$`));
    });

    it("an organization event names its organization and, when it has one, its person", async () => {
      const alice = await person(), org = await organization(alice), l = await listen();
      await organizationEvent(org, alice); await organizationEvent(org);
      await pool.query("INSERT INTO security_events(kind,user_id,org_id,authorization_revision) VALUES('organization.access_revoked',$1,$2,1)", [alice.id, org]);
      await l.settle();
      expect(l.payloads).toHaveLength(3);
      expect(l.payloads[0]).toMatch(new RegExp(`^\\d+:o:${org}:u:${alice.id}$`));
      expect(l.payloads[1]).toMatch(new RegExp(`^\\d+:o:${org}$`));
      expect(l.payloads[2]).toMatch(new RegExp(`^\\d+:o:${org}:u:${alice.id}$`));
    });

    it("an account event keeps its unscoped payloads, the revocation trigger's '' included", async () => {
      const alice = await person(), l = await listen();
      await accountEvent(alice); await l.settle();
      expect(l.payloads.sort()).toEqual(["", expect.stringMatching(/^\d+$/)].sort());
    });
  });

  describe.each([true, false])("listeners with scoped wakes %s", scoped => {
    describe("device event streams and local-command waits", () => {
      const signals = async () => {
        const s = new CloudLocalCommandSignals(pool, scoped ? { securityScopes: true } : {});
        await s.start(); closers.push(() => s.close());
        const woken = new Map<string, boolean>();
        const wait = (key: string) => {
          const waiter = s.wait(key, 10_000, new AbortController().signal);
          woken.set(key, false);
          void waiter.wait.then(() => woken.set(key, waiter.woken()));
          return key;
        };
        return { wait, woken: (key: string) => woken.get(key) };
      };

      it("a person's session revocation wakes every device of that person and every request wait, not another person's devices", async () => {
        const alice = await person(), bob = await person(), s = await signals();
        const a1 = s.wait(deviceSignal(alice.id, randomUUID())), a2 = s.wait(deviceSignal(alice.id, randomUUID()));
        const b = s.wait(deviceSignal(bob.id, randomUUID())), request = s.wait(requestSignal(randomUUID(), randomUUID()));
        await revokeSession(alice);
        await vi.waitFor(() => { expect(s.woken(a1)).toBe(true); expect(s.woken(a2)).toBe(true); expect(s.woken(request)).toBe(true); });
        await quiet();
        expect(s.woken(b)).toBe(!scoped);
      });

      it("fails open: a person's revocation also wakes waits of any other kind, present or future", async () => {
        const alice = await person(), s = await signals();
        const future = s.wait(`future:${randomUUID()}`), bare = s.wait(randomUUID());
        await revokeSession(alice);
        await vi.waitFor(() => { expect(s.woken(future)).toBe(true); expect(s.woken(bare)).toBe(true); });
      });

      it.each([
        ["an organization event", async (alice: AuthedUser) => organizationEvent(await organization(alice))],
        ["an account event", accountEvent],
        ["an older payload", () => pool.query("SELECT pg_notify('zeros_security_event','42')")],
        ["an empty payload", () => pool.query("SELECT pg_notify('zeros_security_event','')")],
        ["an unknown scope", () => pool.query(`SELECT pg_notify('zeros_security_event','42:w:${randomUUID()}')`)],
      ])("%s wakes every device", async (_name, send) => {
        const alice = await person(), bob = await person(), s = await signals();
        const a = s.wait(deviceSignal(alice.id, randomUUID())), b = s.wait(deviceSignal(bob.id, randomUUID()));
        await send(alice);
        await vi.waitFor(() => { expect(s.woken(a)).toBe(true); expect(s.woken(b)).toBe(true); });
      });
    });

    describe("workspace event streams", () => {
      const signals = async () => {
        const s = new CloudTeamSignals(pool, scoped ? { securityScopes: true } : {});
        await s.start(); closers.push(() => s.close());
        return s;
      };
      const watch = (s: CloudTeamSignals, scope: { user: string; organizationId?: string }) => {
        const hints: TeamHint[] = [];
        closers.push(async () => unsubscribe());
        const unsubscribe = s.subscribe(randomUUID(), hint => hints.push(hint), scope);
        return hints;
      };

      it("a session revocation wakes that person's streams in every workspace, not another person's", async () => {
        const alice = await person(), bob = await person(), s = await signals(), org = randomUUID();
        const a1 = watch(s, { user: alice.id, organizationId: org }), a2 = watch(s, { user: alice.id }), b = watch(s, { user: bob.id, organizationId: org });
        await revokeSession(alice);
        await vi.waitFor(() => { expect(a1).toContain("authority"); expect(a2).toContain("authority"); });
        await quiet();
        expect(b.includes("authority")).toBe(!scoped);
      });

      it("an organization event wakes every stream of a workspace in that organization, and streams whose organization is not known yet", async () => {
        const alice = await person(), bob = await person(), carol = await person(), s = await signals();
        const org = await organization(alice, bob), other = randomUUID();
        const a = watch(s, { user: alice.id, organizationId: org }), b = watch(s, { user: bob.id, organizationId: org });
        const unknown = watch(s, { user: carol.id }), elsewhere = watch(s, { user: carol.id, organizationId: other });
        await organizationEvent(org);
        await vi.waitFor(() => { expect(a).toContain("authority"); expect(b).toContain("authority"); expect(unknown).toContain("authority"); });
        await quiet();
        expect(elsewhere.includes("authority")).toBe(!scoped);
      });

      it.each([
        ["an account event", accountEvent],
        ["an older payload", () => pool.query("SELECT pg_notify('zeros_security_event','42')")],
        ["an empty payload", () => pool.query("SELECT pg_notify('zeros_security_event','')")],
      ])("%s wakes every stream", async (_name, send) => {
        const alice = await person(), bob = await person(), s = await signals();
        const a = watch(s, { user: alice.id, organizationId: randomUUID() }), b = watch(s, { user: bob.id, organizationId: randomUUID() });
        await send(alice);
        await vi.waitFor(() => { expect(a).toContain("authority"); expect(b).toContain("authority"); });
      });
    });

    describe("account event streams (/v1/auth/events) and relay rooms", () => {
      let broker: PostgresSecurityEventBroker;
      beforeEach(() => { broker = new PostgresSecurityEventBroker(pool, scoped ? { securityScopes: true } : {}); closers.push(() => broker.stop()); });
      /** A stream on its own pool, so the transactions it runs are counted alone. */
      const open = async (user: AuthedUser) => {
        const own = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 });
        const connects = vi.spyOn(own, "connect");
        const app = new Hono();
        app.use("*", async (c, next) => { c.set("user", user); await next(); });
        app.route("/", createSecurityEventRoutes(own, broker));
        const cursor = (await (await app.request("/v1/auth/snapshot")).json()).cursor;
        const controller = new AbortController();
        const response = await app.request(`/v1/auth/events?after=${cursor}`, { signal: controller.signal });
        const reader = response.body!.getReader(), decoder = new TextDecoder();
        let text = "";
        const pump = (async () => { for (;;) { const chunk = await reader.read(); if (chunk.done) return; text += decoder.decode(chunk.value); } })().catch(() => {});
        closers.push(async () => { controller.abort(); await reader.cancel().catch(() => {}); await pump; await own.end(); });
        await vi.waitFor(() => expect(text).toContain("event: ready"));
        // Settled: its first read is done and it waits for a wake.
        await vi.waitFor(async () => { const seen = connects.mock.calls.length; await new Promise(resolve => setTimeout(resolve, 150)); expect(connects.mock.calls.length).toBe(seen); });
        return { transactions: () => connects.mock.calls.length, text: () => text };
      };
      const room = () => { let woken = 0; closers.push(async () => unsubscribe()); const unsubscribe = broker.subscribe(() => { woken++; }, "authority"); return () => woken; };

      it("a session revocation reaches that person's stream and every relay room, not another person's stream", async () => {
        const alice = await person(), bob = await person();
        await organization(alice, bob);
        const a = await open(alice), b = await open(bob), r = room(), before = b.transactions();
        await revokeSession(alice);
        await vi.waitFor(() => expect(a.text()).toContain("session.revoked"), { timeout: 4_000 });
        await vi.waitFor(() => expect(r()).toBeGreaterThan(0));
        await quiet();
        expect(b.transactions() > before).toBe(!scoped);
      });

      it("an organization event reaches its members' streams, not another organization's", async () => {
        const alice = await person(), bob = await person(), carol = await person();
        const org = await organization(alice, bob); await organization(carol);
        const a = await open(alice), b = await open(bob), c = await open(carol), r = room();
        const before = { a: a.transactions(), b: b.transactions(), c: c.transactions() };
        await organizationEvent(org);
        await vi.waitFor(() => { expect(a.transactions()).toBeGreaterThan(before.a); expect(b.transactions()).toBeGreaterThan(before.b); });
        await vi.waitFor(() => expect(r()).toBeGreaterThan(0));
        await quiet();
        expect(c.transactions() > before.c).toBe(!scoped);
      });

      it.each([
        ["an account event", accountEvent],
        ["an older payload", () => pool.query("SELECT pg_notify('zeros_security_event','42')")],
        ["an empty payload", () => pool.query("SELECT pg_notify('zeros_security_event','')")],
      ])("%s reaches every stream and room", async (_name, send) => {
        const alice = await person(), bob = await person();
        await organization(alice); await organization(bob);
        const a = await open(alice), b = await open(bob), r = room(), before = { a: a.transactions(), b: b.transactions() };
        await send(alice);
        await vi.waitFor(() => { expect(a.transactions()).toBeGreaterThan(before.a); expect(b.transactions()).toBeGreaterThan(before.b); expect(r()).toBeGreaterThan(0); });
      });
    });
  });
});
