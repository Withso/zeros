import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import pg from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { createAccountSessionRoutes, takeOtherDevicesOff } from "./account-sessions.js";
import { resolveAuthenticatedUser, type AuthedUser } from "./auth.js";
import type { AuthClientKind } from "./auth-token-contract.js";
import { HttpError } from "./authz.js";
import {
  localCommandsFixture,
  localDeviceStream,
} from "./cloud/local-commands/test-fixture.js";
import { ingestWorkOSManagementEvent } from "./workos-sync-events.js";
import { createWorkOSNativeRevocationRoutes } from "./workos-desktop-revocation.js";
import type { WorkOSDesktopProvider } from "./workos-provider.js";
import { requestTiming, type RequestDatabaseCost } from "./request-timing.js";

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("Account sessions", () => {
  let pool: pg.Pool;
  let f: Awaited<ReturnType<typeof localCommandsFixture>>;
  beforeAll(() => {
    pool = new pg.Pool({ connectionString: url, max: 8 });
  });
  beforeEach(async () => {
    f = await localCommandsFixture(pool);
  });
  afterEach(() => f.signals.close());
  afterAll(() => pool.end());

  async function addSession(user: AuthedUser, kind: string) {
    const providerId = randomUUID();
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO auth_sessions (provider_session_id,provider_sub,user_id,client_kind)
       VALUES ($1,$2,$3,$4) RETURNING id`,
      [providerId, user.identity.subject, user.id, kind],
    );
    return { id: rows[0]!.id, providerId };
  }
  function routes(user: AuthedUser, active: Set<string>, fail?: string, preview = false) {
    const revokeSession = vi.fn(async (id: string) => {
      if (id === fail) throw new Error("unavailable");
      active.delete(id);
    });
    const provider = {
      listSessions: vi.fn<WorkOSDesktopProvider["listSessions"]>(async (subject) => ({
        data: [...active].map((id) => ({
          id,
          status: "active",
          userId: subject,
          createdAt: new Date().toISOString(),
        })),
        listMetadata: { after: null },
      })),
      revokeSession,
    } satisfies Pick<WorkOSDesktopProvider, "listSessions" | "revokeSession">;
    const app = new Hono();
    const costs: RequestDatabaseCost[] = [];
    app.use("*", requestTiming({
      slowMs: Infinity, databasePool: pool, costObserver: (cost) => { costs.push(cost); },
    }));
    app.use("*", async (c, next) => {
      c.set("user", user);
      await next();
    });
    app.onError((error, c) => {
      if (error instanceof HttpError)
        return c.json({ error: { code: error.code } }, error.status);
      throw error;
    });
    app.route("/", createAccountSessionRoutes(pool, provider, preview));
    const call = (suffix = "", method = "GET") =>
      app.request(`/v1/auth/sessions${suffix}`, { method });
    return { call, provider, costs };
  }

  it("retires the current Dev CLI session without touching another login", async () => {
    const caller = f.owner.authentication.sessionId!;
    const another = await addSession(f.owner, "desktop");
    const { call, provider } = routes(f.owner, new Set([caller, another.providerId]), undefined, true);
    expect((await call("/end-current", "POST")).status).toBe(204);
    expect(provider.revokeSession).not.toHaveBeenCalled();
    expect((await call()).status).toBe(401);
    const result = await pool.query(
      "SELECT provider_session_id FROM auth_sessions WHERE user_id=$1 AND status='active'",
      [f.owner.id],
    );
    expect(result.rows.map(row => row.provider_session_id)).toContain(another.providerId);
    expect(result.rows.map(row => row.provider_session_id)).not.toContain(caller);
  });

  it("signs a command line out of its own login only, at WorkOS and here", async () => {
    const caller = f.owner.authentication.sessionId!;
    const another = await addSession(f.owner, "desktop");
    const active = new Set([caller, another.providerId]);
    const { call, provider } = routes(f.owner, active);
    expect((await call("/end-current", "POST")).status).toBe(204);
    expect(provider.revokeSession.mock.calls).toEqual([[caller]]);
    expect([...active]).toEqual([another.providerId]);
    expect((await call()).status).toBe(401);
    const { rows } = await pool.query("SELECT status FROM auth_sessions WHERE provider_session_id=$1", [another.providerId]);
    expect(rows).toEqual([{ status: "active" }]);
  });

  it("sends the list and the authorized target lookup in one database query apiece", async () => {
    const { call, costs } = routes(f.owner, new Set([f.owner.authentication.sessionId!]));
    const list = await call();
    expect(list.status).toBe(200);
    const current = (await list.json()).sessions[0];
    expect((await call(`/${current.id}`, "DELETE")).status).toBe(409);
    expect(await (await call("/revoke-others", "POST")).json()).toEqual({ revoked: 0 });
    // BEGIN, role, RLS context, one application SELECT, COMMIT in one driver call. The last one also takes devices off.
    for (const [cost, times] of costs.map((cost, index) => [cost, index === 2 ? 2 : 1] as const)) {
      expect.soft(cost).toMatchObject({ queriesCompleted: times, sqlStatements: 5 * times, transactions: times });
    }
    expect(costs).toHaveLength(3);
  });

  it("signs out odd and past-expiry provider targets while preserving the live caller", async () => {
    const caller = f.owner.authentication.sessionId!;
    const odd = await addSession(f.owner, "web"), past = await addSession(f.owner, "ios");
    const { call, provider } = routes(f.owner, new Set([caller, odd.providerId, past.providerId]));
    const createdAt = new Date(0).toISOString();
    provider.listSessions.mockResolvedValueOnce({ data: [
      { id: caller, status: "active", createdAt },
      { id: odd.providerId, status: "unrecognized", createdAt },
      { id: past.providerId, status: "active", createdAt, expiresAt: createdAt },
    ], listMetadata: { after: null } });
    expect(await (await call("/revoke-others", "POST")).json()).toEqual({ revoked: 2 });
    const attempted = new Set(provider.revokeSession.mock.calls.map(([id]) => id));
    expect(attempted.has(odd.providerId) && attempted.has(past.providerId)).toBe(true);
    expect(attempted.has(caller)).toBe(false);
    expect((await (await call()).json()).sessions).toHaveLength(1);
  });

  it("lists only live owned sessions with public UUIDs, coarse web labels and future mobile kinds", async () => {
    const user = f.owner;
    const web = await addSession(user, "web"),
      phone = await addSession(user, "ios");
    const expired = await addSession(user, "android"),
      foreign = await addSession(f.other, "linux");
    await pool.query(
      "UPDATE auth_sessions SET provider_session_expires_at=now()-interval '1 minute' WHERE id=$1",
      [expired.id],
    );
    const at = new Date(Date.now() - 3600_000).toISOString();
    const eventId = randomUUID();
    await ingestWorkOSManagementEvent(
      pool,
      {
        id: eventId,
        event: "session.created",
        createdAt: at,
        data: {
          id: web.providerId,
          userId: user.identity.subject,
          updatedAt: at,
          userAgent:
            "Mozilla/5.0 (Macintosh; Intel Mac OS X) Version/17.5 Safari/605.1.15",
          ipAddress: "192.0.2.10",
        },
      },
      "webhook",
    );
    const { call, provider } = routes(user, new Set());
    const response = await call();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const { sessions } = await response.json();
    expect(sessions[0].isCurrent).toBe(true);
    expect(
      sessions.filter((s: { isCurrent: boolean }) => s.isCurrent),
    ).toHaveLength(1);
    const browser = sessions.find((s: { id: string }) => s.id === web.id);
    expect(browser).toEqual({
      id: web.id,
      kind: "web",
      name: "Safari on macOS",
      signedInAt: at,
      lastSeenAt: expect.any(String),
      isCurrent: false,
    });
    expect(
      sessions.some(
        (s: { id: string; kind: string }) =>
          s.id === phone.id && s.kind === "ios",
      ),
    ).toBe(true);
    expect(
      sessions.some(
        (s: { id: string }) => s.id === foreign.id || s.id === expired.id,
      ),
    ).toBe(false);
    const { rows } = await pool.query(
      "SELECT data FROM workos_event_inbox WHERE event_id=$1",
      [eventId],
    );
    expect(Object.keys(rows[0].data).sort()).toEqual([
      "clientLabel",
      "id",
      "updatedAt",
      "userId",
    ]);
    expect(provider.listSessions).not.toHaveBeenCalled();
  });

  describe("the names of computers", () => {
    async function signIn(user: AuthedUser, computer?: string, clientKind: AuthClientKind = "desktop") {
      const providerId = randomUUID();
      await resolveAuthenticatedUser(pool, {
        provider: "workos", providerSubject: user.identity.subject, email: user.email!, displayName: user.displayName,
        session: { id: providerId, clientKind, authTime: null, tokenExpiresAt: Math.floor(Date.now() / 1000) + 600 },
      }, { signInNotices: true, computerName: computer && Buffer.from(computer).toString("base64url") });
      const { rows } = await pool.query<{ id: string }>("SELECT id FROM auth_sessions WHERE provider_session_id=$1", [providerId]);
      return { id: rows[0]!.id, providerId };
    }
    type Row = { id: string; kind: string; name: string; computer?: boolean };
    async function rows(user: AuthedUser) {
      const { sessions } = await (await routes(user, new Set()).call()).json();
      return new Map<string, Row>(sessions.map((s: Row) => [s.id, s]));
    }
    const names = async (user: AuthedUser) => new Map([...(await rows(user)).values()].map((row) => [row.id, row.name]));
    const rename = (id: string, name: unknown) => pool.query(
      "UPDATE security_notification_outbox SET payload=jsonb_set(payload,'{name}',$2::jsonb) WHERE id=$1", [id, JSON.stringify(name)]);

    it("names three computers as their sign-in messages do", async () => {
      const computers = ["devinbox", "devin-box", "Apple Virtual Machine 1"], signedIn = [];
      for (const computer of computers) signedIn.push(await signIn(f.owner, computer));
      const listed = await rows(f.owner);
      // An older app reads the kind, so it stays. A newer one reads `computer`.
      expect(signedIn.map(({ id }) => listed.get(id))).toMatchObject(computers.map((name) => ({ kind: "desktop", name, computer: true })));
    });

    it("prefers the name a device registered", async () => {
      const mac = await signIn(f.owner, "devinbox");
      await pool.query(`INSERT INTO local_command_devices
        (user_id,device_id,provider_session_id,registration_id,instance_id,registration_request_id,registration_hash,name)
        VALUES ($1,gen_random_uuid(),$2,gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),$3,'Studio Mac')`,
        [f.owner.id, mac.providerId, Buffer.alloc(32, 7)]);
      const row = (await rows(f.owner)).get(mac.id);
      expect(row).toMatchObject({ kind: "desktop", name: "Studio Mac" });
      expect(row).not.toHaveProperty("computer");
    });

    it("never shows a name from somebody else's message", async () => {
      const mine = await signIn(f.owner, "My computer"), theirs = await signIn(f.other, "Their computer");
      expect([...(await names(f.owner)).keys()]).not.toContain(theirs.id);
      await pool.query("UPDATE security_notification_outbox SET user_id=$2 WHERE id=$1", [mine.id, f.other.id]);
      expect((await names(f.owner)).get(mine.id)).toBe("Mac app");
      await pool.query("UPDATE security_notification_outbox SET user_id=NULL WHERE id=$1", [mine.id]);
      const row = (await rows(f.owner)).get(mine.id);
      expect(row).toMatchObject({ kind: "desktop", name: "Mac app" });
      expect(row).not.toHaveProperty("computer");
    });

    it("cleans a name as the message does and keeps the general word without one", async () => {
      const old = await addSession(f.owner, "desktop"), nameless = await signIn(f.owner), odd = await signIn(f.owner, "Studio");
      for (const [stored, shown] of [
        ["  Studio\u202e\n West ", "Studio West"], ["a".repeat(200), "a".repeat(100)],
        ["\u200b \t", "Mac app"], ["", "Mac app"], [null, "Mac app"],
      ]) {
        await rename(odd.id, stored);
        const listed = await rows(f.owner);
        expect.soft(listed.get(odd.id)?.name).toBe(shown);
        expect.soft(listed.get(odd.id)?.computer).toBe(shown === "Mac app" ? undefined : true);
        for (const { id } of [old, nameless]) {
          expect.soft(listed.get(id)).toMatchObject({ kind: "desktop", name: "Mac app" });
          expect.soft(listed.get(id)).not.toHaveProperty("computer");
        }
      }
    });

    it("leaves browsers and phones as they are", async () => {
      const shown = { web: "Web browser", ios: "iPhone or iPad", android: "Android device" };
      for (const [kind, name] of Object.entries(shown)) {
        const session = await signIn(f.owner, "Studio", kind as AuthClientKind);
        // None of them gets a message today. One that did keeps its own word.
        await pool.query(`INSERT INTO security_notification_outbox (id,user_id,destination_email,template,payload)
          VALUES ($1,$2,'person@example.test','signed_in','{"name":"Studio"}')`, [session.id, f.owner.id]);
        const row = (await rows(f.owner)).get(session.id);
        expect.soft(row).toMatchObject({ kind, name });
        expect.soft(row).not.toHaveProperty("computer");
      }
    });
  });

  it("revokes a remote Mac session at WorkOS, closes its channel and ends every install on it", async () => {
    const mac = await f.register(undefined, f.owner, undefined, "Studio Mac");
    await f.register(undefined, f.owner, undefined, "Second install");
    const stream = await localDeviceStream(f, mac);
    try {
      await stream.event("ready");
      const remote = await addSession(f.owner, "web");
      const user = {
        ...f.owner,
        authentication: {
          ...f.owner.authentication,
          sessionId: remote.providerId,
          clientKind: "web" as const,
        },
      };
      const macId = f.owner.authentication.sessionId!;
      const { call, provider } = routes(
        user,
        new Set([remote.providerId, macId]),
      );
      const { sessions } = await (await call()).json();
      const devices = sessions.filter(
        (s: { kind: string }) => s.kind === "desktop",
      );
      expect(devices).toHaveLength(1);
      expect(["Studio Mac", "Second install"]).toContain(devices[0].name);
      const result = await call(`/${devices[0].id}`, "DELETE");
      expect(await result.json()).toEqual({ revoked: 1 });
      expect(provider.revokeSession.mock.calls.length).toBe(1);
      expect(provider.revokeSession.mock.calls[0]?.[0] === macId).toBe(true);
      expect(await stream.event("revoked")).toEqual({
        code: "session_revoked",
      });
      const stillRegistered = await pool.query(
        "SELECT 1 FROM local_command_devices WHERE user_id=$1 AND revoked_at IS NULL",
        [user.id],
      );
      expect(stillRegistered.rowCount).toBe(0);
      expect(
        (await (await call()).json()).sessions.some(
          (s: { id: string }) => s.id === devices[0].id,
        ),
      ).toBe(false);
    } finally {
      await stream.close();
    }
  });

  it("takes a device signed out from elsewhere off the person's computers, and one that signs out itself off none", async () => {
    const user = f.owner, caller = user.authentication.sessionId!, machineId = randomUUID(), key = (c: string) => c.repeat(43);
    const lost = await addSession(user, "desktop"), ranOut = await addSession(user, "desktop"), left = await addSession(user, "desktop");
    await pool.query(`INSERT INTO remote_machines(id,owner_user_id,host_id,profile_id,host_key,name,offline_history) VALUES($1,$2,$3,$4,$5,'Studio','allowed')`,
      [machineId, user.id, randomUUID(), randomUUID(), key("h")]);
    await pool.query("INSERT INTO remote_machine_people(machine_id,user_id) VALUES($1,$2)", [machineId, user.id]);
    for (const [name, session] of [["a", caller], ["b", lost.providerId], ["c", ranOut.providerId], ["d", left.providerId], ["e", null]] as const)
      await pool.query("INSERT INTO remote_machine_devices(machine_id,user_id,device_key,provider_session_id) VALUES($1,$2,$3,$4)", [machineId, user.id, key(name), session]);
    const listed = async () => (await pool.query<{ device_key: string }>("SELECT device_key FROM remote_machine_devices ORDER BY 1")).rows.map(row => row.device_key[0]);
    await pool.query("UPDATE auth_sessions SET provider_session_expires_at=now()-interval '1 day' WHERE id=$1", [ranOut.id]);
    // The person signed out on that device.
    await pool.query("UPDATE auth_sessions SET status='revoked',revoked_at=now() WHERE id=$1", [left.id]);

    const { call } = routes(user, new Set([caller, lost.providerId]));
    expect((await call(`/${lost.id}`, "DELETE")).status).toBe(200);
    expect(await listed()).toEqual(["a", "c", "d", "e"]);
    expect((await pool.query("SELECT device_key FROM remote_machine_removed_devices")).rows).toEqual([{ device_key: key("b") }]);
    expect((await call("/revoke-others", "POST")).status).toBe(200);
    // Every other one of this person.
    expect(await listed()).toEqual(["a"]);
  });

  it.each([true, false])("takes every other device off the person's computers when they sign out everywhere, WorkOS reachable: %s", async (reachable) => {
    const user = f.owner, caller = user.authentication.sessionId!, machineId = randomUUID(), key = (c: string) => c.repeat(43);
    const second = await addSession(user, "desktop"), third = await addSession(user, "desktop");
    await pool.query(`INSERT INTO remote_machines(id,owner_user_id,host_id,profile_id,host_key,name,offline_history) VALUES($1,$2,$3,$4,$5,'Studio','allowed')`,
      [machineId, user.id, randomUUID(), randomUUID(), key("h")]);
    for (const person of [user.id, f.other.id]) await pool.query("INSERT INTO remote_machine_people(machine_id,user_id) VALUES($1,$2)", [machineId, person]);
    for (const [name, person, session] of [["a", user.id, caller], ["b", user.id, second.providerId], ["c", user.id, third.providerId], ["x", f.other.id, "another"]] as const)
      await pool.query("INSERT INTO remote_machine_devices(machine_id,user_id,device_key,provider_session_id) VALUES($1,$2,$3,$4)", [machineId, person, key(name), session]);
    // Its sign-in is already over.
    await pool.query("UPDATE auth_sessions SET status='revoked',revoked_at=now() WHERE id=$1", [third.id]);
    const { provider } = routes(user, new Set([caller, second.providerId]), reachable ? undefined : second.providerId);
    const app = createWorkOSNativeRevocationRoutes({ ...provider, verifyDesktopBearer: async () => ({ subject: user.identity.subject, sessionId: caller }) } as never,
      { otherDevicesOff: (subject, sessionId) => takeOtherDevicesOff(pool, subject, sessionId) });
    const everywhere = await app.request("/auth/desktop-revoke", { method: "POST",
      headers: { authorization: "Bearer fixture", "content-type": "application/json" }, body: JSON.stringify({ scope: "all" }) });
    expect(everywhere.status).toBe(reachable ? 200 : 503);
    expect((await pool.query<{ device_key: string }>("SELECT device_key FROM remote_machine_devices ORDER BY 1")).rows.map(row => row.device_key[0])).toEqual(["a", "x"]);
  });

  it("requires local and provider authority, rejects self-revocation and hides foreign targets", async () => {
    const caller = f.owner.authentication.sessionId!;
    const peer = await addSession(f.owner, "web");
    const foreign = await addSession(f.other, "ios");
    const { call, provider } = routes(f.owner, new Set([peer.providerId]));
    const [{ id }] = (await (await call()).json()).sessions;
    const own = await call(`/${id}`, "DELETE");
    expect(own.status).toBe(409);
    expect(await own.json()).toEqual({ error: { code: "current_session" } });
    for (const id of [randomUUID(), foreign.id, "bad-id"]) {
      const result = await call(`/${id}`, "DELETE");
      expect(result.status).toBe(404);
      expect(await result.json()).toEqual({ error: { code: "not_found" } });
    }
    expect(provider.listSessions).not.toHaveBeenCalled();
    expect((await call(`/${peer.id}`, "DELETE")).status).toBe(401);
    expect((await call("/revoke-others", "POST")).status).toBe(401);
    expect(provider.revokeSession).not.toHaveBeenCalled();
    await pool.query(
      "UPDATE auth_sessions SET provider_session_expires_at=now() WHERE provider_session_id=$1",
      [caller],
    );
    expect((await call()).status).toBe(401);
    expect((await call(`/${peer.id}`, "DELETE")).status).toBe(401);
    const legacy = routes(
      {
        ...f.owner,
        authentication: { ...f.owner.authentication, sessionId: null },
      },
      new Set(),
    );
    expect((await legacy.call()).status).toBe(401);
    expect((await legacy.call("/revoke-others", "POST")).status).toBe(401);
  });

  it("fences successful revocations on partial failure and retries without affecting the caller or another account", async () => {
    const caller = f.owner.authentication.sessionId!;
    const web = await addSession(f.owner, "web"),
      phone = await addSession(f.owner, "android");
    const awaitingProjection = randomUUID();
    const active = new Set([
      caller,
      web.providerId,
      phone.providerId,
      awaitingProjection,
    ]);
    await pool.query(
      `INSERT INTO workos_browser_sessions
      (credential_hash,kind,sealed_session,provider_session_id,provider_sub,email,access_token_expires_at,expires_at,revision)
      VALUES (digest($1,'sha256'),'session','fixture',$1,$2,$3,now()+interval '1 hour',now()+interval '1 day',1)`,
      [web.providerId, f.owner.identity.subject, f.owner.email],
    );
    const first = routes(f.owner, active, phone.providerId);
    expect((await first.call("/revoke-others", "POST")).status).toBe(503);
    expect(
      (await (await first.call()).json()).sessions.map(
        (s: { kind: string }) => s.kind,
      ),
    ).toEqual(["desktop", "android"]);
    expect(
      (
        await pool.query(
          "SELECT 1 FROM workos_browser_sessions WHERE provider_session_id=$1",
          [web.providerId],
        )
      ).rowCount,
    ).toBe(0);
    for (const id of [web.providerId, awaitingProjection]) {
      expect(
        (
          await pool.query(
            "SELECT 1 FROM auth_sessions WHERE provider_session_id=$1 AND user_id=$2 AND status='revoked'",
            [id, f.owner.id],
          )
        ).rowCount,
      ).toBe(1);
      expect(
        (
          await pool.query(
            "SELECT 1 FROM security_events WHERE kind='session.revoked' AND user_id=$1 AND provider_session_id=$2",
            [f.owner.id, id],
          )
        ).rowCount,
      ).toBe(1);
    }
    // Simulate a lost response after WorkOS signed out the phone but before local teardown.
    active.delete(phone.providerId);
    const retry = routes(f.owner, active);
    expect(await (await retry.call("/revoke-others", "POST")).json()).toEqual({
      revoked: 0,
    });
    expect(await (await retry.call(`/${phone.id}`, "DELETE")).json()).toEqual({
      revoked: 0,
    });
    expect(retry.provider.revokeSession).not.toHaveBeenCalled();
    expect((await (await retry.call()).json()).sessions).toHaveLength(1);
    expect((await routes(f.other, new Set()).call()).status).toBe(200);
  });

  it("shares one per-account mutation budget across both revocation routes", async () => {
    const { call, provider } = routes(
      f.owner,
      new Set([f.owner.authentication.sessionId!]),
    );
    for (let i = 0; i < 10; i++)
      expect((await call("/revoke-others", "POST")).status).toBe(200);
    const limited = await call(`/${randomUUID()}`, "DELETE");
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await call()).status).toBe(200);
    const other = routes(f.other, new Set([f.other.authentication.sessionId!]));
    expect((await other.call("/revoke-others", "POST")).status).toBe(200);
    expect(provider.revokeSession).not.toHaveBeenCalled();
  });
});
