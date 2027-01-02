import { generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { deviceSignsOut } from "../account-sessions.js";
import type { AuthedUser } from "../auth.js";
import { ed25519Verified } from "../cloud/local-commands/machines.js";
import { loadConfig } from "../config.js";
import { ORGANIZATION_PLANS, type PlanId } from "../plans.js";
import { requestTiming } from "../request-timing.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { hostedTestEnv } from "../test-hosted-env.js";
import { workosTestEnv } from "../test-workos-env.js";
import { createWorkOSNativeRevocationRoutes } from "../workos-desktop-revocation.js";
import { ingestWorkOSManagementEvent } from "../workos-sync-events.js";
import { REMOTE_DIRECTORY_CONTEXTS, RemoteDirectoryReplySchema, RemoteDirectorySchema, type RemoteDirectory } from "./directory-contract.js";
import { directorySigner } from "./directory-signer.js";
import { REMOTE_MACHINE_CONTEXTS, REMOTE_PERSONAL_MACHINE_LIMIT, remoteMachineDeviceProof, remoteMachineHostProof, RemoteMachineListSchema, type RemoteMachine, type RemoteMachineDetail } from "./machine-contract.js";
import { createRemoteDirectoryRoute, createRemoteMachineRoutes, DIRECTORY_PATH, ROOM_PATH } from "./machine-routes.js";
import { RemoteMachineSignals } from "./machine-signals.js";
import { RemoteMachines } from "./machines.js";
import { relayIssuer } from "./relay-issuer.js";
import { purgeRemoved, startRemovedPurge } from "./removed.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const pair = () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { key: publicKey.export({ format: "jwk" }).x!, privateKey };
};
const signed = (text: string, key: KeyObject) => sign(null, Buffer.from(text, "utf8"), key).toString("base64url");
const project = (projectId: string, change: Record<string, unknown> = {}) =>
  ({ projectId, capabilities: ["read", "edit"], otherWorkspaces: true, workspaceLimit: null, ...change });
const plain = (...projects: unknown[]) => ({ trusted: false, fullTerminal: false, projects });

suite("computers people control from another device", () => {
  let pool: pg.Pool, listening: pg.Pool, signals: RemoteMachineSignals;
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 8 });
    listening = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 });
    signals = new RemoteMachineSignals(listening);
    await signals.start();
  });
  afterAll(async () => { await signals.stop(); await listening.end(); await pool.end(); });
  beforeEach(async () => { await resetMigratedTestDatabase(pool); });

  async function setup(options: { holdMs?: number; manyDevices?: boolean; countUsage?: boolean; slowUsage?: boolean } = {}) {
    let now = Date.now();
    const secrets = [{ sequence: 1, secret: randomBytes(32) }], signer = directorySigner(secrets);
    const machines = new RemoteMachines(pool, signer, signals, { now: () => now, holdMs: options.holdMs ?? 0, manyDevices: options.manyDevices === true, countUsage: options.countUsage === true, slowUsage: options.slowUsage === true });
    const org = randomUUID(), web = randomUUID(), api = randomUUID();
    const person = async (name: string | null, role: "owner" | "admin" | "member" | null) => {
      const id = randomUUID();
      await pool.query("INSERT INTO users(id, email, display_name, staff_role) VALUES ($1, $2, $3, 'developer')", [id, `${id}@example.test`, name]);
      if (role === "owner") await pool.query("INSERT INTO organizations(id, slug, name, created_by) VALUES ($1, $2, 'Acme', $3)", [org, `acme-${org}`, id]);
      if (role) await pool.query("INSERT INTO organization_members(org_id, user_id, role) VALUES ($1, $2, $3)", [org, id, role]);
      return id;
    };
    const owner = await person("Olga", "owner"), admin = await person("Arun", "admin"), priya = await person("Priya", "member"), stranger = await person("Sam", null);
    await pool.query("INSERT INTO cloud_projects(id, org_id, name, level) VALUES ($1, $3, 'Web', 'organization'), ($2, $3, 'API', 'organization')", [web, api, org]);
    let actor = admin, session: string | null = null;
    const app = new Hono();
    app.route("/", createRemoteDirectoryRoute(machines));
    app.use("*", async (c, next) => { c.set("user", { id: actor, authentication: { sessionId: session } } as AuthedUser); await next(); });
    const issuer = relayIssuer(randomBytes(32), "staging", () => now);
    app.route("/", createRemoteMachineRoutes(machines, issuer));
    const as = async (who: string, method: string, path = "", body?: unknown) => {
      actor = who;
      const reply = await app.request("/v1/remote-hosts/machines" + path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) });
      const text = await reply.text();
      return { status: reply.status, body: text ? JSON.parse(text) as Record<string, any> : null };
    };
    const host = { ...pair(), hostId: randomUUID(), profileId: randomUUID() };
    const enrollment = (who: string, organizationId: string | null, change: Record<string, unknown> = {}, by = host) => ({
      organizationId, hostId: by.hostId, profileId: by.profileId, hostKey: by.key, name: "Build box", at: now,
      signature: signed(remoteMachineHostProof({ accountId: who, organizationId, hostId: by.hostId, profileId: by.profileId, at: now }), by.privateKey), ...change,
    });
    const question = (after: number | null, change: Record<string, unknown> = {}, by = host) => {
      const payload = JSON.stringify({ hostId: by.hostId, profileId: by.profileId, nonce: randomBytes(32).toString("base64url"), at: now, formats: { oldest: 1, newest: 1 }, keySequence: 1, after, ...change });
      return { payload, keyId: "k".repeat(16), signature: signed(`${REMOTE_DIRECTORY_CONTEXTS.request}\0${payload}`, by.privateKey) };
    };
    const room = () => ({ roomId: randomBytes(16).toString("base64url"), slot: randomBytes(16).toString("base64url") });
    const says = async (named: { roomId: string; slot: string } | null, change: Record<string, unknown> = {}, by = host, context: string = REMOTE_MACHINE_CONTEXTS.room) => {
      const payload = JSON.stringify({ hostId: by.hostId, profileId: by.profileId, room: named, at: now, ...change });
      const reply = await app.request(ROOM_PATH, { method: "POST", body: JSON.stringify({ payload, keyId: "k".repeat(16), signature: signed(`${context}\0${payload}`, by.privateKey) }) });
      return reply.status === 204 ? 204 : [reply.status, (await reply.json() as { error: { code: string } }).error.code];
    };
    const remove = async (who: string, machineId: string, body: unknown = {}) => {
      const reply = await as(who, "POST", `/${machineId}/release`, body);
      const removal = reply.body?.removal as { body: string; proof: string } | null | undefined;
      return { status: reply.status, code: reply.body?.error?.code, removal: removal && JSON.parse(removal.body) };
    };
    const send = (value: unknown, signal?: AbortSignal) => app.request(DIRECTORY_PATH, { method: "POST", body: JSON.stringify(value), signal });
    const ask = async (after: number | null = null, change: Record<string, unknown> = {}): Promise<RemoteDirectory | "unchanged"> => {
      const asked = question(after, change), reply = await send(asked);
      if (reply.status !== 200) throw new Error(`${reply.status} ${await reply.text()}`);
      const answer = RemoteDirectoryReplySchema.parse(await reply.json());
      if (answer.state === "unchanged") return "unchanged";
      expect(ed25519Verified(signer.publicKey, Buffer.from(`${REMOTE_DIRECTORY_CONTEXTS.directory}\0${answer.directory.payload}`), answer.directory.signature)).toBe(true);
      const directory = RemoteDirectorySchema.parse(JSON.parse(answer.directory.payload));
      expect(directory.nonce).toBe(JSON.parse(asked.payload).nonce);
      expect(directory.audience).toEqual({ hostId: host.hostId, profileId: host.profileId, hostKey: host.key });
      return directory;
    };
    const enrolled = async (who = admin, organizationId: string | null = org) => {
      const made = await as(who, "POST", "", enrollment(who, organizationId));
      expect(made.status).toBe(201);
      expect(made.body!.trust).toEqual({ sequence: 1, key: signer.publicKey });
      return made.body!.machineId as string;
    };
    const device = async (who: string, machineId: string, key = pair(), change: Record<string, unknown> = {}) => ({ key: key.key, reply: await as(who, "POST", `/${machineId}/devices`,
      { deviceKey: key.key, at: now, signature: signed(remoteMachineDeviceProof({ accountId: who, machineId, at: now }), key.privateKey), ...change }) });
    return { app, machines, signer, org, web, api, owner, admin, priya, stranger, host, as, enrollment, question, send, ask, room, says, remove, issuer, enrolled, device, person, sign: (id: string | null) => { session = id; }, advance: (ms: number) => { now += ms; }, now: () => now };
  }
  // Keep observations in an open hour, without crossing a month boundary or writing future usage.
  const usageStart = () => Math.floor(Date.now() / 86_400_000) * 86_400_000 - 6 * 3_600_000;

  it("continues the same room counter after re-enrollment and purging the earlier computer", async () => {
    const w = await setup({ countUsage: true }), first = await w.enrolled(), room = w.room();
    const { collectUsage } = await import("./usage.js");
    let now = usageStart();
    const look = async (messages: number) => {
      await pool.query("UPDATE remote_machines SET last_answered_at=clock_timestamp()");
      await collectUsage(pool, async () => ({ counterId: room.slot, messages, bytes: messages * 2 }), now);
      expect((await pool.query("SELECT messages,bytes FROM remote_usage_months WHERE org_id=$1", [w.org])).rows)
        .toEqual([{ messages: String(messages), bytes: String(messages * 2) }]);
      now += 600_000;
    };
    expect(await w.says(room)).toBe(204);
    await look(10);
    expect((await w.as(w.admin, "DELETE", `/${first}`)).status).toBe(204);
    expect(await w.enrolled()).not.toBe(first);
    expect(await w.says(room)).toBe(204);
    await look(13);
    await pool.query("UPDATE remote_machines SET released_at=now()-interval '31 days' WHERE id=$1", [first]);
    await purgeRemoved(pool);
    expect((await pool.query("SELECT id FROM remote_machines WHERE id=$1", [first])).rowCount).toBe(0);
    await look(17);
  });

  it("keeps the running room and account together until the host confirms the exact new ticket", async () => {
    const w = await setup({ countUsage: true }), id = await w.enrolled(), room = w.room(), other = w.room();
    const { collectUsage } = await import("./usage.js");
    const { admitMachineToRelay } = await import("./machines.js");
    const { withSystemTx } = await import("../db.js");
    const ticket = (target: typeof room) => withSystemTx(pool, tx => admitMachineToRelay(tx, w.owner, w.host, target, true));
    let now = usageStart();
    const look = async (user: string, target: typeof room) => {
      await pool.query("UPDATE remote_machines SET last_answered_at=clock_timestamp() WHERE id=$1", [id]);
      const read = vi.fn(async () => ({ counterId: target.slot, messages: 2, bytes: 100 }));
      await collectUsage(pool, read, now);
      expect(read).toHaveBeenCalledExactlyOnceWith(user, target);
      now += 3_600_000;
    };
    expect(await w.says(room)).toBe(204);
    await ticket(other);
    await look(w.admin, room);
    await ticket({ ...room, slot: other.slot });
    expect(await w.says(room)).toBe(204);
    await look(w.admin, room);
    await ticket(other);
    expect(await w.says(other)).toBe(204);
    await look(w.owner, other);
  });

  it.each(["nothing", "another room", "another slot"])("keeps a ticket when the first report names %s", async first => {
    const w = await setup({ countUsage: true }), id = await w.enrolled(), room = w.room();
    const { collectUsage } = await import("./usage.js");
    const { admitMachineToRelay } = await import("./machines.js");
    const { withSystemTx } = await import("../db.js");
    await withSystemTx(pool, tx => admitMachineToRelay(tx, w.owner, w.host, room, true));
    const other = w.room();
    expect(await w.says(first === "nothing" ? null : first === "another room"
      ? { ...room, roomId: other.roomId } : { ...room, slot: other.slot })).toBe(204);
    expect(await w.says(room)).toBe(204);
    const pending = await pool.query("SELECT pending_by, pending_room_id, pending_slot FROM remote_usage_rooms WHERE machine_id=$1", [id]);
    expect(pending.rows).toEqual([{ pending_by: null, pending_room_id: null, pending_slot: null }]);
    await pool.query("UPDATE remote_machines SET last_answered_at=clock_timestamp() WHERE id=$1", [id]);
    const read = vi.fn(async () => ({ counterId: room.slot, messages: 1, bytes: 100 }));
    await collectUsage(pool, read);
    expect(read).toHaveBeenCalledExactlyOnceWith(w.owner, room);
  });

  it.each(["deletion", "purge"])("erases only the deleted person's monthly sums during %s", async path => {
    const w = await setup({ countUsage: true });
    const { withSystemTx } = await import("../db.js");
    const { eraseComputersOf } = await import("./removed.js");
    await pool.query(`INSERT INTO remote_usage_months(user_id,org_id,period_start,period_end,messages,bytes)
      VALUES ($1,NULL,now(),now()+interval '1 month',3,4),(NULL,$2,now(),now()+interval '1 month',5,6)`, [w.admin,w.org]);
    await pool.query("UPDATE users SET auth_status='deleted' WHERE id=$1", [w.admin]);
    if (path === "purge") await purgeRemoved(pool);
    else await withSystemTx(pool, tx => eraseComputersOf(tx, w.admin));
    expect((await pool.query("SELECT user_id,org_id FROM remote_usage_months")).rows).toEqual([{ user_id: null, org_id: w.org }]);
  });

  it("forgets a deleted ticket holder without assigning their room to another person", async () => {
    const w = await setup({ countUsage: true }), id = await w.enrolled(), room = w.room();
    const { collectUsage } = await import("./usage.js");
    const { admitMachineToRelay } = await import("./machines.js");
    const { withSystemTx } = await import("../db.js");
    expect(await w.says(room)).toBe(204);
    await pool.query("UPDATE users SET auth_status='deleted' WHERE id=$1", [w.admin]);
    await purgeRemoved(pool);
    expect(await w.says(room)).toBe(204);
    await pool.query("UPDATE remote_machines SET last_answered_at=clock_timestamp() WHERE id=$1", [id]);
    const read = vi.fn(async () => ({ counterId: room.slot, messages: 2, bytes: 4 }));
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await collectUsage(pool, read);
      expect(log).toHaveBeenCalledExactlyOnceWith("[remote-machines] missing_usage_rooms", 1);
    } finally { log.mockRestore(); }
    expect(read).not.toHaveBeenCalled();
    await withSystemTx(pool, tx => admitMachineToRelay(tx, w.owner, w.host, room, true));
    expect(await w.says(room)).toBe(204);
    await collectUsage(pool, read);
    expect(read).toHaveBeenCalledExactlyOnceWith(w.owner, room);
  });

  it("asks only an organization's missing room without changing an older computer's directory", async () => {
    const w = await setup({ countUsage: true });
    await w.enrolled();
    const reply = await w.send(w.question(null));
    expect(reply.headers.get("X-Zeros-Report-Room")).toBe("1");
    expect(RemoteDirectoryReplySchema.parse(await reply.json()).state).toBe("directory");
    const first = await directory(w);
    expect(await w.ask(first.revision)).toBe("unchanged");
    const { collectUsage } = await import("./usage.js");
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await collectUsage(pool, vi.fn());
      expect(log.mock.calls).toEqual([["[remote-machines] missing_usage_rooms", 1]]);
    } finally { log.mockRestore(); }
    expect(await w.says(w.room())).toBe(204);
    expect((await w.send(w.question(null))).headers.has("X-Zeros-Report-Room")).toBe(false);
  });

  it.each(["off", "personal"])("leaves the directory headers alone for %s", async kind => {
    const w = await setup({ countUsage: kind !== "off" });
    await w.enrolled(w.admin, kind === "personal" ? null : w.org);
    expect((await w.send(w.question(null))).headers.has("X-Zeros-Report-Room")).toBe(false);
  });

  it("backs off unchanged counters to an hour and returns to ten minutes on traffic", async () => {
    const w = await setup({ countUsage: true }), id = await w.enrolled(), room = w.room();
    expect(await w.says(room)).toBe(204);
    const { collectUsage } = await import("./usage.js");
    const times: number[] = [];
    for (let minute = 0; minute <= 140; minute += 5) {
      await pool.query("UPDATE remote_machines SET last_answered_at=clock_timestamp() WHERE id=$1", [id]);
      await collectUsage(pool, async () => {
        times.push(minute);
        const messages = minute < 100 ? 1 : 12;
        return { counterId: room.slot, messages, bytes: messages * 4 };
      }, usageStart() + minute * 60_000);
    }
    expect(times).toEqual([0, 10, 30, 70, 130, 140]);
  });

  it("brings the next read forward on a selection report without putting an earlier read back", async () => {
    const w = await setup({ countUsage: true }), id = await w.enrolled(w.priya, null);
    const report = async (organizationId: string | null) =>
      expect((await w.as(w.priya, "POST", "/usage", { machineIds: [id], organizationId })).status).toBe(204);
    await report(w.org);
    await pool.query("UPDATE remote_usage_rooms SET delay_minutes=60, next_at=now()+interval '1 hour' WHERE machine_id=$1", [id]);
    await report(w.org);
    const { collectUsage } = await import("./usage.js");
    const room = w.room(), read = vi.fn(async () => ({ counterId: room.slot, messages: 0, bytes: 0 }));
    expect(await w.says(room)).toBe(204);
    await pool.query("UPDATE remote_machines SET last_answered_at=clock_timestamp() WHERE id=$1", [id]);
    // Ticks are ten minutes apart. Missing the one a minute from now would mean an eleven-minute wait.
    const next = Date.now() + 60_000;
    await collectUsage(pool, read, next);
    expect(read).toHaveBeenCalledTimes(1);
    const state = async () => (await pool.query("SELECT next_at,delay_minutes FROM remote_usage_rooms WHERE machine_id=$1", [id])).rows[0];
    expect(await state()).toEqual({ delay_minutes: 10, next_at: new Date(next + 600_000) });
    const earlier = new Date(Date.now() - 60_000);
    await pool.query("UPDATE remote_usage_rooms SET next_at=$2 WHERE machine_id=$1", [id, earlier]);
    await report(null);
    expect(await state()).toEqual({ delay_minutes: 0, next_at: earlier });
  });

  it("stops after the current group of ten rooms", async () => {
    const w = await setup({ countUsage: true });
    const { startUsage } = await import("./usage.js");
    await pool.query(`INSERT INTO remote_machines(id,owner_user_id,host_id,profile_id,host_key,name,offline_history,room_id,room_slot,last_answered_at)
      SELECT gen_random_uuid(),$1,gen_random_uuid(),gen_random_uuid(),$2,'computer','allowed',lpad(n::text,22,'0'),lpad(n::text,22,'0'),clock_timestamp()
      FROM generate_series(1,11) n`, [w.priya,w.host.key]);
    let resume!: () => void;
    const hold = new Promise<void>(resolve => { resume = resolve; });
    const read = vi.fn(async (_user: string, room: { roomId: string }) => {
      await hold;
      return { counterId: room.roomId, messages: 1, bytes: 10 };
    });
    const stop = startUsage(pool, read);
    try { await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(10)); }
    finally {
      const stopped = stop();
      resume();
      await stopped;
    }
    expect(read).toHaveBeenCalledTimes(10);
  });

  async function reachLimit(orgId: string, observed: number, amount = 100_000_000) {
    const { withSystemTx } = await import("../db.js");
    const { recordUsage } = await import("../organization-usage.js");
    await withSystemTx(pool, tx => recordUsage(tx, {
      orgId, kind: "connection_messages", scope: randomUUID(), amount, observedAt: new Date(observed),
    }));
  }

  it.each([1, 20, 21, 200])("shares ten updates between %i computers with a visible chat", async count => {
    const w = await setup({ countUsage: true, slowUsage: true });
    const { screenShare } = await import("./screen-share.js");
    const { withPlanOperator } = await import("../test-organization-plan.js");
    await withPlanOperator(pool, w.owner, client => client.query("INSERT INTO organization_plans(org_id,plan) VALUES ($1,'lite')", [w.org]));
    const { rows } = await pool.query<{ id: string }>(`INSERT INTO remote_machines(id,owner_user_id,host_id,profile_id,host_key,name,offline_history)
      SELECT gen_random_uuid(),$1,gen_random_uuid(),gen_random_uuid(),$2,'computer','allowed'
      FROM generate_series(1,$3) n RETURNING id`, [w.priya, w.host.key, count]);
    const now = usageStart();
    await reachLimit(w.org, now);
    const view = (id: string, visible = true, time = now) => screenShare(pool, id, visible, time);
    for (const { id } of rows) await view(id);
    const all = async () => (await Promise.all(rows.map(({ id }) => view(id)))).sort((a,b) => a!.position - b!.position);
    expect(await all()).toEqual(Array.from({ length: count }, (_, position) => ({ position, count })));
    expect(await view(rows.pop()!.id, false)).toBeNull();
    expect(await all()).toEqual(Array.from({ length: count - 1 }, (_, position) => ({ position, count: count - 1 })));
    if (rows.length) {
      expect((await view(rows[0]!.id, true, now + 30_200))?.count).toBe(rows.length);
      expect(await view(rows[0]!.id, true, now + 45_000)).toEqual({ count: 1, position: 0 });
    }
  });

  const month = (plan: PlanId) => ORGANIZATION_PLANS[plan].connectionMessagesPerMonth!;
  it.each<[string, PlanId | null, number, string]>([
    ...(["lite", "pro", "max", "ultra"] as const).flatMap((plan): [string, PlanId, number, string][] => [
      [`slows a given ${plan} plan at its month`, plan, month(plan), "0/1"],
      [`leaves a given ${plan} plan alone one message below it`, plan, month(plan) - 1, "normal"],
    ]),
    ["never slows internal", "internal", 10 * month("ultra"), "normal"],
    ["never slows an organization without a given plan", null, 10 * month("ultra"), "normal"],
  ])("%s", async (_, plan, messages, pace) => {
    const { slowUsage, countUsage } = loadConfig({ ...hostedTestEnv(), ...workosTestEnv(), RAILWAY_ENVIRONMENT_NAME: "alpha",
      AUTH_AUDIENCE: "https://api.example.test", DATABASE_URL: "postgres://fixture@localhost/fixture", DATABASE_MIGRATIONS_ON_BOOT: "false" }).remoteMachines!;
    const w = await setup({ slowUsage, countUsage });
    await w.enrolled(w.admin, w.org);
    if (plan) {
      const { withPlanOperator } = await import("../test-organization-plan.js");
      await withPlanOperator(pool, w.owner, client => client.query("INSERT INTO organization_plans(org_id,plan) VALUES ($1,$2)", [w.org, plan]));
    }
    await reachLimit(w.org, w.now(), messages);
    const answer = await w.app.request(DIRECTORY_PATH, { method: "POST", body: JSON.stringify(w.question(null)), headers: { "X-Zeros-Chat-View": "1" } });
    expect(answer.headers.get("X-Zeros-Chat-Pace")?.split("@")[0]).toBe(pace);
  });

  it("gives only a newer computer a pace and lifts it at a new month or plan", async () => {
    const w = await setup({ countUsage: true, slowUsage: true });
    await w.enrolled(w.admin, w.org);
    const look = async (view?: string) => {
      const answer = await w.app.request(DIRECTORY_PATH, { method: "POST", body: JSON.stringify(w.question(null)),
        ...(view && { headers: { "X-Zeros-Chat-View": view } }) });
      expect(answer.status).toBe(200);
      expect(RemoteDirectoryReplySchema.parse(await answer.json()).state).toBe("directory");
      return answer.headers.get("X-Zeros-Chat-Pace")?.split("@")[0] ?? null;
    };
    await pool.query(`INSERT INTO remote_usage_months(org_id,period_start,period_end,messages,bytes)
      VALUES ($1,$2,$3,100000000,1)`, [w.org, new Date(w.now() - 1000), new Date(w.now() + 60000)]);
    expect(await look("1")).toBe("normal");
    const { withPlanOperator } = await import("../test-organization-plan.js");
    await withPlanOperator(pool, w.owner, client => client.query("INSERT INTO organization_plans(org_id,plan) VALUES ($1,'lite')", [w.org]));
    expect(await look()).toBeNull();
    expect(await look("0")).toBe("normal");
    // Personal and transfer totals cannot slow an organization. Only the shared ledger can.
    expect(await look("1")).toBe("normal");
    await reachLimit(w.org, w.now());
    expect(await look("1")).toBe("0/1");
    const plan = (id: string) => withPlanOperator(pool, w.owner, client => client.query("UPDATE organization_plans SET plan=$2 WHERE org_id=$1", [w.org,id]));
    for (const id of ["pro","internal","free"]) {
      await plan(id);
      expect(await look("1")).toBe("normal");
    }
    await plan("lite");
    expect(await look("1")).toBe("0/1");
    const today = new Date(w.now());
    w.advance(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1) - w.now());
    expect(await look("1")).toBe("normal");
  });

  it("counts every additional message while sharing, and stops sharing when the selected membership ends", async () => {
    const w = await setup({ countUsage: true, slowUsage: true });
    const id = await w.enrolled(w.priya, null), room = w.room();
    expect(await w.says(room)).toBe(204);
    const { withPlanOperator } = await import("../test-organization-plan.js");
    const { withUserTx } = await import("../db.js");
    const { collectUsage } = await import("./usage.js");
    const { screenShare } = await import("./screen-share.js");
    await withPlanOperator(pool, w.owner, client => client.query("INSERT INTO organization_plans(org_id,plan) VALUES ($1,'lite')", [w.org]));
    const start = Math.floor(Date.now() / 86400000) * 86400000 - 3600000;
    const read = async (messages: number, time: number) => {
      await pool.query("UPDATE remote_machines SET last_answered_at=$2 WHERE id=$1", [id, new Date(time)]);
      await collectUsage(pool, async () => ({ counterId: room.slot, messages, bytes: messages * 2 }), time);
    };
    expect((await w.as(w.priya, "POST", "/usage", { machineIds: [id], organizationId: w.org })).status).toBe(204);
    await read(100000000, start);
    expect(await screenShare(pool, id, true, start)).toEqual({ position: 0, count: 1 });
    expect((await withUserTx(pool, w.priya, tx => tx.query("SELECT * FROM remote_usage_screens"))).rowCount).toBe(0);
    await read(100000070, start + 600_000);
    expect((await pool.query("SELECT messages FROM remote_usage_months WHERE org_id=$1", [w.org])).rows).toEqual([{ messages: "100000070" }]);
    await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [w.org, w.priya]);
    expect(await screenShare(pool, id, true, start + 600_001)).toBeNull();
    expect((await pool.query("SELECT * FROM remote_usage_screens")).rowCount).toBe(0);
  });

  it("counts a room once across readers, late answers, a new counter and a month boundary", async () => {
    const w = await setup({ countUsage: true }), id = await w.enrolled(w.admin, null), room = w.room();
    expect(await w.says(room)).toBe(204);
    const { collectUsage } = await import("./usage.js");
    const counterId = w.room().slot;
    let reads = 0, now = Date.UTC(2027, 0, 31, 17), seen = 1;
    const look = async (messages: number, counter = counterId) => {
      await pool.query("UPDATE remote_machines SET last_answered_at = to_timestamp($1) WHERE id=$2", [seen++, id]);
      now += 3_600_000;
      const read = async (user: string, target: typeof room) => {
        expect(user).toBe(w.admin);
        expect(target).toEqual(room);
        reads++;
        return { counterId: counter, messages, bytes: messages * 100 };
      };
      await Promise.all([collectUsage(pool, read, now), collectUsage(pool, read, now)]);
    };
    await look(10);
    expect(reads).toBe(1);
    const { withUserTx } = await import("../db.js");
    for (const table of ["remote_usage_rooms", "remote_usage_counters", "remote_usage_months"]) {
      expect((await pool.query("SELECT * FROM " + table)).rowCount).toBe(1);
      expect((await withUserTx(pool, w.admin, tx => tx.query("SELECT * FROM " + table))).rowCount).toBe(0);
    }
    await look(10);
    await look(6);
    await look(12);
    await look(3, w.room().slot);
    expect(reads).toBe(5);
    const quiet = vi.fn(async () => { throw Error("nothing new"); });
    await collectUsage(pool, quiet, now + 3_600_000);
    expect(quiet).not.toHaveBeenCalled();
    now = Date.UTC(2027, 1, 1);
    await look(14);
    expect((await pool.query("SELECT org_id, user_id, messages, bytes, period_start, period_end FROM remote_usage_months ORDER BY period_start")).rows).toEqual([
      { org_id: null, user_id: w.admin, messages: "15", bytes: "1500", period_start: new Date(Date.UTC(2027,0,1)), period_end: new Date(Date.UTC(2027,1,1)) },
      { org_id: null, user_id: w.admin, messages: "2", bytes: "200", period_start: new Date(Date.UTC(2027,1,1)), period_end: new Date(Date.UTC(2027,2,1)) },
    ]);
  });

  it("attributes only a personal owner's selected membership and checks it again when adding", async () => {
    const w = await setup({ countUsage: true }), id = await w.enrolled(w.priya, null), room = w.room();
    await w.says(room);
    const select = async (user: string, organizationId: string | null) => (await w.as(user, "POST", "/usage", { machineIds: [id], organizationId })).status;
    expect(await select(w.admin, w.org)).toBe(404);
    expect(await select(w.priya, randomUUID())).toBe(403);
    const { collectUsage } = await import("./usage.js");
    let now = Math.floor(Date.now() / 86400000) * 86400000 - 3600000;
    const look = async (messages: number) => {
      await pool.query("UPDATE remote_machines SET last_answered_at = clock_timestamp() WHERE id=$1", [id]);
      now += 600_000;
      await collectUsage(pool, async () => ({ counterId: room.slot, messages, bytes: messages * 100 }), now);
    };
    await look(3);
    expect(await select(w.priya, w.org)).toBe(204);
    await look(10);
    await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [w.org, w.priya]);
    await look(15);
    expect((await pool.query("SELECT org_id, user_id, messages FROM remote_usage_months ORDER BY org_id NULLS LAST")).rows).toEqual([
      { org_id: w.org, user_id: null, messages: "7" }, { org_id: null, user_id: w.priya, messages: "8" },
    ]);
  });

  type World = Awaited<ReturnType<typeof setup>>;
  it("looks up the room under the administrator who got its ticket, even after another enrolled it", async () => {
    const w = await setup({ countUsage: true }), id = await w.enrolled(), room = w.room();
    const { collectUsage } = await import("./usage.js");
    const { admitMachineToRelay } = await import("./machines.js");
    const { withSystemTx } = await import("../db.js");
    expect(await w.says(null)).toBe(204);
    await withSystemTx(pool, tx => admitMachineToRelay(tx, w.owner, w.host, room, true));
    await withSystemTx(pool, tx => admitMachineToRelay(tx, w.stranger, w.host, room, true));
    // A repeat of the previous statement can arrive while the new ticket is waiting.
    expect(await w.says(null)).toBe(204);
    expect(await w.says(room)).toBe(204);
    await pool.query("UPDATE remote_machines SET last_answered_at=clock_timestamp() WHERE id=$1", [id]);
    const read = vi.fn(async () => ({ counterId: room.slot, messages: 10, bytes: 200 }));
    await collectUsage(pool, read);
    expect(read).toHaveBeenCalledExactlyOnceWith(w.owner, room);
  });
  it("adds actual traffic to the shared hourly connection counter once", async () => {
    const w = await setup({ countUsage: true }), id = await w.enrolled(), room = w.room();
    expect(await w.says(room)).toBe(204);
    const { collectUsage } = await import("./usage.js");
    const start = usageStart();
    for (const [minute, messages] of [[0,10], [10,15], [20,15], [40,22]] as const) {
      await pool.query("UPDATE remote_machines SET last_answered_at=clock_timestamp() WHERE id=$1", [id]);
      await collectUsage(pool, async () => ({ counterId: room.slot, messages, bytes: messages * 4 }), start + minute * 60_000);
    }
    expect((await pool.query("SELECT scope, amount, hour_start FROM organization_usage WHERE org_id=$1 AND kind='connection_messages'", [w.org])).rows)
      .toEqual([{ scope: id, amount: "22", hour_start: new Date(start) }]);
    const { organizationUsage } = await import("../organization-usage.js");
    const { withSystemTx } = await import("../db.js");
    const month = (await pool.query("SELECT * FROM remote_usage_months WHERE org_id=$1", [w.org])).rows[0];
    const usage = await withSystemTx(pool, tx => organizationUsage(tx, w.org, month.period_start, month.period_end));
    expect(usage.connectionMessages).toBe(BigInt(month.messages));
  });

  it("counts for the only paid organization and otherwise keeps the personal total", async () => {
    const w = await setup({ countUsage: true }), id = await w.enrolled(w.priya, null), room = w.room();
    expect(await w.says(room)).toBe(204);
    const { withPlanOperator } = await import("../test-organization-plan.js");
    const { collectUsage } = await import("./usage.js");
    const paid = (org: string) => withPlanOperator(pool, w.owner, client =>
      client.query("INSERT INTO organization_plans(org_id,plan) VALUES ($1,'pro')", [org]));
    const personal = randomUUID();
    await pool.query("INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES ($1::uuid,$1::uuid::text,'Personal',$2,true,false)", [personal, w.priya]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES ($1,$2,'owner')", [personal, w.priya]);
    let now = Math.floor(Date.now() / 86400000) * 86400000 - 3600000;
    const look = async (messages: number) => {
      await pool.query("UPDATE remote_machines SET last_answered_at=clock_timestamp() WHERE id=$1", [id]);
      now += 600_000;
      await collectUsage(pool, async () => ({ counterId: room.slot, messages, bytes: messages * 4 }), now);
    };
    await look(3);
    await paid(personal);
    await look(9);
    await paid(w.org);
    await look(10);
    expect((await pool.query("SELECT org_id,user_id,messages FROM remote_usage_months ORDER BY org_id NULLS LAST")).rows).toEqual([
      { org_id: personal, user_id: null, messages: "6" }, { org_id: null, user_id: w.priya, messages: "4" },
    ]);
  });

  it("selects an organization for 200 computers together without changing another person's selection", async () => {
    const w = await setup({ countUsage: true }), other = await w.enrolled(w.admin, null);
    const own = (await pool.query<{ id: string }>(`INSERT INTO remote_machines(id,owner_user_id,host_id,profile_id,host_key,name,offline_history)
      SELECT gen_random_uuid(),$1,gen_random_uuid(),gen_random_uuid(),$2,'computer','allowed' FROM generate_series(1,200)
      RETURNING id`, [w.priya, w.host.key])).rows.map(row => row.id);
    const select = async (machineIds: string[]) => (await w.as(w.priya, "POST", "/usage", { machineIds, organizationId: w.org })).status;
    expect(await select([...own, other])).toBe(400);
    expect(await select([other])).toBe(404);
    expect(await select(own)).toBe(204);
    const rows = await pool.query("SELECT machine_id FROM remote_usage_rooms WHERE selected_org_id=$1", [w.org]);
    expect(rows.rows.map(row => row.machine_id).sort()).toEqual(own.sort());
  });

  it("splits 200 active rooms between servers, leaves quiet ones alone and retries an unavailable room", async () => {
    const w = await setup({ countUsage: true });
    const { collectUsage } = await import("./usage.js");
    await pool.query(`INSERT INTO remote_machines(id,owner_user_id,host_id,profile_id,host_key,name,offline_history,room_id,room_slot,last_answered_at)
      SELECT gen_random_uuid(),$1,gen_random_uuid(),gen_random_uuid(),$2,'computer','allowed',lpad(n::text,22,'0'),lpad(n::text,22,'0'),clock_timestamp()
      FROM generate_series(1,200) n`, [w.priya,w.host.key]);
    const seen = new Set<string>();
    let calls = 0;
    const read = async (_user: string, room: { roomId: string }) => {
      calls++;
      seen.add(room.roomId);
      if (calls === 1) throw Error("offline");
      return { counterId: room.roomId, messages: 10, bytes: 200 };
    };
    const now = usageStart();
    await Promise.all([collectUsage(pool, read, now), collectUsage(pool, read, now)]);
    expect([calls, seen.size]).toEqual([200, 200]);
    await collectUsage(pool, read, now + 600_000);
    expect(calls).toBe(201);
    expect((await pool.query("SELECT messages,bytes FROM remote_usage_months")).rows).toEqual([{ messages: "2000", bytes: "40000" }]);
  }, 30_000);
  it.each(["organization", "computer"])("removes a room with its %s", async removed => {
    const w = await setup({ countUsage: true }), machine = await w.enrolled();
    expect(await w.says(w.room())).toBe(204);
    const rows = () => pool.query("SELECT machine_id FROM remote_usage_rooms WHERE machine_id=$1", [machine]);
    expect((await rows()).rowCount).toBe(1);
    if (removed === "computer") await pool.query("DELETE FROM remote_machines WHERE id=$1", [machine]);
    else await pool.query("DELETE FROM organizations WHERE id=$1", [w.org]);
    expect((await rows()).rowCount).toBe(0);
  });
  const directory = async (w: World, after: number | null = null) => {
    const answer = await w.ask(after);
    if (answer === "unchanged") throw new Error("unchanged");
    return answer;
  };

  it("enrolls an organization's machine for its administrators only, once, by the host's own key", async () => {
    const w = await setup();
    expect((await w.as(w.priya, "POST", "", w.enrollment(w.priya, w.org))).status).toBe(403);
    expect((await w.as(w.stranger, "POST", "", w.enrollment(w.stranger, w.org))).status).toBe(404);
    for (const change of [{ signature: "A".repeat(86) }, { hostKey: pair().key }, { hostId: randomUUID() }, { organizationId: null }])
      expect(await w.as(w.admin, "POST", "", w.enrollment(w.admin, w.org, change))).toMatchObject({ status: 403, body: { error: { code: "machine_proof_invalid" } } });
    // Someone who saw the owner's proof can't enroll the machine as their own.
    expect((await w.as(w.admin, "POST", "", w.enrollment(w.owner, w.org))).status).toBe(403);
    const old = w.enrollment(w.admin, w.org);
    w.advance(11 * 60_000);
    expect(await w.as(w.admin, "POST", "", old)).toMatchObject({ status: 409, body: { error: { code: "machine_clock_wrong" } } });

    const machineId = await w.enrolled();
    expect(await w.enrolled()).toBe(machineId);
    expect(await w.as(w.admin, "POST", "", w.enrollment(w.admin, null))).toMatchObject({ status: 409, body: { error: { code: "machine_already_enrolled" } } });
    expect(await directory(w)).toMatchObject({
      maxAgeMs: 86_400_000, projects: [], members: [],
      machine: { machineId, kind: "organization", ownerId: w.org, trustedPeople: false, offlineHistory: "prohibited" },
    });
    expect((await pool.query("SELECT action FROM audit_log WHERE org_id = $1", [w.org])).rows).toEqual([{ action: "remote_machine.enrolled" }]);
  });

  it("answers only the host that was enrolled, and only for its own question", async () => {
    const w = await setup();
    await w.enrolled();
    const status = async (value: unknown) => (await w.send(value)).status;
    const other = { ...pair(), hostId: w.host.hostId, profileId: w.host.profileId };
    expect(await status(w.question(null))).toBe(200);
    expect(await status(w.question(null, {}, other))).toBe(403);
    expect(await status(w.question(null, { hostId: randomUUID() }))).toBe(403);
    expect(await status({ ...w.question(null), payload: w.question(null).payload })).toBe(403);
    expect(await status(w.question(null, { at: w.now() - 11 * 60_000 }))).toBe(409);
    expect(await status(w.question(null, { formats: { oldest: 4, newest: 5 } }))).toBe(409);
    expect(await status(w.question(null, { extra: 1 }))).toBe(400);
    expect(await status("x")).toBe(400);
    expect(await status({ ...w.question(null), payload: " ".repeat(5000) })).toBe(400);
  });

  it("names people and what they may do, and nothing by itself", async () => {
    const w = await setup();
    const machineId = await w.enrolled();
    const set = (body: unknown, who = w.admin, person = w.priya) => w.as(who, "PUT", `/${machineId}/people/${person}`, body);
    expect((await set(plain(project(w.web)), w.priya)).status).toBe(404);
    expect((await set(plain(project(w.web)), w.stranger)).status).toBe(404);
    expect((await set(plain(project(w.web)), w.admin, w.stranger)).status).toBe(404);
    expect((await set(plain(project(randomUUID())))).status).toBe(404);
    expect((await set({ trusted: true, fullTerminal: false, projects: [] })).body).toMatchObject({ error: { code: "machine_trust_off" } });
    expect((await set({ trusted: false, fullTerminal: true, projects: [] })).status).toBe(400);
    expect((await set(plain(project(w.web, { capabilities: ["run-agent"] })))).status).toBe(400);
    expect((await set(plain(project(w.web), project(w.web)))).status).toBe(400);
    expect((await directory(w)).members).toEqual([]);

    await pool.query("INSERT INTO github_authorizations(owner_user_id, app_variant, github_login, github_user_id) VALUES ($1, 'github.com', 'priya-dev', '42')", [w.priya]);
    expect((await set(plain(project(w.web, { workspaceLimit: 3 })))).status).toBe(204);
    const { key, reply } = await w.device(w.priya, machineId);
    expect(reply.status).toBe(204);
    expect(await directory(w)).toMatchObject({
      projects: [{ projectId: w.web, name: "Web" }],
      members: [{ accountId: w.priya, name: "Priya", role: "member", trusted: false, fullTerminal: false, devices: [key],
        git: { githubUserId: "42", name: "priya-dev", email: "42+priya-dev@users.noreply.github.com" },
        projects: [{ projectId: w.web, capabilities: ["edit", "read"], otherWorkspaces: true, workspaceLimit: 3 }] }],
    });
    // Once she is one of its people she may know of it, not run it.
    expect((await set(plain(), w.priya)).status).toBe(403);
    expect((await w.as(w.priya, "GET", `/${machineId}`)).status).toBe(403);
    const listed = async (who: string) => (await w.as(who, "GET")).body!.machines as RemoteMachine[];
    expect(await listed(w.priya)).toMatchObject([{ machineId, administer: false, devices: [key], hostKey: w.host.key }]);
    expect(await listed(w.owner)).toMatchObject([{ machineId, administer: true, devices: null }]);
    expect(await listed(w.stranger)).toEqual([]);
    expect((await w.as(w.owner, "GET", `/${machineId}`)).body as RemoteMachineDetail).toMatchObject({ people: [{ accountId: w.priya, devices: 1 }] });
  });

  it.each([[20, false], [200, true]] as const)("lets one person have %i personal computers and another once one was released", async (limit, manyDevices) => {
    const w = await setup({ manyDevices }), one = () => w.enrollment(w.priya, null, {}, { ...pair(), hostId: randomUUID(), profileId: randomUUID() }), another = () => w.as(w.priya, "POST", "", one());
    const first = await w.enrolled(w.priya, null);
    // Without the routes, which let one person change sixty things a minute.
    for (let n = 1; n < limit - 1; n++) await w.machines.enroll(w.priya, one());
    expect((await another()).status).toBe(201);
    expect(REMOTE_PERSONAL_MACHINE_LIMIT).toBe(20);
    expect(await another()).toMatchObject({ status: 409, body: { error: { code: "machine_limit" } } });
    expect(await w.enrolled(w.priya, null)).toBe(first);
    expect((await w.as(w.priya, "GET")).body!.machines).toHaveLength(limit);
    expect((await w.as(w.priya, "DELETE", `/${first}`)).status).toBe(204);
    expect((await another()).status).toBe(201);
  }, 60_000);

  it("takes a device only from the person whose device proves its key", async () => {
    const w = await setup();
    const machineId = await w.enrolled();
    await w.as(w.admin, "PUT", `/${machineId}/people/${w.priya}`, plain());
    await w.as(w.admin, "PUT", `/${machineId}/people/${w.owner}`, plain());
    const phone = pair();
    expect((await w.device(w.admin, machineId)).reply.status).toBe(404);
    expect((await w.device(w.stranger, machineId)).reply.status).toBe(404);
    expect((await w.device(w.priya, machineId, phone, { deviceKey: pair().key })).reply.status).toBe(403);
    expect((await w.device(w.priya, machineId, phone, { signature: signed(remoteMachineDeviceProof({ accountId: w.owner, machineId, at: w.now() }), phone.privateKey) })).reply.status).toBe(403);
    expect((await w.device(w.priya, machineId, phone, { at: w.now() + 1 })).reply.status).toBe(403);
    expect((await w.device(w.priya, machineId, phone)).reply.status).toBe(204);
    expect((await w.device(w.priya, machineId, phone)).reply.status).toBe(204);
    expect((await w.device(w.owner, machineId, phone)).reply.body).toMatchObject({ error: { code: "machine_device_taken" } });
    for (let n = 1; n < 20; n++) expect((await w.device(w.priya, machineId)).reply.status).toBe(204);
    expect((await w.device(w.priya, machineId)).reply.body).toMatchObject({ error: { code: "machine_limit" } });
    expect((await w.as(w.owner, "POST", `/${machineId}/devices/remove`, { deviceKey: phone.key })).status).toBe(204);
    expect((await directory(w)).members.find(row => row.accountId === w.priya)!.devices).not.toContain(phone.key);
  });

  it("never takes back a device that was removed, however it went: it pairs again with a new key", async () => {
    const w = await setup();
    const machineId = await w.enrolled(), path = `/${machineId}/people/${w.priya}`;
    const devices = async () => (await directory(w)).members.find(row => row.accountId === w.priya)?.devices ?? [];
    const again = async (key: ReturnType<typeof pair>, who = w.priya) => (await w.device(who, machineId, key)).reply;
    const gone = { status: 409, body: { error: { code: "machine_device_removed" } } };
    await w.as(w.admin, "PUT", path, plain());
    await w.as(w.admin, "PUT", `/${machineId}/people/${w.owner}`, plain());

    const stolen = pair(), own = pair();
    for (const key of [stolen, own]) expect((await again(key)).status).toBe(204);
    expect((await w.as(w.admin, "POST", `/${machineId}/devices/remove`, { deviceKey: stolen.key })).status).toBe(204);
    expect(await again(stolen)).toMatchObject(gone);
    expect(await again(stolen, w.owner)).toMatchObject(gone);
    expect((await w.as(w.priya, "POST", `/${machineId}/devices/remove`, { deviceKey: own.key })).status).toBe(204);
    expect(await again(own)).toMatchObject(gone);
    expect(await devices()).toEqual([]);

    const before = pair();
    expect((await again(before)).status).toBe(204);
    await w.as(w.admin, "DELETE", path);
    await w.as(w.admin, "PUT", path, plain());
    expect(await again(before)).toMatchObject(gone);
    expect(await again(stolen)).toMatchObject(gone);

    const staying = pair();
    expect((await again(staying)).status).toBe(204);
    await pool.query("DELETE FROM organization_members WHERE org_id = $1 AND user_id = $2", [w.org, w.priya]);
    await pool.query("INSERT INTO organization_members(org_id, user_id, role) VALUES ($1, $2, 'member')", [w.org, w.priya]);
    await w.as(w.admin, "PUT", path, plain());
    expect(await again(staying)).toMatchObject(gone);
    expect(await devices()).toEqual([]);
    const fresh = pair();
    expect((await again(fresh)).status).toBe(204);
    expect(await devices()).toEqual([fresh.key]);
    // Kept without whose it was, and gone with the machine.
    expect((await pool.query("SELECT * FROM remote_machine_removed_devices LIMIT 1")).fields.map(field => field.name).sort()).toEqual(["device_key", "machine_id", "removed_at"]);
    await pool.query("DELETE FROM remote_machines WHERE id = $1", [machineId]);
    expect((await pool.query("SELECT 1 FROM remote_machine_removed_devices")).rowCount).toBe(0);
  });

  it("keeps which sign-in a device registered under last", async () => {
    const w = await setup(), machineId = await w.enrolled(w.admin, null), laptop = pair();
    for (const session of [null, "first", "second"]) {
      w.sign(session);
      expect((await w.device(w.admin, machineId, laptop)).reply.status).toBe(204);
      expect((await pool.query("SELECT provider_session_id AS id FROM remote_machine_devices")).rows).toEqual([{ id: session }]);
    }
  });

  const ended = async (id: string) => expect(await ingestWorkOSManagementEvent(pool, { id: `event_${randomUUID()}`, event: "session.revoked", createdAt: new Date().toISOString(),
    data: { id, userId: "user_sam", updatedAt: new Date().toISOString() } }, "webhook")).toEqual({ status: "applied" });

  it("takes a device off every computer when its sign-in ends at the service", async () => {
    const w = await setup({ holdMs: 2_000 }), machineId = await w.enrolled(w.admin, null), laptop = pair(), other = pair();
    w.sign("first");
    await w.device(w.admin, machineId, laptop);
    w.sign("second");
    await w.device(w.admin, machineId, other);
    const held = await directory(w), waiting = directory(w, held.revision);
    await ended("first");
    expect((await waiting).members[0]!.devices).toEqual([other.key]);
  });

  /** One device on a person's computer with its own sign-in, and how it signs itself out. */
  const signedIn = async (revokeSession: (id: string) => Promise<void> = async () => {}) => {
    const w = await setup(), machineId = await w.enrolled(w.admin, null), laptop = pair(), other = pair();
    for (const [session, device] of [["first", laptop], ["second", other]] as const) {
      await pool.query("INSERT INTO auth_sessions(provider_session_id, provider_sub, user_id, client_kind) VALUES ($1, 'user_sam', $2, 'desktop')", [session, w.admin]);
      w.sign(session);
      await w.device(w.admin, machineId, device);
    }
    const routes = createWorkOSNativeRevocationRoutes({
      verifyDesktopBearer: async () => ({ subject: "user_sam", sessionId: "first" }), revokeSession,
      listSessions: async () => ({ data: ["first", "second"].map(id => ({ id, status: "active" })), listMetadata: { after: null } }),
    } as never, { signsOut: (subject, sessionId) => deviceSignsOut(pool, subject, sessionId) });
    return {
      laptop: laptop.key, other: other.key,
      listed: async () => (await pool.query<{ key: string }>("SELECT device_key AS key FROM remote_machine_devices")).rows.map(row => row.key).sort(),
      signOut: async (scope: string) => (await routes.request("/auth/desktop-revoke", { method: "POST",
        headers: { authorization: "Bearer fixture", "content-type": "application/json" }, body: JSON.stringify({ scope }) })).status,
    };
  };
  const unreachable = async () => { throw new Error("unreachable"); };

  it.each(["current", "all"])("keeps a device that signs itself out, also when the service says so twice: %s", async scope => {
    const { laptop, other, listed, signOut } = await signedIn();
    expect(await signOut(scope)).toBe(200);
    for (const id of ["first", "first", "second"]) {
      expect(await listed()).toEqual([laptop, other].sort());
      await ended(id);
    }
    expect(await listed()).toEqual([laptop]);
  });

  it.each(["current", "all"])("takes a device off when its sign-in ends later than a sign-out that the service didn't hear: %s", async scope => {
    const { other, listed, signOut } = await signedIn(unreachable);
    expect(await signOut(scope)).toBe(503);
    await ended("first");
    expect(await listed()).toEqual([other]);
  });

  it("keeps a device that signs itself out while another sign-in can't be ended, or asks again once it is over", async () => {
    const over = new Set<string>();
    const { laptop, other, listed, signOut } = await signedIn(async id => {
      if (id === "second" || over.has(id)) throw new Error("not now");
      over.add(id);
    });
    for (const scope of ["all", "current", "all"]) expect(await signOut(scope)).toBe(503);
    await ended("first");
    expect(await listed()).toEqual([laptop, other].sort());
  });

  it("keeps a device whose sign-in isn't known when another one ends", async () => {
    const w = await setup(), machineId = await w.enrolled(w.admin, null), laptop = pair();
    await w.device(w.admin, machineId, laptop);
    await ended("first");
    expect((await directory(w)).members[0]!.devices).toEqual([laptop.key]);
  });

  it("offers an administrator the organization's people and projects, and makes a project that starts nothing in the cloud", async () => {
    const w = await setup();
    const machineId = await w.enrolled(), path = `/${machineId}/projects`;
    expect((await w.as(w.priya, "POST", path, { name: "Phone" })).status).toBe(404);
    const made = await w.as(w.admin, "POST", path, { name: "Phone" });
    expect(made.status).toBe(201);
    expect((await w.as(w.owner, "POST", path, { name: "phone" })).body).toMatchObject({ error: { code: "project_name_taken" } });
    expect((await w.as(w.admin, "POST", path, { name: " " })).status).toBe(400);
    const { organization } = (await w.as(w.admin, "GET", `/${machineId}`)).body as RemoteMachineDetail;
    expect(organization!.members.map(row => row.name)).toEqual(["Arun", "Olga", "Priya"]);
    expect(organization!.projects.map(row => row.name)).toEqual(["API", "Phone", "Web"]);
    expect((await pool.query("SELECT level, copy_requested_at, (SELECT count(*)::int FROM cloud_project_repositories) AS repositories FROM cloud_projects WHERE id = $1",
      [made.body!.projectId])).rows).toEqual([{ level: "organization", copy_requested_at: null, repositories: 0 }]);
  });

  it("gives one revision to one list, and a higher one to every change", async () => {
    const w = await setup();
    const machineId = await w.enrolled(), path = `/${machineId}/people/${w.priya}`;
    await w.as(w.admin, "PUT", path, plain(project(w.web), project(w.api)));
    const first = await directory(w);
    expect(await w.ask(first.revision)).toBe("unchanged");
    expect((await directory(w)).revision).toBe(first.revision);
    // Said again as it was, nothing changed.
    await w.as(w.admin, "PUT", path, plain(project(w.api), project(w.web)));
    expect(await w.ask(first.revision)).toBe("unchanged");
    // A device's saved chats are kept under what its person may read, so what else they may do leaves that alone.
    await w.as(w.admin, "PUT", path, plain(project(w.web, { capabilities: ["read"], workspaceLimit: 2 }), project(w.api)));
    const less = await directory(w, first.revision);
    expect(less.revision).toBeGreaterThan(first.revision);
    expect(less.members[0]!.projects.map(row => row.revision)).toEqual(first.members[0]!.projects.map(row => row.revision));
    await w.as(w.admin, "PUT", path, plain(project(w.web, { capabilities: ["read"], otherWorkspaces: false }), project(w.api)));
    const second = await directory(w, less.revision);
    const access = (value: RemoteDirectory, id: string) => value.members[0]!.projects.find(row => row.projectId === id)?.revision;
    expect(access(second, w.api)).toBe(access(first, w.api));
    expect(access(second, w.web)).toBeGreaterThan(access(first, w.web)!);
    // Taken and given back, it is another access.
    await w.as(w.admin, "PUT", path, plain(project(w.web, { capabilities: ["read"] })));
    await w.as(w.admin, "PUT", path, plain(project(w.web, { capabilities: ["read"] }), project(w.api)));
    expect(access(await directory(w), w.api)).toBeGreaterThan(access(first, w.api)!);
  });

  it("still reaches a host that knows more than a restored backup", async () => {
    const w = await setup();
    await w.enrolled();
    const known = (await directory(w)).revision + 5_000_000;
    const answer = await directory(w, known);
    expect(answer.revision).toBeGreaterThan(known);
    expect(await w.ask(answer.revision)).toBe("unchanged");
  });

  it("wakes a waiting host for a removal, a role and someone leaving, whose access never comes back by itself", async () => {
    const w = await setup({ holdMs: 20_000 });
    const machineId = await w.enrolled();
    await w.as(w.admin, "PUT", `/${machineId}/people/${w.priya}`, plain(project(w.web)));
    let held = await directory(w);
    const next = async (change: () => Promise<unknown>) => {
      const waiting = directory(w, held.revision);
      await new Promise(resolve => setTimeout(resolve, 100));
      const at = performance.now();
      await change();
      held = await waiting;
      expect(performance.now() - at).toBeLessThan(2_000);
      return held.members;
    };
    expect(await next(async () => {
      await pool.query("UPDATE organization_members SET role = 'admin' WHERE org_id = $1 AND user_id = $2", [w.org, w.priya]);
      await pool.query("INSERT INTO security_events(kind, org_id, user_id, payload) VALUES ('organization.authorization_changed', $1, $2, '{}')", [w.org, w.priya]);
    })).toMatchObject([{ role: "admin" }]);
    expect(await next(() => pool.query("DELETE FROM organization_members WHERE org_id = $1 AND user_id = $2", [w.org, w.priya]))).toEqual([]);
    await pool.query("INSERT INTO organization_members(org_id, user_id, role) VALUES ($1, $2, 'member')", [w.org, w.priya]);
    expect((await directory(w)).members).toEqual([]);
    await w.as(w.admin, "PUT", `/${machineId}/people/${w.priya}`, plain(project(w.web)));
    held = await directory(w);
    expect(await next(() => w.as(w.admin, "DELETE", `/${machineId}/people/${w.priya}`))).toEqual([]);
  });

  it("takes a person's devices off every list at once when their staff role ends, and shows them again with it", async () => {
    const w = await setup({ holdMs: 20_000 }), machineId = await w.enrolled();
    await w.as(w.admin, "PUT", `/${machineId}/people/${w.priya}`, plain(project(w.web)));
    await w.as(w.admin, "PUT", `/${machineId}/people/${w.owner}`, plain());
    const { key } = await w.device(w.priya, machineId), { key: other } = await w.device(w.owner, machineId);
    let held = await directory(w);
    const role = async (next: string | null) => {
      const waiting = directory(w, held.revision);
      await new Promise(resolve => setTimeout(resolve, 100));
      const at = performance.now();
      await pool.query("UPDATE users SET staff_role=$2 WHERE id=$1", [w.priya, next]);
      held = await waiting;
      expect(performance.now() - at).toBeLessThan(2_000);
      return Object.fromEntries(held.members.map(row => [row.accountId, row.devices]));
    };
    expect(await role(null)).toEqual({ [w.owner]: [other], [w.priya]: [] });
    expect((await w.as(w.priya, "GET")).body).toMatchObject({ error: { code: "remote_machines_not_available" } });
    expect(await role("developer")).toEqual({ [w.owner]: [other], [w.priya]: [key] });
    await pool.query("UPDATE users SET staff_role=NULL WHERE id=$1", [w.priya]);
    expect((await w.as(w.priya, "POST", `/${machineId}/devices/remove`, { deviceKey: key })).status).toBe(204);
  });

  it("tells every waiting computer at once when connections are paused, removes nothing, and goes on with the same list", async () => {
    const w = await setup({ holdMs: 20_000 }), machineId = await w.enrolled();
    await w.as(w.admin, "PUT", `/${machineId}/people/${w.priya}`, plain(project(w.web)));
    await w.device(w.priya, machineId);
    const pause = (paused: boolean) => pool.query("INSERT INTO remote_access_pause(paused) VALUES($1) ON CONFLICT (singleton) DO UPDATE SET paused=excluded.paused", [paused]);
    const before = await directory(w), waiting = w.send(w.question(before.revision));
    await new Promise(resolve => setTimeout(resolve, 100));
    const at = performance.now();
    await pause(true);
    const told = await waiting;
    expect(performance.now() - at).toBeLessThan(2_000);
    expect([told.status, await told.json()]).toEqual([503, { error: { code: "remote-access-paused", message: "Zeros has paused connections between computers. Nothing was removed." } }]);
    expect((await w.send(w.question(null))).status).toBe(503);
    await pause(false);
    expect(await directory(w)).toMatchObject({ revision: before.revision, members: before.members });
    // One that is taken away meanwhile still hears it.
    await pause(true);
    expect((await w.as(w.admin, "DELETE", `/${machineId}`)).status).toBe(204);
    expect((await directory(w)).members).toEqual([]);
  });

  it("holds one question from each host, and lets go when the host does", async () => {
    const w = await setup({ holdMs: 20_000 });
    await w.enrolled();
    const { revision } = await directory(w);
    const first = w.ask(revision);
    await new Promise(resolve => setTimeout(resolve, 100));
    const gone = new AbortController(), second = w.send(w.question(revision), gone.signal);
    expect(await first).toBe("unchanged");
    gone.abort();
    await second.catch(() => undefined);
    await vi.waitFor(async () => expect((await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE state = 'idle in transaction' AND datname = current_database()")).rows[0].n).toBe(0));
  });

  it("refuses a change made from an old view of a person or a rule, so two administrators never overwrite each other", async () => {
    const w = await setup();
    const machineId = await w.enrolled(), path = `/${machineId}/people/${w.priya}`;
    const stale = { status: 409, body: { error: { code: "machine_changed" } } };
    const detail = async () => (await w.as(w.admin, "GET", `/${machineId}`)).body as RemoteMachineDetail;
    const seen = async () => {
      const { trusted, fullTerminal, projects } = (await detail()).people.find(row => row.accountId === w.priya)!;
      return { trusted, fullTerminal, projects };
    };

    expect((await w.as(w.admin, "PUT", path, { ...plain(project(w.web)), expected: null })).status).toBe(204);
    expect(await w.as(w.owner, "PUT", path, { ...plain(project(w.api)), expected: null })).toMatchObject(stale);
    const first = await seen();
    // The same access said in another order is the same access.
    expect((await w.as(w.owner, "PUT", path, { ...plain(project(w.web), project(w.api)),
      expected: { ...first, projects: first.projects.map(row => ({ ...row, capabilities: [...row.capabilities].reverse() })) } })).status).toBe(204);
    expect(await w.as(w.admin, "PUT", path, { ...plain(project(w.web, { capabilities: ["read"] })), expected: first })).toMatchObject(stale);
    expect((await seen()).projects.map(row => row.projectId).sort()).toEqual([w.web, w.api].sort());
    const both = await seen();
    await w.as(w.owner, "DELETE", path);
    expect(await w.as(w.admin, "PUT", path, { ...plain(project(w.web)), expected: both })).toMatchObject(stale);
    expect((await detail()).people).toEqual([]);

    const rule = (who: string, body: unknown) => w.as(who, "PATCH", `/${machineId}`, body);
    expect((await rule(w.admin, { maxAgeMs: 3_600_000, expected: { maxAgeMs: 86_400_000 } })).status).toBe(204);
    expect(await rule(w.owner, { maxAgeMs: 900_000, expected: { maxAgeMs: 86_400_000 } })).toMatchObject(stale);
    // Another rule changed at the same time stays as it was made.
    expect((await rule(w.owner, { offlineHistory: "allowed", expected: { offlineHistory: "prohibited" } })).status).toBe(204);
    expect((await detail()).settings).toEqual({ trustedPeople: false, offlineHistory: "allowed", maxAgeMs: 3_600_000 });
    expect((await rule(w.owner, { expected: { maxAgeMs: 3_600_000 } })).status).toBe(400);
  });

  it("says in format 2 that a computer may not update by itself, only to one that reads it, and in format 1 again once it may", async () => {
    const w = await setup(), machineId = await w.enrolled(), reads = { formats: { oldest: 1, newest: 2 } };
    await w.as(w.admin, "PUT", `/${machineId}/people/${w.priya}`, plain(project(w.web)));
    const text = async (after: number | null, change = {}) => {
      const answer = await (await w.send(w.question(after, change))).json() as { state: string; directory?: { payload: string } };
      return answer.directory ? answer.directory.payload.replace(/"nonce":"[^"]+"/, "") : answer.state;
    };
    // Whoever asks, as long as nothing needs it: the text from before there was a format 2.
    const before = await text(null), { revision } = JSON.parse(before.replace(/,,/, ",")) as RemoteDirectory;
    expect(before).toMatch(/^\{"format":1,/);
    expect(before).not.toMatch(/automaticUpdates|agentsMayControl/);
    expect(await text(null, reads)).toBe(before);

    const rule = (body: unknown, who = w.admin) => w.as(who, "PATCH", `/${machineId}`, body);
    expect((await rule({ automaticUpdates: false, expected: { automaticUpdates: true } })).status).toBe(204);
    const off = await w.ask(revision, reads) as RemoteDirectory;
    expect(off).toMatchObject({ format: 2, machine: { automaticUpdates: false } });
    expect(off.revision).toBeGreaterThan(revision);
    expect(await rule({ automaticUpdates: false, expected: { automaticUpdates: true } }, w.owner)).toMatchObject({ status: 409, body: { error: { code: "machine_changed" } } });

    // One that reads only format 1 is told everything else as before, under a number of its own.
    const older = await directory(w);
    expect(older).toMatchObject({ format: 1, members: off.members });
    expect(older.machine).not.toHaveProperty("automaticUpdates");
    const again = await w.ask(older.revision, reads) as RemoteDirectory;
    expect([again.format, again.revision > older.revision]).toEqual([2, true]);

    await rule({ automaticUpdates: true });
    const on = await w.ask(again.revision, reads) as RemoteDirectory;
    expect([on.format, on.revision > again.revision, on.machine]).toEqual([1, true, older.machine]);
    // A later computer that no longer reads format 1.
    const later = await w.ask(on.revision, { formats: { oldest: 2, newest: 3 } }) as RemoteDirectory;
    expect([later.format, later.revision > on.revision]).toEqual([2, true]);
    // The app that asks for the rule gets it. An older one reads the answer strictly.
    expect((await w.as(w.admin, "GET", `/${machineId}?updates=1`)).body!.settings).toMatchObject({ automaticUpdates: true });
    expect((await w.as(w.admin, "GET", `/${machineId}`)).body!.settings).not.toHaveProperty("automaticUpdates");
  });

  it("says in format 3 that no agent from elsewhere may hand work to a computer, and to an older one everything but that", async () => {
    const w = await setup({ holdMs: 20_000 }), machineId = await w.enrolled(), reads = (newest: number) => ({ formats: { oldest: 1, newest } });
    await w.as(w.admin, "PUT", `/${machineId}/people/${w.priya}`, plain(project(w.web)));
    const rule = (body: unknown, who = w.admin) => w.as(who, "PATCH", `/${machineId}`, body);
    const start = await w.ask(null, reads(3)) as RemoteDirectory;
    expect([start.format, start.machine]).toEqual([1, expect.not.objectContaining({ agentsFromElsewhere: expect.anything() })]);
    // It hears of the change while it waits.
    const waiting = w.ask(start.revision, reads(3));
    expect((await rule({ agentsFromElsewhere: false, expected: { agentsFromElsewhere: true } })).status).toBe(204);
    const off = await waiting as RemoteDirectory;
    expect(off).toMatchObject({ format: 3, machine: { agentsFromElsewhere: false }, members: start.members });
    expect(await rule({ agentsFromElsewhere: false, expected: { agentsFromElsewhere: true } }, w.owner)).toMatchObject({ status: 409, body: { error: { code: "machine_changed" } } });
    expect((await rule({ agentsFromElsewhere: false }, w.priya)).status).toBeGreaterThanOrEqual(403);

    for (const newest of [1, 2]) {
      const older = await w.ask(null, reads(newest)) as RemoteDirectory;
      expect([older.format, older.machine, older.members]).toEqual([1, start.machine, start.members]);
    }
    await rule({ automaticUpdates: false });
    const second = await w.ask(null, reads(2)) as RemoteDirectory;
    expect([second.format, second.machine]).toEqual([2, { ...start.machine, automaticUpdates: false }]);
    expect(await w.ask(null, reads(3))).toMatchObject({ format: 3, machine: { automaticUpdates: false, agentsFromElsewhere: false } });

    await rule({ automaticUpdates: true }); await rule({ agentsFromElsewhere: true });
    const on = await w.ask(null, reads(3)) as RemoteDirectory;
    expect([on.format, on.machine]).toEqual([1, start.machine]);
    // Each rule only for an app that says it knows it.
    const settings = async (query: string) => (await w.as(w.admin, "GET", `/${machineId}${query}`)).body!.settings;
    expect([await settings("?updates=1&elsewhere=1"), await settings("?updates=1")]).toEqual([expect.objectContaining({ agentsFromElsewhere: true, automaticUpdates: true }), expect.not.objectContaining({ agentsFromElsewhere: true })]);
  });

  it("allows trust on the machine in the same step as the first person trusted, and never against an administrator who has since ended it", async () => {
    const w = await setup();
    const machineId = await w.enrolled(), path = `/${machineId}/people/${w.priya}`;
    const trusted = { trusted: true, fullTerminal: false, projects: [project(w.web)] };
    const allowed = async () => ((await w.as(w.admin, "GET", `/${machineId}`)).body as RemoteMachineDetail).settings.trustedPeople;
    expect((await w.as(w.admin, "PUT", path, trusted)).body).toMatchObject({ error: { code: "machine_trust_off" } });
    expect((await w.as(w.admin, "PUT", path, { ...plain(project(w.web)), allowTrust: true })).status).toBe(400);
    expect((await w.as(w.priya, "PUT", path, { ...trusted, allowTrust: true })).status).toBe(404);
    expect(await allowed()).toBe(false);
    expect((await w.as(w.admin, "PUT", path, { ...trusted, allowTrust: true, expected: null })).status).toBe(204);
    expect(await directory(w)).toMatchObject({ machine: { trustedPeople: true }, members: [{ accountId: w.priya, trusted: true }] });
    await w.as(w.owner, "PATCH", `/${machineId}`, { trustedPeople: false });
    expect(await w.as(w.admin, "PUT", path, { ...trusted, allowTrust: true, expected: { trusted: true, fullTerminal: false, projects: trusted.projects } }))
      .toMatchObject({ status: 409, body: { error: { code: "machine_changed" } } });
    expect(await allowed()).toBe(false);
    // Turning trust on is recorded as its own change.
    expect((await pool.query("SELECT subject->'fields' AS fields FROM audit_log WHERE org_id = $1 AND action = 'remote_machine.changed' ORDER BY id LIMIT 1", [w.org])).rows)
      .toEqual([{ fields: ["trustedPeople"] }]);
  });

  it("keeps the last person who can administer the computer among its people", async () => {
    const w = await setup();
    const machineId = await w.enrolled(), path = (who: string) => `/${machineId}/people/${who}`;
    for (const who of [w.owner, w.admin, w.priya]) await w.as(w.admin, "PUT", path(who), plain(project(w.web)));
    expect((await w.as(w.admin, "DELETE", path(w.owner))).status).toBe(204);
    expect(await w.as(w.admin, "DELETE", path(w.admin))).toMatchObject({ status: 409, body: { error: { code: "machine_last_administrator" } } });
    expect((await w.as(w.admin, "DELETE", path(w.priya))).status).toBe(204);
    expect((await directory(w)).members.map(row => row.accountId)).toEqual([w.admin]);
    // Losing the role or leaving the organization always counts, whoever is left.
    await pool.query("DELETE FROM organization_members WHERE org_id = $1 AND user_id = $2", [w.org, w.admin]);
    expect((await directory(w)).members).toEqual([]);
  });

  it("ends every trust when the machine stops allowing it, and keeps settings to an organization's machines", async () => {
    const w = await setup();
    const machineId = await w.enrolled();
    expect((await w.as(w.admin, "PATCH", `/${machineId}`, { trustedPeople: true, offlineHistory: "allowed", maxAgeMs: 900_000 })).status).toBe(204);
    expect((await w.as(w.admin, "PATCH", `/${machineId}`, { maxAgeMs: 899_999 })).status).toBe(400);
    expect((await w.as(w.admin, "PATCH", `/${machineId}`, {})).status).toBe(400);
    expect((await w.as(w.admin, "PUT", `/${machineId}/people/${w.priya}`, { trusted: true, fullTerminal: true, projects: [] })).status).toBe(204);
    expect(await directory(w)).toMatchObject({ maxAgeMs: 900_000, machine: { trustedPeople: true, offlineHistory: "allowed" }, members: [{ trusted: true, fullTerminal: true }] });
    expect((await w.as(w.priya, "PATCH", `/${machineId}`, { trustedPeople: false })).status).toBe(403);
    expect((await w.as(w.admin, "PATCH", `/${machineId}`, { trustedPeople: false })).status).toBe(204);
    expect(await directory(w)).toMatchObject({ machine: { trustedPeople: false, offlineHistory: "allowed" }, members: [{ trusted: false, fullTerminal: false }] });
  });

  it("tells a person which projects are theirs on a computer, only when asked, and never someone else's", async () => {
    const w = await setup(), machineId = await w.enrolled();
    const set = (...ids: string[]) => w.as(w.admin, "PUT", `/${machineId}/people/${w.priya}`, plain(...ids.map(id => project(id))));
    const listed = async (who: string, query = "?projects=1") => (await w.as(who, "GET", query)).body!.machines as Record<string, unknown>[];
    expect((await set(w.web, w.api)).status).toBe(204);
    expect((await listed(w.priya))[0]!.projects).toEqual([w.web, w.api].sort());
    RemoteMachineListSchema.parse({ machines: await listed(w.priya) });

    // An app from before asks without it and reads the answer strictly.
    for (const query of ["", "?projects=0", "?projects"]) {
      const [machine] = await listed(w.priya, query);
      expect(Object.keys(machine!)).toEqual(["machineId", "kind", "organizationId", "name", "hostId", "profileId", "hostKey", "lastAnsweredAt", "administer", "devices"]);
    }
    // They administer it without being one of its people.
    for (const who of [w.owner, w.admin]) expect((await listed(who))[0]).toMatchObject({ administer: true, devices: null });
    for (const who of [w.owner, w.admin]) expect((await listed(who))[0]).not.toHaveProperty("projects");

    expect((await set(w.web)).status).toBe(204);
    expect((await listed(w.priya))[0]!.projects).toEqual([w.web]);
    await pool.query("DELETE FROM cloud_projects WHERE id = $1", [w.web]);
    expect((await listed(w.priya))[0]!.projects).toEqual([]);
    expect((await w.as(w.admin, "DELETE", `/${machineId}/people/${w.priya}`)).status).toBe(204);
    expect(await listed(w.priya)).toEqual([]);
  });

  it("names no projects on a personal machine", async () => {
    const w = await setup();
    await w.enrolled(w.priya, null);
    const [machine] = (await w.as(w.priya, "GET", "?projects=1")).body!.machines;
    expect(machine).toMatchObject({ kind: "personal", devices: [] });
    expect(machine).not.toHaveProperty("projects");
  });

  it("gives a personal machine its owner and nobody else", async () => {
    const w = await setup();
    const machineId = await w.enrolled(w.priya, null);
    const { key, reply } = await w.device(w.priya, machineId);
    expect(reply.status).toBe(204);
    expect(await directory(w)).toMatchObject({ maxAgeMs: null, projects: [], machine: { kind: "personal", ownerId: w.priya, trustedPeople: false, offlineHistory: "allowed" },
      members: [{ accountId: w.priya, devices: [key], projects: [] }] });
    for (const who of [w.owner, w.admin, w.stranger]) {
      expect((await w.as(who, "GET", `/${machineId}`)).status).toBe(404);
      expect((await w.as(who, "DELETE", `/${machineId}`)).status).toBe(404);
    }
    expect((await w.as(w.priya, "PATCH", `/${machineId}`, { trustedPeople: true })).body).toMatchObject({ error: { code: "machine_personal" } });
    expect((await w.as(w.priya, "PUT", `/${machineId}/people/${w.admin}`, plain())).body).toMatchObject({ error: { code: "machine_personal" } });
    expect((await w.as(w.priya, "PATCH", `/${machineId}`, { name: "Studio" })).status).toBe(204);
    expect((await w.as(w.priya, "GET")).body!.machines).toMatchObject([{ name: "Studio" }]);
  });

  it("tells a released machine that nobody may use it, for 30 days, without its name", async () => {
    const w = await setup();
    const machineId = await w.enrolled();
    await w.as(w.admin, "PUT", `/${machineId}/people/${w.priya}`, plain(project(w.web)));
    await w.device(w.priya, machineId);
    const { revision } = await directory(w);
    expect((await w.as(w.priya, "DELETE", `/${machineId}`)).status).toBe(403);
    expect((await w.as(w.owner, "DELETE", `/${machineId}`)).status).toBe(204);
    expect(await directory(w, revision)).toMatchObject({ members: [], projects: [] });
    expect((await w.as(w.admin, "GET")).body!.machines).toEqual([]);
    expect((await pool.query("SELECT name FROM remote_machines")).rows).toEqual([{ name: null }]);
    const again = await w.enrolled();
    expect(again).not.toBe(machineId);
    expect((await directory(w)).machine.machineId).toBe(again);
    const daysAgo = (days: number) => pool.query("UPDATE remote_machines SET released_at = clock_timestamp() - make_interval(days => $2) WHERE id = $1", [machineId, days]);
    await daysAgo(29);
    await purgeRemoved(pool);
    expect((await pool.query("SELECT id FROM remote_machines")).rowCount).toBe(2);
    await daysAgo(31);
    // By itself, and again and again: no host asks here.
    const stop = startRemovedPurge(pool, true, 20);
    try {
      const left = async () => (await pool.query("SELECT id FROM remote_machines")).rows;
      await expect.poll(left).toEqual([{ id: again }]);
      await pool.query("UPDATE remote_machines SET released_at = clock_timestamp() - interval '31 days', name = NULL WHERE id = $1", [again]);
      await expect.poll(left).toEqual([]);
    } finally { await stop(); }
  });

  it("keeps the room only a personal computer's own key names, until it is released", async () => {
    const w = await setup(), room = w.room();
    expect(await w.says(room)).toEqual([403, "machine_proof_invalid"]);
    const machineId = await w.enrolled(w.priya, null);
    for (const refused of [w.says(room, {}, { ...w.host, privateKey: pair().privateKey }), w.says(room, {}, w.host, REMOTE_DIRECTORY_CONTEXTS.request)])
      expect(await refused).toEqual([403, "machine_proof_invalid"]);
    expect(await w.says({ ...room, slot: "short" })).toEqual([400, "invalid_request"]);
    // Only a computer that is gone may hear that its proof counts for nothing.
    expect(await w.says(room, { at: w.now() - 11 * 60_000 })).toEqual([409, "machine_clock_wrong"]);
    const kept = async () => (await pool.query("SELECT room_id, room_slot FROM remote_machines WHERE id = $1", [machineId])).rows[0];
    expect(await kept()).toEqual({ room_id: null, room_slot: null });
    for (const named of [room, room, null, room]) {
      expect(await w.says(named)).toBe(204);
      expect(await kept()).toEqual({ room_id: named?.roomId ?? null, room_slot: named?.slot ?? null });
    }
    expect((await w.as(w.priya, "GET")).body!.machines[0]).not.toHaveProperty("room_id");
    expect((await w.remove(w.priya, machineId)).status).toBe(200);
    for (const named of [null, w.room()]) expect(await w.says(named)).toEqual([410, "machine_released"]);
    expect(await kept()).toEqual({ room_id: room.roomId, room_slot: room.slot });
    const other = { ...pair(), hostId: randomUUID(), profileId: randomUUID() };
    await w.as(w.admin, "POST", "", w.enrollment(w.admin, w.org, {}, other));
    expect(await w.says(room, {}, other)).toEqual([409, "not_personal"]);
  });

  it("removes a person's own computer and answers its room's removal as often as it is asked", async () => {
    const w = await setup(), room = w.room();
    const machineId = await w.enrolled(w.priya, null);
    await w.device(w.priya, machineId);
    await w.says(room);
    for (const who of [w.owner, w.stranger]) expect(await w.remove(who, machineId)).toMatchObject({ status: 404 });
    expect(await w.remove(w.priya, machineId, { freed: true })).toMatchObject({ status: 409, code: "machine_not_released" });
    const first = await w.remove(w.priya, machineId);
    expect(first).toMatchObject({ status: 200, removal: { action: "remove", owner: w.issuer.owner(w.priya), ...room, at: w.now() } });
    expect((await w.as(w.priya, "GET")).body!.machines).toEqual([]);
    expect(await directory(w)).toMatchObject({ members: [{ accountId: w.priya, devices: [] }] });
    expect((await pool.query("SELECT name FROM remote_machines")).rows).toEqual([{ name: null }]);
    w.advance(20 * 24 * 60 * 60_000);
    const again = await w.remove(w.priya, machineId);
    expect(again).toMatchObject({ status: 200, removal: { ...room, at: w.now() } });
    expect(again.removal.nonce).not.toBe(first.removal.nonce);
    expect(await w.remove(w.priya, machineId, { freed: true })).toMatchObject({ status: 200, removal: null });
    expect(await w.remove(w.priya, machineId)).toMatchObject({ status: 200, removal: null });
    const organization = await w.enrolled(w.admin, w.org);
    expect(await w.remove(w.admin, organization)).toMatchObject({ status: 404 });
  });

  it("never ends the room of a computer that came back, when its old record is removed again", async () => {
    const w = await setup(), room = w.room();
    const before = await w.enrolled(w.priya, null);
    await w.says(room);
    await w.remove(w.priya, before);
    const after = await w.enrolled(w.priya, null);
    expect(after).not.toBe(before);
    expect(await w.says(room)).toBe(204);
    expect(await w.remove(w.priya, before)).toMatchObject({ status: 200, removal: null });
    expect(await w.remove(w.priya, after)).toMatchObject({ status: 200, removal: room });
    // Another person's record is never touched, whatever its room is called.
    const other = { ...pair(), hostId: randomUUID(), profileId: randomUUID() };
    await w.as(w.admin, "POST", "", w.enrollment(w.admin, null, {}, other));
    expect(await w.says(room, {}, other)).toBe(204);
    expect(await w.remove(w.priya, after)).toMatchObject({ removal: room });
  });

  it("keeps what an older app and an older host do", async () => {
    const w = await setup(), room = w.room();
    const machineId = await w.enrolled(w.priya, null);
    await w.says(room);
    expect(await w.as(w.priya, "DELETE", `/${machineId}`)).toEqual({ status: 204, body: null });
    expect((await w.as(w.priya, "DELETE", `/${machineId}`)).status).toBe(404);
    // A newer app still frees the room an older one left.
    expect(await w.remove(w.priya, machineId)).toMatchObject({ status: 200, removal: room });
  });

  it("refuses an edit that would make the list too large to read, and keeps the one it had", async () => {
    const w = await setup();
    const machineId = await w.enrolled();
    // 200 projects for each person passes 2 MB long before 200 people.
    const projects = Array.from({ length: 200 }, () => randomUUID());
    await pool.query("INSERT INTO cloud_projects(id, org_id, name, level) SELECT id, $2, 'Project ' || id, 'organization' FROM unnest($1::uuid[]) id", [projects, w.org]);
    const everything = { trusted: false, fullTerminal: false, projects: projects.map(id => project(id, { capabilities: ["read", "edit", "create-workspace", "commit-local", "push-publish", "run-agent", "terminal"] })) };
    const people = await Promise.all(Array.from({ length: 48 }, () => w.person("Person", "member")));
    await pool.query("INSERT INTO remote_machine_people(machine_id, user_id, org_id) SELECT $1, id, $3 FROM unnest($2::uuid[]) id", [machineId, people, w.org]);
    await pool.query(`INSERT INTO remote_machine_projects(machine_id, user_id, project_id, revision, capabilities, other_workspaces)
      SELECT $1, u, p, 1700000000000, ARRAY['commit-local','create-workspace','edit','push-publish','read','run-agent','terminal'], true FROM unnest($2::uuid[]) u, unnest($3::uuid[]) p`, [machineId, people.slice(0, 36), projects]);
    const before = await directory(w);
    let refused: unknown = null;
    for (const person of people.slice(36)) {
      const reply = await w.as(w.admin, "PUT", `/${machineId}/people/${person}`, everything);
      if (reply.status !== 204) { refused = reply; break; }
    }
    expect(refused).toMatchObject({ status: 409, body: { error: { code: "machine_directory_full" } } });
    const after = await directory(w, before.revision);
    expect(Buffer.byteLength(JSON.stringify(after))).toBeLessThan(2 * 1024 * 1024);
    expect(after.members.some(row => row.projects.length === 0)).toBe(true);
  }, 30_000);

  it("keeps the host's own directory client current: a device let in, a role, a removal", async () => {
    const load = (file: string) => import(new URL(`../../../desktop/src/engine/host/${file}`, import.meta.url).href);
    const { openHostStateDb } = await load("host-db.ts");
    const { HostDirectoryStore } = await load("directory-store.ts");
    const { HostDirectory } = await load("host-directory.ts");
    const { DirectoryRequests, askDirectoryAt } = await load("directory-requests.ts");
    const w = await setup({ holdMs: 20_000 });
    const machineId = await w.enrolled(), phone = pair();
    const folder = mkdtempSync(join(tmpdir(), "zeros-machine-")), db = openHostStateDb(join(folder, "host.db"), { bootId: randomUUID() });
    new HostDirectoryStore(db).enroll({ machineId, origin: "https://zeros.example", trust: { sequence: 1, key: w.signer.publicKey }, personalOwner: null }, Date.now());
    const directory = HostDirectory.open({
      db, identity: { hostId: w.host.hostId, profileId: w.host.profileId },
      signer: { publicKey: w.host.key, sign: (message: Uint8Array) => sign(null, message, w.host.privateKey).toString("base64url") },
      devices: { activeControllerIds: () => ["phone"], deviceKey: () => phone.key },
    })!;
    const problems: string[] = [], requests = new DirectoryRequests(directory, askDirectoryAt("http://127.0.0.1", {
      fetcher: ((url: URL, init: RequestInit) => w.app.request(url.pathname, init)) as typeof fetch }), { problem: (reason: string) => problems.push(reason) });
    const becomes = (reason: string | null) => vi.waitFor(() => expect(directory.refusal("phone")).toBe(reason), { timeout: 2_000, interval: 10 });
    try {
      expect(directory.refusal("phone")).toBe("directory-required");
      requests.start();
      await becomes("device-not-listed");
      await w.as(w.admin, "PUT", `/${machineId}/people/${w.priya}`, plain(project(w.web)));
      await w.device(w.priya, machineId, phone);
      await becomes(null);
      db.prepare("INSERT INTO host_repositories (repository_id, root, git_dir, git_dev, git_ino, approved_at) VALUES ('web', '/r', '/r/.git', '1', '1', 0)").run();
      db.prepare("INSERT INTO host_repository_projects VALUES ('web', ?, 0)").run(w.web);
      await vi.waitFor(() => expect(directory.member("phone", "web")).toMatchObject({ accountId: w.priya, trustedMachine: false, capabilities: ["edit", "read"] }));
      await pool.query("DELETE FROM organization_members WHERE org_id = $1 AND user_id = $2", [w.org, w.priya]);
      await becomes("not-a-member");
      expect(problems).toEqual([]);
    } finally {
      await requests.stop();
      db.close();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("lets any number of computers behind one address ask, and stops one that asks too often or has no proof", async () => {
    const w = await setup(), hosts = [w.host, ...Array.from({ length: 2 }, () => ({ ...pair(), hostId: randomUUID(), profileId: randomUUID() }))];
    for (const by of hosts) expect((await w.as(w.admin, "POST", "", w.enrollment(w.admin, w.org, {}, by))).status).toBe(201);
    const from = (address: string) => async (value: unknown) => (await w.app.request(DIRECTORY_PATH, { method: "POST", body: JSON.stringify(value), headers: { "X-Real-IP": address } })).status;
    const office = from("192.0.2.10"), statuses: number[] = [];
    for (let round = 0; round < 100; round++) statuses.push(...await Promise.all(hosts.map(by => office(w.question(null, {}, by)))));
    expect(new Set(statuses)).toEqual(new Set([200]));
    for (let extra = 0; extra < 20; extra++) await office(w.question(null));
    expect(await office(w.question(null))).toBe(429);
    expect(await office(w.question(null, {}, hosts[1]))).toBe(200);
    const forger = from("192.0.2.66"), forged = () => w.question(null, {}, { ...pair(), hostId: hosts[2]!.hostId, profileId: hosts[2]!.profileId });
    for (let tries = 0; tries < 240; tries++) expect(await forger(forged())).toBe(403);
    expect(await forger(forged())).toBe(429);
    expect(await office(w.question(null, {}, hosts[2]))).toBe(200);
  }, 60_000);

  it("is not reported as slow for the time it was meant to wait", async () => {
    const w = await setup({ holdMs: 300 }), said: string[] = [];
    await w.enrolled();
    const { revision } = await directory(w), app = new Hono();
    app.use("*", requestTiming({ slowMs: 200, log: line => { said.push(line); } }));
    app.route("/", w.app);
    const from = performance.now(), reply = await app.request(DIRECTORY_PATH, { method: "POST", body: JSON.stringify(w.question(revision)) });
    expect(await reply.json()).toEqual({ state: "unchanged" });
    expect(performance.now() - from).toBeGreaterThan(290);
    expect(said).toEqual([]);
  });

  it("never passes a name that hides or reorders text, and never an email address", async () => {
    const w = await setup();
    const machineId = await w.enrolled();
    const odd = await w.person("Pri\u202eya\u0007", "member"), nameless = await w.person(null, "member");
    for (const who of [odd, nameless]) expect((await w.as(w.admin, "PUT", `/${machineId}/people/${who}`, plain())).status).toBe(204);
    expect((await directory(w)).members.map(row => row.name).sort()).toEqual(["Member", "Priya"]);
  });
});
