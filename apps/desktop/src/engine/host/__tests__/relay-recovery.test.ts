// The host's side of Relay recovery passes: the ledger keeps each one's
// epoch, and after the room is registered again the host restores them,
// paced, into that room only.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { expect, it, onTestFinished } from "vitest";
import { randomToken } from "@zeros/protocol/relay/credentials";
import type { Pass } from "@zeros/protocol/relay/passes";
import { RelayRestoreRefused, type RestoreRefusal } from "../../transport/relay-link";
import { HostControllers } from "../controllers";
import { hostMigrations, openHostStateDb } from "../host-db";
import { RECOVERY_RESTORE_INTERVAL_MS, RECOVERY_RESTORE_MARGIN_MS, RelayRoutes } from "../relay-routes";

const day = 86_400_000;

function fixture() {
  const folder = mkdtempSync(path.join(os.tmpdir(), "relay-recovery-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const clock = { time: Date.now() };
  const now = () => clock.time;
  const db = openHostStateDb(path.join(folder, "host.db"), { bootId: randomUUID(), now });
  onTestFinished(() => { db.close(); });
  const controllers = new HostControllers(db, { hostId: randomUUID(), profileId: randomUUID() }, { now });
  const controllerId = controllers.issue({ repositories: { web: ["read"] } }).controllerId;
  const roomId = randomToken(16), otherRoom = randomToken(16);
  const sent: { passId: string; epoch: number; exp: number }[] = [];
  const answers = new Map<string, RestoreRefusal | "offline">();
  // The epoch the room is registered under now; each pass the broker signs carries it.
  const registration = { epoch: 1 };
  const revoked: string[] = [];
  const broker = {
    async issue(scope: Pass["scope"], until?: number): Promise<Pass> {
      return { roomId, passId: randomToken(16), scope, exp: Math.min(now() + 365 * day, until ?? Infinity), epoch: registration.epoch, signature: "s".repeat(86) };
    },
    async revoke(passId: string) { revoked.push(passId); },
    async restore(pass: { passId: string; epoch: number; exp: number }) {
      sent.push(pass);
      const answer = answers.get(pass.passId);
      if (answer === "offline") throw new Error("relay-connector-offline");
      if (answer) throw new RelayRestoreRefused(answer);
    },
  };
  const routes = new RelayRoutes(db, roomId, new Uint8Array(32).fill(1), broker, now);
  /** A recovery pass as issuance records it: the epoch it was signed under, with its set. */
  const recovery = (epoch: number, exp = now() + 300 * day, room = roomId) => {
    const passId = randomToken(16);
    db.prepare(`INSERT INTO host_relay_routes (room_id, pass_id, scope, expires_at, controller_id, issue_set, epoch)
      VALUES (?, ?, 'recovery', ?, ?, 1, ?)`).run(room, passId, exp, controllerId, epoch);
    return passId;
  };
  const row = (passId: string) => db.prepare("SELECT revoked, restored_epoch FROM host_relay_routes WHERE pass_id = ?").get(passId) as
    { revoked: number; restored_epoch: number | null } | undefined;
  const pauses: number[] = [];
  const options = { live: () => true, pause: async (ms: number) => { pauses.push(ms); }, log: (line: string) => logs.push(line) };
  const logs: string[] = [];
  return { db, controllers, controllerId, roomId, otherRoom, routes, sent, answers, recovery, row, pauses, options, logs, clock, now, registration, revoked };
}

it("restores this room's recovery passes of earlier registrations once into each, paced, skipping any near expiry", async () => {
  const f = fixture();
  const a = f.recovery(1), b = f.recovery(1, f.now() + 200 * day), current = f.recovery(2);
  const soon = f.recovery(1, f.now() + RECOVERY_RESTORE_MARGIN_MS - 1000);
  const elsewhere = f.recovery(1, undefined, f.otherRoom);
  f.db.prepare("INSERT INTO host_relay_routes (room_id, pass_id, scope, expires_at, controller_id, issue_set) VALUES (?, ?, 'session', ?, ?, 1)")
    .run(f.roomId, randomToken(16), f.now() + day, f.controllerId);
  expect(await f.routes.restore(2, f.options)).toEqual({ restored: 2, refused: {}, limited: false, interrupted: false });
  // Only this room's, only another epoch's, never one about to expire; the longest-lived first.
  expect(f.sent.map(pass => pass.passId)).toEqual([a, b]);
  expect(f.sent[0]).toEqual({ passId: a, epoch: 1, exp: expect.any(Number) });
  expect(f.pauses).toEqual([RECOVERY_RESTORE_INTERVAL_MS]);
  expect(f.row(a)).toEqual({ revoked: 0, restored_epoch: 2 });
  for (const id of [current, soon, elsewhere]) expect(f.row(id)).toEqual({ revoked: 0, restored_epoch: null });
  // A reconnection to the same registration sends nothing again; a later registration restores them again.
  expect(await f.routes.restore(2, f.options)).toMatchObject({ restored: 0 });
  expect(f.sent).toHaveLength(2);
  expect(await f.routes.restore(3, f.options)).toMatchObject({ restored: 3 });
  expect(f.sent.slice(2).map(pass => pass.passId).sort()).toEqual([a, b, current].sort());
});

it("retires a pass the room refuses as expired, invalid or revoked, logs a conflict without the pass, and stops at limit", async () => {
  const f = fixture();
  const ids = Array.from({ length: 6 }, (_, i) => f.recovery(1, f.now() + (300 - i) * day));
  f.answers.set(ids[0]!, "expired");
  f.answers.set(ids[1]!, "invalid");
  f.answers.set(ids[2]!, "revoked");
  f.answers.set(ids[3]!, "conflict");
  f.answers.set(ids[4]!, "limit");
  expect(await f.routes.restore(2, f.options)).toEqual({
    restored: 0, refused: { expired: 1, invalid: 1, revoked: 1, conflict: 1, limit: 1 }, limited: true, interrupted: false,
  });
  for (const id of ids.slice(0, 3)) expect(f.row(id)!.revoked).toBe(1);
  // Left alone for this registration, and named only by the start of its ID.
  expect(f.row(ids[3]!)).toEqual({ revoked: 0, restored_epoch: 2 });
  expect(f.logs).toEqual([`Relay holds recovery pass ${ids[3]!.slice(0, 6)}… under another registration; it is not restored.`]);
  expect(f.logs.join("")).not.toContain(ids[3]);
  expect(f.sent.map(pass => pass.passId)).toEqual(ids.slice(0, 5));
  // The next round resumes with what is left, once the room has space.
  f.answers.delete(ids[4]!);
  expect(await f.routes.restore(2, f.options)).toEqual({ restored: 2, refused: {}, limited: false, interrupted: false });
  expect(f.sent.slice(5).map(pass => pass.passId)).toEqual(ids.slice(4));
  // A retired pass is revoked in the room on the next flush, and never restored again; a conflict is tried in the next registration.
  f.answers.clear();
  expect(await f.routes.restore(3, f.options)).toMatchObject({ restored: 3 });
  expect(f.sent.slice(7).map(pass => pass.passId).sort()).toEqual(ids.slice(3).sort());
});

it("stops a round when the connector goes away or changes", async () => {
  const f = fixture();
  const ids = [f.recovery(1, f.now() + 300 * day), f.recovery(1, f.now() + 299 * day), f.recovery(1, f.now() + 298 * day)];
  f.answers.set(ids[1]!, "offline");
  expect(await f.routes.restore(2, f.options)).toEqual({ restored: 1, refused: {}, limited: false, interrupted: true });
  expect(f.row(ids[1]!)).toEqual({ revoked: 0, restored_epoch: null });
  f.answers.clear();
  let live = true;
  expect(await f.routes.restore(2, { ...f.options, pause: async () => { live = false; }, live: () => live }))
    .toMatchObject({ restored: 1, interrupted: true });
  expect(f.row(ids[2]!)).toEqual({ revoked: 0, restored_epoch: null });
  // Revoking the device retires its recovery passes with the rest.
  f.controllers.revoke(f.controllerId);
  for (const id of ids) expect(f.row(id)!.revoked).toBe(1);
  f.sent.length = 0;
  live = true;
  expect(await f.routes.restore(3, f.options)).toMatchObject({ restored: 0 });
  expect(f.sent).toEqual([]);
});

it("records an issued recovery pass under its registration, restores only the current one into the next, and none once revoked", async () => {
  const f = fixture();
  const first = await f.routes.recovery(f.controllerId, undefined, () => {});
  expect(f.db.prepare("SELECT scope, epoch, issue_set, revoked FROM host_relay_routes WHERE pass_id = ?").get(first.passId))
    .toEqual({ scope: "recovery", epoch: 1, issue_set: 0, revoked: 0 });
  // Its replacement, issued after the room was registered again, keeps its own epoch.
  f.registration.epoch = 2;
  const second = await f.routes.recovery(f.controllerId, f.now() + 30 * day, () => {});
  expect(second).toMatchObject({ epoch: 2, exp: f.now() + 30 * day });
  await f.routes.flush();
  expect(f.revoked).toEqual([first.passId]);
  expect(await f.routes.restore(3, f.options)).toMatchObject({ restored: 1 });
  expect(f.sent).toEqual([{ passId: second.passId, epoch: 2, exp: second.exp }]);
  // A pass that arrives already expired, or whose check fails, is retired at once and never restored.
  await expect(f.routes.recovery(f.controllerId, f.now() - 1, () => {})).rejects.toThrow("invalid-pass");
  await expect(f.routes.recovery(f.controllerId, undefined, () => { throw new Error("ended"); })).rejects.toThrow("ended");
  expect(f.row(second.passId)).toEqual({ revoked: 0, restored_epoch: 3 });
  // The room is told to drop the second; an expired pass needs no revoke.
  await f.routes.flush();
  expect(f.revoked).toHaveLength(2);
  f.controllers.revoke(f.controllerId);
  f.sent.length = 0;
  expect(await f.routes.restore(4, f.options)).toMatchObject({ restored: 0 });
  expect(f.sent).toEqual([]);
});

it("widens the route ledger for recovery passes, keeping every row, trigger and rule", () => {
  const db = new Database(":memory:");
  onTestFinished(() => { db.close(); });
  db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT (datetime('now')))");
  const before = hostMigrations().filter(m => m.version < 17);
  for (const m of before) db.exec(m.sql);
  const schema = () => db.prepare(`SELECT type, name, tbl_name FROM sqlite_master
    WHERE (tbl_name = 'host_relay_routes' OR sql LIKE '%host_relay_routes%') AND type IN ('index', 'trigger') ORDER BY name`).all();
  const kept = schema();
  db.prepare(`INSERT INTO host_controllers (controller_id, host_id, profile_id, credential_kind, secret_hash, grant_epoch, repositories, issued_at)
    VALUES ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000003', 'fixture', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1, '{}', 1)`).run();
  db.prepare("INSERT INTO host_relay_routes (room_id, pass_id, scope, expires_at, controller_id, issue_set) VALUES ('r', 's', 'session', 9, '00000000-0000-4000-8000-000000000001', 2)").run();
  db.prepare(`INSERT INTO host_relay_routes (room_id, pass_id, scope, expires_at, invitation_id, mode, deadline)
    VALUES ('r', 'p', 'pairing', 9, 'i', 'pair', 5)`).run();
  const rows = db.prepare("SELECT * FROM host_relay_routes ORDER BY pass_id").all();
  db.exec(hostMigrations().find(m => m.version === 17)!.sql);
  expect(schema()).toEqual(kept);
  expect(db.prepare(`SELECT room_id, pass_id, scope, expires_at, revoked, controller_id, invitation_id, mode, claimed_key, deadline, issue_set
    FROM host_relay_routes ORDER BY pass_id`).all()).toEqual(rows);
  const insert = (scope: string, epoch: number | null, restored: number | null = null) => () => db.prepare(`INSERT INTO host_relay_routes
    (room_id, pass_id, scope, expires_at, controller_id, issue_set, epoch, restored_epoch) VALUES ('r', ?, ?, 9, '00000000-0000-4000-8000-000000000001', 1, ?, ?)`)
    .run(randomToken(16), scope, epoch, restored);
  insert("recovery", 1)();
  // Only a recovery pass has an epoch, and it always has one.
  expect(insert("recovery", null)).toThrow(/CHECK/);
  expect(insert("session", 1)).toThrow(/CHECK/);
  expect(insert("reentry", null, 1)).toThrow(/CHECK/);
  expect(() => db.prepare(`INSERT INTO host_relay_routes (room_id, pass_id, scope, expires_at, mode, deadline)
    VALUES ('r', 'x', 'pairing', 9, 'pair', 5)`).run()).toThrow(/CHECK/);
  // A pass's epoch is fixed; revoking the device still retires its passes.
  expect(() => db.prepare("UPDATE host_relay_routes SET epoch = 2 WHERE scope = 'recovery'").run()).toThrow(/cannot be assigned again/);
  db.prepare("UPDATE host_relay_routes SET restored_epoch = 3 WHERE scope = 'recovery'").run();
  db.prepare("UPDATE host_controllers SET grant_epoch = grant_epoch + 1, revoked_at = 2 WHERE controller_id = '00000000-0000-4000-8000-000000000001'").run();
  expect(db.prepare("SELECT count(*) AS n FROM host_relay_routes WHERE controller_id = '00000000-0000-4000-8000-000000000001' AND revoked = 0").get()).toEqual({ n: 0 });
});

it("runs a round after the connection starts, waits longer after each full room, and reports counts only", async () => {
  const { restoreRounds, RECOVERY_LIMIT_FIRST_MS, RECOVERY_LIMIT_MAX_MS } = await import("../relay-routes");
  const timers: { run: () => void; ms: number; cancelled: boolean }[] = [];
  const later = (run: () => void, ms: number) => {
    const timer = { run, ms, cancelled: false };
    timers.push(timer);
    return { cancel: () => { timer.cancelled = true; } };
  };
  const results = [
    { restored: 3, refused: { limit: 1 }, limited: true, interrupted: false },
    ...Array.from({ length: 6 }, () => ({ restored: 0, refused: { limit: 1 }, limited: true, interrupted: false })),
    { restored: 2, refused: {}, limited: false, interrupted: false },
  ];
  let rounds = 0, live = true;
  const logs: string[] = [];
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const cancel = restoreRounds(async () => results[rounds++]!, { live: () => live, log: line => logs.push(line), random: () => 1, later });
  // Nothing runs in the turn that connected.
  expect(rounds).toBe(0);
  expect(timers.map(t => t.ms)).toEqual([0]);
  for (let i = 0; i < results.length; i++) {
    timers.at(-1)!.run();
    await settle();
  }
  expect(rounds).toBe(results.length);
  expect(timers.slice(1).map(t => t.ms)).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 600_000, 600_000]);
  expect(RECOVERY_LIMIT_FIRST_MS).toBe(30_000);
  expect(RECOVERY_LIMIT_MAX_MS).toBe(600_000);
  expect(logs[0]).toBe("Restored 3 recovery passes into the Relay room; refused: 1 limit.");
  expect(logs.at(-1)).toBe("Restored 2 recovery passes into the Relay room.");
  // A round that finished makes no more; a cancelled or ended connection stops the wait.
  expect(timers).toHaveLength(results.length);
  const again = restoreRounds(async () => results[0]!, { live: () => live, log: () => {}, random: () => 0, later });
  timers.at(-1)!.run();
  await settle();
  expect(timers.at(-1)!.ms).toBe(24_000);
  again();
  expect(timers.at(-1)!.cancelled).toBe(true);
  live = false;
  const before = rounds;
  restoreRounds(async () => results[rounds++]!, { live: () => live, log: () => {}, later });
  timers.at(-1)!.run();
  await settle();
  expect(rounds).toBe(before);
  // A failed round names only the error's kind, never its message, while its connection lives.
  live = true;
  const failures: string[] = [];
  restoreRounds(async () => { throw new TypeError("pass 0123456789abcdef"); }, { live: () => live, log: line => failures.push(line), later });
  timers.at(-1)!.run();
  await settle();
  expect(failures).toEqual(["Recovery restore stopped: TypeError."]);
  restoreRounds(async () => { live = false; throw new Error("closed"); }, { live: () => live, log: line => failures.push(line), later });
  timers.at(-1)!.run();
  await settle();
  expect(failures).toHaveLength(1);
  cancel();
});
