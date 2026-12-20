import type Database from "better-sqlite3";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HostControllers } from "../controllers";
import { generateDeviceKey } from "../device-keys";
import { openHostStateDb } from "../host-db";
import { HostPairings, type PairingFinal } from "../pairing";

const HOST = "00000000-0000-4000-8000-000000000001";
const PROFILE = "00000000-0000-4000-8000-000000000002";
const dirs: string[] = [];
const handles: Database.Database[] = [];
afterEach(() => {
  // Windows refuses to delete a database file that is still open.
  for (const db of handles.splice(0)) if (db.open) db.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setup(ttlMs = 5 * 60_000) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zpair-"));
  dirs.push(dir);
  const clock = { now: 1_800_000_000_000, mono: 0 };
  const db = openHostStateDb(path.join(dir, "host.db"), { bootId: "00000000-0000-4000-8000-000000000009", now: () => clock.now });
  handles.push(db);
  const controllers = new HostControllers(db, { hostId: HOST, profileId: PROFILE }, { now: () => clock.now });
  const pairings = new HostPairings({ controllers, hostKey: generateDeviceKey().signer.publicKey, now: () => clock.now, monotonic: () => clock.mono, ttlMs });
  const finals: PairingFinal[] = [];
  const open = (key = generateDeviceKey().signer.publicKey) => {
    const opened = pairings.open({ controllerKey: key, controllerName: "Mac", comparisonCode: () => "ABC123" }, final => finals.push(final));
    if (!opened.ok) throw new Error(opened.reason);
    return { ...opened, key };
  };
  return { db, clock, controllers, pairings, finals, open };
}

const grant = { repositories: { web: ["read" as const] } };

describe("host pairings", () => {
  it("lets exactly one final state win among approve, cancel, refuse and expiry", () => {
    const approvedFirst = setup();
    const a = approvedFirst.open();
    approvedFirst.pairings.confirm(a.pairingId);
    expect(approvedFirst.pairings.approve(a.pairingId, grant).ok).toBe(true);
    expect(approvedFirst.pairings.cancel(a.pairingId)).toBe(false);
    expect(approvedFirst.pairings.refuse(a.pairingId)).toBe(false);
    approvedFirst.clock.mono += 10 * 60_000;
    expect(approvedFirst.pairings.state(a.pairingId)).toBe("approved");
    expect(approvedFirst.finals.map(final => final.kind)).toEqual(["approved"]);

    const cancelledFirst = setup();
    const c = cancelledFirst.open();
    cancelledFirst.pairings.confirm(c.pairingId);
    expect(cancelledFirst.pairings.cancel(c.pairingId)).toBe(true);
    expect(cancelledFirst.pairings.approve(c.pairingId, grant)).toEqual({ ok: false, reason: "final" });
    expect(cancelledFirst.controllers.list()).toEqual([]);
    expect(cancelledFirst.finals).toEqual([{ kind: "cancelled" }]);

    const expiredFirst = setup();
    const e = expiredFirst.open();
    expiredFirst.pairings.confirm(e.pairingId);
    expiredFirst.clock.mono += 5 * 60_000;
    expect(expiredFirst.pairings.approve(e.pairingId, grant)).toEqual({ ok: false, reason: "expired" });
    expect(expiredFirst.pairings.cancel(e.pairingId)).toBe(false);
    expect(expiredFirst.controllers.list()).toEqual([]);
    expect(expiredFirst.finals).toEqual([{ kind: "expired" }]);
  });

  it("needs the controller's confirmation before approval takes effect, and one pending pairing at a time", () => {
    const { pairings, controllers, open } = setup();
    const first = open();
    expect(pairings.approve(first.pairingId, grant)).toEqual({ ok: false, reason: "not-confirmed" });
    expect(pairings.open({ controllerKey: generateDeviceKey().signer.publicKey, controllerName: "B", comparisonCode: () => "X" }, () => undefined))
      .toEqual({ ok: false, reason: "busy" });
    expect(pairings.approve("00000000-0000-4000-8000-0000000000aa", grant)).toEqual({ ok: false, reason: "unknown" });
    expect(controllers.list()).toEqual([]);
    expect(pairings.pending()).toEqual([expect.objectContaining({ pairingId: first.pairingId, state: "offered", comparisonCode: "ABC123" })]);
  });

  it("commits registration and grant together, and leaves the pairing confirmed when the transaction fails", () => {
    const { pairings, controllers, db, open, finals } = setup();
    const p = open();
    pairings.confirm(p.pairingId);
    // A repository the grant may not name: nothing is written and the owner can try again.
    const strict = new HostPairings({
      controllers: new HostControllers(db, { hostId: HOST, profileId: PROFILE }, { repositoryActive: () => false }),
      hostKey: "k",
    });
    const q = strict.open({ controllerKey: generateDeviceKey().signer.publicKey, controllerName: "Q", comparisonCode: () => "Q" }, () => undefined);
    if (!q.ok) throw new Error(q.reason);
    strict.confirm(q.pairingId);
    expect(strict.approve(q.pairingId, grant)).toMatchObject({ ok: false, reason: "invalid-grant" });
    expect(strict.state(q.pairingId)).toBe("confirmed");
    expect(controllers.list()).toEqual([]);

    // The commit step re-checks the pairing inside the transaction: if it ended meanwhile, nothing is registered.
    const racing = new HostControllers(db, { hostId: HOST, profileId: PROFILE });
    const original = racing.register.bind(racing);
    racing.register = (input, commit) => original(input, g => {
      raced.cancel((r as { pairingId: string }).pairingId);
      commit?.(g);
    });
    const raced = new HostPairings({ controllers: racing, hostKey: "k" });
    const r = raced.open({ controllerKey: generateDeviceKey().signer.publicKey, controllerName: "R", comparisonCode: () => "R" }, () => undefined);
    if (!r.ok) throw new Error(r.reason);
    raced.confirm(r.pairingId);
    expect(raced.approve(r.pairingId, grant)).toMatchObject({ ok: false, reason: "invalid-grant" });
    expect(raced.state(r.pairingId)).toBe("cancelled");
    expect(controllers.list()).toEqual([]);

    expect(pairings.approve(p.pairingId, grant).ok).toBe(true);
    expect(controllers.list()).toHaveLength(1);
    expect(controllers.byDeviceKey(p.key)).toMatchObject({ epoch: 1, repositories: grant.repositories });
    expect(finals).toHaveLength(1);
  });

  it("refuses to register a key twice, even after revocation, so re-pairing needs a fresh key", () => {
    const { pairings, controllers, open } = setup();
    const p = open();
    pairings.confirm(p.pairingId);
    const approved = pairings.approve(p.pairingId, grant);
    if (!approved.ok) throw new Error(approved.reason);
    controllers.revoke(approved.controllerId);
    const again = open(p.key);
    pairings.confirm(again.pairingId);
    expect(pairings.approve(again.pairingId, grant)).toMatchObject({ ok: false, reason: "invalid-grant", message: expect.stringMatching(/fresh device key/) });
    expect(controllers.deviceKey(approved.controllerId)).toBe(p.key);
    expect(controllers.grant(approved.controllerId)).toBeUndefined();
  });

  it("is lost with the process: a new instance over the same database has nothing pending, and close cancels", () => {
    const { db, pairings, open, finals } = setup();
    open();
    const restarted = new HostPairings({ controllers: new HostControllers(db, { hostId: HOST, profileId: PROFILE }), hostKey: "k" });
    expect(restarted.pending()).toEqual([]);
    pairings.close();
    expect(finals).toEqual([{ kind: "cancelled" }]);
    expect(pairings.pending()).toEqual([]);
  });

  it("measures its lifetime on the monotonic clock, whatever the wall clock does", () => {
    const back = setup();
    const a = back.open();
    back.pairings.confirm(a.pairingId);
    // The wall clock set back an hour never extends the pairing.
    back.clock.now -= 60 * 60_000;
    back.clock.mono += 5 * 60_000;
    expect(back.pairings.approve(a.pairingId, grant)).toEqual({ ok: false, reason: "expired" });
    expect(back.finals).toEqual([{ kind: "expired" }]);

    const forward = setup();
    const b = forward.open();
    forward.pairings.confirm(b.pairingId);
    // Nor does one set forward a day cut it short.
    forward.clock.now += 24 * 60 * 60_000;
    forward.clock.mono += 5 * 60_000 - 1;
    expect(forward.pairings.state(b.pairingId)).toBe("confirmed");
    expect(forward.pairings.approve(b.pairingId, grant).ok).toBe(true);
  });

  it("expires on its own timer and tells the connection once", async () => {
    const { pairings, clock, open, finals } = setup(30);
    const p = open();
    clock.mono += 30;
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(finals).toEqual([{ kind: "expired" }]);
    expect(pairings.state(p.pairingId)).toBe("expired");
  });
});
