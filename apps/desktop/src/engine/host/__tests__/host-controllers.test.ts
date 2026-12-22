import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { authorizeRemoteResume, remoteEventVisible, type RemoteCapability, type RemoteGrant } from "@zeros/protocol/remote-host";
import { controllerAuthority, HostControllerError, HostControllers, principalOf } from "../controllers";
import { openHostStateDb } from "../host-db";

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const HOST = uuid(1), PROFILE = uuid(2), OTHER_PROFILE = uuid(3);
const NOW = 1_800_000_000_000;

const dirs: string[] = [];
const handles: Database.Database[] = [];
afterEach(() => {
  for (const handle of handles.splice(0)) handle.close();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-host-controllers-"));
  dirs.push(dir);
  const clock = { now: NOW };
  const db = openHostStateDb(path.join(dir, "host.db"), { bootId: randomUUID(), now: () => clock.now });
  handles.push(db);
  const controllers = new HostControllers(db, { hostId: HOST, profileId: PROFILE }, { now: () => clock.now });
  return { db, clock, controllers };
}

describe("host controller credentials", () => {
  it("keeps device workspace scope through regrant and refuses to widen it in storage", () => {
    const { db, controllers } = setup();
    const repositories: RemoteGrant["repositories"] = { web: ["create-workspace", "read"] };
    const pair = (n: number, ownWorkspaces?: true) => controllers.register({
      deviceKey: Buffer.alloc(32, n).toString("base64url"), displayName: "Tablet", repositories, ownWorkspaces,
    }).controllerId;
    const restricted = pair(1, true);
    const regular = pair(2);
    expect(controllers.workspaceScope(regular)).toBe("repository");
    expect(controllers.workspaceScope(uuid(99))).toBeUndefined();
    expect(new HostControllers(db, { hostId: HOST, profileId: OTHER_PROFILE }).workspaceScope(regular)).toBeUndefined();
    expect(controllers.workspaceScope(restricted)).toBe("created");
    expect(controllers.regrant(restricted, { repositories })).toMatchObject({ epoch: 2 });
    expect(() => db.prepare("UPDATE host_controllers SET workspace_scope = 'repository', grant_epoch = 3 WHERE controller_id = ?")
      .run(restricted)).toThrow(/workspace scope/);
    expect(controllers.workspaceScope(restricted)).toBe("created");
    expect(controllers.revoke(restricted)).toMatchObject({ epoch: 3 });
    expect(controllers.workspaceScope(restricted)).toBeUndefined();
  });

  it("issues a random secret once and stores only a hash bound to the host, profile and controller", () => {
    const { db, controllers } = setup();
    const a = controllers.issue({ repositories: { web: ["read", "run-agent"] } });
    const b = controllers.issue({ repositories: { web: ["read"] } });
    expect(a.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.secret).not.toBe(b.secret);
    expect(a.grant).toEqual({ hostId: HOST, profileId: PROFILE, controllerId: a.controllerId, epoch: 1, repositories: { web: ["read", "run-agent"] }, issuedAt: NOW });
    const rows = db.prepare("SELECT * FROM host_controllers").all() as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    expect(JSON.stringify(rows)).not.toContain(a.secret);
    expect(rows.every(row => row.credential_kind === "fixture" && /^[0-9a-f]{64}$/.test(String(row.secret_hash)))).toBe(true);

    expect(controllers.authenticate(a.controllerId, a.secret)).toEqual(a.grant);
    expect(controllers.authenticate(b.controllerId, a.secret)).toBeUndefined();
    expect(controllers.authenticate(a.controllerId, b.secret)).toBeUndefined();
    // One character changed, always to a different one.
    expect(controllers.authenticate(a.controllerId, `${a.secret.slice(0, -1)}${a.secret.endsWith("A") ? "B" : "A"}`)).toBeUndefined();
    expect(controllers.authenticate(a.controllerId, "")).toBeUndefined();
    expect(controllers.authenticate(uuid(99), a.secret)).toBeUndefined();
    expect(controllers.authenticate(a.controllerId, a.secret.repeat(2))).toBeUndefined();

    // The same database read as another profile admits nobody.
    const elsewhere = new HostControllers(db, { hostId: HOST, profileId: OTHER_PROFILE });
    expect(elsewhere.authenticate(a.controllerId, a.secret)).toBeUndefined();
    expect(elsewhere.grant(a.controllerId)).toBeUndefined();
  });

  it("refuses a grant with no repository or no capability", () => {
    const { controllers } = setup();
    expect(() => controllers.issue({ repositories: {} })).toThrow(HostControllerError);
    expect(() => controllers.issue({ repositories: { web: [] } })).toThrow(HostControllerError);
  });

  it("moves to a new epoch on every change, and revocation is immediate and final", () => {
    const { controllers, clock } = setup();
    const a = controllers.issue({ repositories: { web: ["read"] } });
    const changes: string[] = [];
    controllers.onChange(id => changes.push(id));

    const narrowed = controllers.regrant(a.controllerId, { repositories: { web: ["read", "run-agent"] }, expiresAt: NOW + 60_000 });
    expect(narrowed).toMatchObject({ epoch: 2, expiresAt: NOW + 60_000, repositories: { web: ["read", "run-agent"] } });
    expect(controllers.authenticate(a.controllerId, a.secret)?.epoch).toBe(2);

    clock.now += 1;
    const revoked = controllers.revoke(a.controllerId);
    expect(revoked).toMatchObject({ epoch: 3, revokedAt: NOW + 1 });
    expect(controllers.authenticate(a.controllerId, a.secret)).toBeUndefined();
    expect(controllers.activeControllerIds()).toEqual([]);
    expect(() => controllers.regrant(a.controllerId, { repositories: { web: ["read"] } })).toThrow(HostControllerError);
    expect(controllers.revoke(a.controllerId)?.epoch).toBe(3);
    expect(changes).toEqual([a.controllerId, a.controllerId, a.controllerId]);
  });

  it("keeps a revocation final when the clock is set back, across a restart", () => {
    const { db, controllers, clock } = setup();
    const a = controllers.issue({ repositories: { web: ["read", "run-agent"] } });
    clock.now = NOW + 60_000;
    const revoked = controllers.revoke(a.controllerId)!;
    expect(revoked.revokedAt).toBe(NOW + 60_000);

    // The clock goes back past the revocation, and the host restarts.
    clock.now = NOW - 60 * 60_000;
    const restarted = new HostControllers(db, { hostId: HOST, profileId: PROFILE }, { now: () => clock.now });
    for (const view of [controllers, restarted]) {
      expect(view.authenticate(a.controllerId, a.secret)).toBeUndefined();
      expect(view.grant(a.controllerId)).toBeUndefined();
      expect(view.activeControllerIds()).toEqual([]);
      expect(view.record(a.controllerId)).toMatchObject({ epoch: revoked.epoch, revokedAt: NOW + 60_000 });
    }
    // The revoked epoch's principal can neither see an event nor resume.
    const principal = { hostId: HOST, profileId: PROFILE, controllerId: a.controllerId, grantEpoch: revoked.epoch };
    const scope = { hostId: HOST, profileId: PROFILE, repositoryId: "web", kind: "transcript" as const, turnOwnerId: a.controllerId };
    expect(remoteEventVisible(restarted.grant(a.controllerId), principal, scope, clock.now)).toEqual({ ok: false, reason: "revoked" });
    expect(authorizeRemoteResume(restarted.grant(a.controllerId), principal, { ...principal, bootId: "0b9a7c3e-1d2f-4a5b-8c6d-7e8f9a0b1c2d", sequence: 1 }, clock.now))
      .toEqual({ ok: false, reason: "revoked" });
    // Without the host's own check, the shared protocol predicate alone would revive it.
    expect(remoteEventVisible(restarted.record(a.controllerId), principalOf(restarted.record(a.controllerId)!), scope, clock.now).ok).toBe(true);
  });

  it("refuses a grant that names an unknown or retired repository, at issue and at regrant", () => {
    const { db, clock } = setup();
    const active = new Set(["web"]);
    const controllers = new HostControllers(db, { hostId: HOST, profileId: PROFILE }, {
      now: () => clock.now, repositoryActive: repositoryId => active.has(repositoryId),
    });
    expect(() => controllers.issue({ repositories: { later: ["read"] } })).toThrow(/approved repositories \(later\)/);
    expect(() => controllers.issue({ repositories: { web: ["read"], later: ["read"] } })).toThrow(HostControllerError);
    expect(controllers.list()).toEqual([]);

    const a = controllers.issue({ repositories: { web: ["read"] } });
    active.add("api");
    expect(controllers.regrant(a.controllerId, { repositories: { web: ["read"], api: ["read"] } }).epoch).toBe(2);
    active.delete("api");
    expect(() => controllers.regrant(a.controllerId, { repositories: { api: ["read"] } })).toThrow(/approved repositories \(api\)/);
    expect(controllers.grant(a.controllerId)).toMatchObject({ epoch: 2, repositories: { web: ["read"], api: ["read"] } });
    // Approving the repository later never makes a refused grant take effect.
    active.add("later");
    expect(controllers.list().map(grant => grant.controllerId)).toEqual([a.controllerId]);
  });

  it("refuses a grant that has already expired, at issue, registration and regrant, and writes nothing", () => {
    const { db, controllers } = setup();
    const deviceKey = Buffer.alloc(32, 7).toString("base64url");
    expect(() => controllers.issue({ repositories: { web: ["read"] }, expiresAt: NOW })).toThrow(/already expired/);
    expect(() => controllers.register({ deviceKey, displayName: "Mac", repositories: { web: ["read"] }, expiresAt: NOW - 1 })).toThrow(/already expired/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM host_controllers").get()).toEqual({ n: 0 });
    const a = controllers.register({ deviceKey, displayName: "Mac", repositories: { web: ["read"] }, expiresAt: NOW + 1 });
    expect(() => controllers.regrant(a.controllerId, { repositories: { web: ["read"] }, expiresAt: NOW })).toThrow(/already expired/);
    expect(controllers.record(a.controllerId)).toMatchObject({ epoch: 1, expiresAt: NOW + 1 });
  });

  it("refuses a grant whose lifetime ends while its repositories are being verified, at issue, registration and regrant", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "zeros-host-controllers-"));
    dirs.push(dir);
    const clock = { now: NOW };
    const db = openHostStateDb(path.join(dir, "host.db"), { bootId: randomUUID(), now: () => clock.now });
    handles.push(db);
    // Verification is slow Git work: the clock moves on while it runs.
    let slowBy = 0;
    const controllers = new HostControllers(db, { hostId: HOST, profileId: PROFILE }, {
      now: () => clock.now,
      repositoryActive: () => { clock.now += slowBy; return true; },
    });
    const deviceKey = Buffer.alloc(32, 9).toString("base64url");
    const committed: string[] = [];

    slowBy = 10;
    expect(() => controllers.issue({ repositories: { web: ["read"] }, expiresAt: clock.now + 5 })).toThrow(/expired while it was being approved/);
    expect(() => controllers.register({ deviceKey, displayName: "Mac", repositories: { web: ["read"] }, expiresAt: clock.now + 5 },
      grant => committed.push(grant.controllerId))).toThrow(/expired while it was being approved/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM host_controllers").get()).toEqual({ n: 0 });

    slowBy = 0;
    const a = controllers.register({ deviceKey, displayName: "Mac", repositories: { web: ["read"] }, expiresAt: clock.now + 1_000 });
    slowBy = 10;
    expect(() => controllers.regrant(a.controllerId, { repositories: { web: ["read"] }, expiresAt: clock.now + 5 })).toThrow(/expired while it was being approved/);
    expect(controllers.record(a.controllerId)).toMatchObject({ epoch: 1, expiresAt: a.expiresAt });

    // The pairing's own commit check is slow too: a lapse during it is refused.
    slowBy = 0;
    const later = Buffer.alloc(32, 10).toString("base64url");
    expect(() => controllers.register({ deviceKey: later, displayName: "Mac", repositories: { web: ["read"] }, expiresAt: clock.now + 5 },
      () => { clock.now += 10; })).toThrow(/expired while it was being approved/);
    expect(controllers.byDeviceKey(later)).toBeUndefined();
    expect(controllers.list().map(grant => grant.controllerId)).toEqual([a.controllerId]);
  });

  it("grants Run agent only beside Read on the same repository, and never adds Read itself", () => {
    const { controllers } = setup();
    const deviceKey = Buffer.alloc(32, 8).toString("base64url");
    const cases: Array<RemoteGrant["repositories"]> = [{ web: ["run-agent"] }, { web: ["read"], api: ["run-agent", "edit"] }];
    for (const repositories of cases) {
      expect(() => controllers.issue({ repositories })).toThrow(/Run agent needs Read/);
      expect(() => controllers.register({ deviceKey, displayName: "Mac", repositories })).toThrow(/Run agent needs Read/);
    }
    expect(controllers.list()).toEqual([]);
    const a = controllers.register({ deviceKey, displayName: "Mac", repositories: { web: ["read", "run-agent"] } });
    expect(() => controllers.regrant(a.controllerId, { repositories: { web: ["run-agent"] } })).toThrow(/Run agent needs Read on the same repository \(web\)/);
    expect(controllers.grant(a.controllerId)).toMatchObject({ epoch: 1, repositories: { web: ["read", "run-agent"] } });
    expect(controllers.regrant(a.controllerId, { repositories: { web: ["read"] } }).repositories).toEqual({ web: ["read"] });
  });

  it("stops admitting a controller whose grant expired", () => {
    const { controllers, clock } = setup();
    const a = controllers.issue({ repositories: { web: ["read"] }, expiresAt: NOW + 1000 });
    const b = controllers.issue({ repositories: { web: ["read"] } });
    expect(controllers.activeControllerIds().sort()).toEqual([a.controllerId, b.controllerId].sort());
    clock.now = NOW + 1000;
    expect(controllers.authenticate(a.controllerId, a.secret)).toBeUndefined();
    expect(controllers.activeControllerIds()).toEqual([b.controllerId]);
  });

  it("guards the table itself: no skipped epoch, changed credential, un-revoke, removal or replacement", () => {
    const { db, controllers } = setup();
    const a = controllers.issue({ repositories: { web: ["read"] } });
    const update = (sql: string) => () => db.prepare(sql).run(a.controllerId);
    expect(update("UPDATE host_controllers SET grant_epoch = 5 WHERE controller_id = ?")).toThrow(/new epoch/);
    expect(update("UPDATE host_controllers SET repositories = '{}' WHERE controller_id = ?")).toThrow(/new epoch/);
    expect(update(`UPDATE host_controllers SET grant_epoch = 2, secret_hash = '${"0".repeat(64)}' WHERE controller_id = ?`)).toThrow(/identity and credential/);
    expect(update("DELETE FROM host_controllers WHERE controller_id = ?")).toThrow(/never removed/);
    expect(() => db.prepare("INSERT OR REPLACE INTO host_controllers SELECT * FROM host_controllers WHERE controller_id = ?").run(a.controllerId))
      .toThrow(/cannot be replaced/);
    expect(() => db.prepare(`INSERT INTO host_controllers (controller_id, host_id, profile_id, credential_kind, secret_hash, grant_epoch, repositories, issued_at)
      VALUES (?, ?, ?, 'paired', ?, 1, '{}', 1)`).run(uuid(50), HOST, PROFILE, "0".repeat(64))).toThrow(/CHECK/);
    controllers.revoke(a.controllerId);
    expect(update("UPDATE host_controllers SET grant_epoch = grant_epoch + 1, revoked_at = NULL WHERE controller_id = ?")).toThrow(/stays revoked/);
  });

  it("hands controller connections a view with no way to change a grant", () => {
    const { controllers } = setup();
    const a = controllers.issue({ repositories: { web: ["read"] } });
    const view = controllerAuthority(controllers) as unknown as Record<string, unknown>;
    expect(Object.keys(view).sort()).toEqual(["activeControllerIds", "authenticate", "byDeviceKey", "deviceKey", "grant", "onChange"]);
    for (const name of ["issue", "register", "regrant", "revoke", "list"]) expect(view[name]).toBeUndefined();
    expect(Object.isFrozen(view)).toBe(true);
    expect((view.grant as (id: string) => unknown)(a.controllerId)).toEqual(a.grant);
  });
});

describe("the preparation permission", () => {
  const PREPARATION = { sources: ["https://git.example/org"], capabilities: ["read", "create-workspace"] as RemoteCapability[] };
  /** A checkout the host recorded and the access its preparation gave, as one approval writes them. */
  function prepared(db: Database.Database, controllerId: string, repositoryId: string, source: string | null = null) {
    db.prepare("INSERT INTO host_repositories (repository_id, root, git_dir, git_dev, git_ino, approved_at) VALUES (?, ?, ?, '1', '1', 1)")
      .run(repositoryId, `/srv/${repositoryId}`, `/srv/${repositoryId}/.git`);
    db.prepare("INSERT INTO host_prepared_repositories (controller_id, repository_id, prepared_at, source) VALUES (?, ?, 1, ?)").run(controllerId, repositoryId, source);
  }

  it("is held only by a controller it was given to, and admits one that names no repository", () => {
    const { controllers } = setup();
    const plain = controllers.issue({ repositories: { web: ["read"] } });
    expect(controllers.grant(plain.controllerId)).not.toHaveProperty("preparation");
    const bringing = controllers.issue({ repositories: {}, preparation: PREPARATION });
    expect(controllers.authenticate(bringing.controllerId, bringing.secret)).toMatchObject({ repositories: {}, preparation: PREPARATION });
    expect(controllers.activeControllerIds()).toContain(bringing.controllerId);
  });

  it.each([
    [{ ...PREPARATION, sources: ["git@git.example:org"] }, /Address 1 is not one/], [{ ...PREPARATION, sources: ["/srv/git"] }, /Address 1 is not one/],
    [{ ...PREPARATION, sources: ["https://git.example", "https://user:hunter2@git.example/org"] }, /^(?!.*hunter2).*Address 2 is not one/],
    [{ ...PREPARATION, sources: ["http://git.example/org"] }, /Address 1 is not one/],
    [{ ...PREPARATION, capabilities: ["read"] }, /create-workspace/], [{ ...PREPARATION, capabilities: ["create-workspace", "run-agent"] }, /Read/],
  ])("refuses %j", (preparation, message) => {
    const { controllers } = setup();
    expect(() => controllers.issue({ repositories: { web: ["read"] }, preparation: preparation as typeof PREPARATION })).toThrow(message);
    expect(controllers.list()).toEqual([]);
  });

  it("gives what was prepared without a new epoch, lists it as derived, and never to another controller", () => {
    const { db, controllers } = setup();
    const a = controllers.issue({ repositories: { web: ["read"] }, preparation: PREPARATION });
    const b = controllers.issue({ repositories: { web: ["read"] }, preparation: PREPARATION });
    prepared(db, a.controllerId, "app-1");
    expect(controllers.grant(a.controllerId)).toMatchObject({ epoch: 1, repositories: { web: ["read"], "app-1": PREPARATION.capabilities } });
    expect(controllers.list().find(row => row.controllerId === a.controllerId)).toMatchObject({ prepared: ["app-1"] });
    expect(controllers.grant(b.controllerId)?.repositories).toEqual({ web: ["read"] });
    // What the owner granted is stored without it, so a later grant change can't make derived access the owner's own.
    expect(db.prepare("SELECT repositories FROM host_controllers WHERE controller_id = ?").get(a.controllerId)).toEqual({ repositories: '{"web":["read"]}' });
    expect(controllers.regrant(a.controllerId, { repositories: { web: ["read", "edit"] } })).toMatchObject({
      epoch: 2, preparation: PREPARATION, repositories: { web: ["read", "edit"], "app-1": PREPARATION.capabilities },
    });
    expect(controllers.regrant(a.controllerId, { repositories: { "app-1": ["read"] } }).repositories).toEqual({ "app-1": ["read"] });
    expect(controllers.list().find(row => row.controllerId === a.controllerId)).not.toHaveProperty("prepared");
  });

  it("takes all of it back with the permission, for good, and moves no epoch", () => {
    const { db, controllers } = setup();
    const a = controllers.issue({ repositories: { web: ["read"] }, preparation: PREPARATION });
    prepared(db, a.controllerId, "app-1");
    const changes: string[] = [];
    controllers.onChange(id => changes.push(id));
    const withdrawn = controllers.withdrawPreparation(a.controllerId)!;
    expect(withdrawn).toMatchObject({ epoch: 1, repositories: { web: ["read"] } });
    expect(withdrawn).not.toHaveProperty("preparation");
    expect(changes).toEqual([a.controllerId]);
    expect(() => prepared(db, a.controllerId, "app-2")).toThrow(/permission/);
    expect(controllers.allowPreparation(a.controllerId, PREPARATION)).toMatchObject({ epoch: 1, repositories: { web: ["read"] } });
    expect(changes).toHaveLength(2);
  });

  it("changes nothing for the same terms again, in any order, or for a withdrawal from a device that never had it", () => {
    const { db, controllers } = setup();
    const terms = { sources: ["https://git.example/org", "https://git.example/team"], capabilities: PREPARATION.capabilities };
    const a = controllers.issue({ repositories: { web: ["read"] }, preparation: terms });
    const b = controllers.issue({ repositories: { web: ["read"] } });
    const changes: string[] = [];
    controllers.onChange(id => changes.push(id));
    const rows = () => db.prepare("SELECT * FROM host_controllers ORDER BY controller_id").all();
    const before = rows();
    expect(controllers.allowPreparation(a.controllerId, { sources: [...terms.sources].reverse(), capabilities: [...terms.capabilities].reverse() })).toMatchObject({ epoch: 1 });
    expect(controllers.withdrawPreparation(b.controllerId)).toMatchObject({ epoch: 1, repositories: { web: ["read"] } });
    controllers.revoke(b.controllerId);
    changes.length = 0;
    expect(controllers.withdrawPreparation(b.controllerId)).toMatchObject({ epoch: 2, revokedAt: NOW });
    expect(changes).toEqual([]);
    expect(rows().filter(row => (row as { controller_id: string }).controller_id === a.controllerId)).toEqual(before.filter(row => (row as { controller_id: string }).controller_id === a.controllerId));
  });

  it("keeps everything brought from an address still allowed, and gives it the new capabilities", () => {
    const { db, controllers } = setup();
    const a = controllers.issue({ repositories: { web: ["read"] }, preparation: PREPARATION });
    prepared(db, a.controllerId, "app-1", "https://git.example/org/app");
    prepared(db, a.controllerId, "early");
    const has = (sources: string[], capabilities = PREPARATION.capabilities) => controllers.allowPreparation(a.controllerId, { sources, capabilities }).repositories;
    // One from before its address was recorded came from the earlier terms, so it stays while all of them do.
    expect(Object.keys(has([...PREPARATION.sources, "https://git.example/team"])).sort()).toEqual(["app-1", "early", "web"]);
    expect(has(["https://git.example"], ["read", "create-workspace", "edit"])).toMatchObject({ "app-1": ["read", "create-workspace", "edit"], early: expect.any(Array) });
    expect(Object.keys(has(["https://git.example/org/app"])).sort()).toEqual(["app-1", "web"]);
    expect(Object.keys(has(["https://git.example/org-evil", "https://git.example/team"]))).toEqual(["web"]);
    // Gone for good: the address coming back doesn't bring it back.
    expect(Object.keys(has(PREPARATION.sources))).toEqual(["web"]);
    expect(controllers.grant(a.controllerId)?.epoch).toBe(1);
  });

  it("lets the owner take it back whatever became of the repositories, and add it without checking the ones already granted", () => {
    const { db, clock } = setup();
    const gone = new Set<string>();
    const controllers = new HostControllers(db, { hostId: HOST, profileId: PROFILE }, { now: () => clock.now, repositoryActive: id => !gone.has(id) });
    const a = controllers.issue({ repositories: { web: ["read"], old: ["read"] }, preparation: PREPARATION, expiresAt: NOW + 10 });
    gone.add("old");
    expect(controllers.allowPreparation(a.controllerId, { ...PREPARATION, sources: ["https://git.example"] })).toMatchObject({ epoch: 1, repositories: { old: ["read"] } });
    clock.now = NOW + 20;
    expect(() => controllers.allowPreparation(a.controllerId, PREPARATION)).toThrow(/expired/);
    expect(controllers.withdrawPreparation(a.controllerId)).toMatchObject({ epoch: 1, repositories: { web: ["read"], old: ["read"] } });
    expect(controllers.record(a.controllerId)).not.toHaveProperty("preparation");
  });

  it("still refuses any other change without a new epoch, even beside this one", () => {
    const { db, controllers } = setup();
    const a = controllers.issue({ repositories: { web: ["read"] }, preparation: PREPARATION });
    for (const change of ["repositories = '{}'", "expires_at = 5", "revoked_at = 5", "preparation = NULL, repositories = '{}'", "preparation = NULL, expires_at = 5", "preparation = preparation"])
      expect(() => db.prepare(`UPDATE host_controllers SET ${change} WHERE controller_id = ?`).run(a.controllerId), change).toThrow(/new epoch/);
  });

  it("revokes a controller that held nothing else, and revocation removes derived access", () => {
    const { db, controllers } = setup();
    const only = controllers.issue({ repositories: {}, preparation: PREPARATION });
    expect(controllers.withdrawPreparation(only.controllerId)).toMatchObject({ epoch: 2, revokedAt: NOW });
    const a = controllers.issue({ repositories: { web: ["read"] }, preparation: PREPARATION });
    prepared(db, a.controllerId, "app-1");
    controllers.revoke(a.controllerId);
    expect(controllers.grant(a.controllerId)).toBeUndefined();
    expect(db.prepare("SELECT * FROM host_prepared_repositories").all()).toEqual([]);
    expect(() => controllers.allowPreparation(a.controllerId, PREPARATION)).toThrow(HostControllerError);
    expect(controllers.withdrawPreparation(uuid(99))).toBeUndefined();
  });

  it("tells the owner when a device is too old for a grant with no repository", () => {
    const { controllers } = setup();
    const device = (n: number, takesEmptyGrant?: boolean) => ({ deviceKey: Buffer.alloc(32, n).toString("base64url"), displayName: "Old Mac", preparation: PREPARATION, takesEmptyGrant });
    expect(() => controllers.register({ ...device(1, false), repositories: {} })).toThrow(/Old Mac.*older version of Zeros/);
    expect(controllers.list()).toEqual([]);
    expect(controllers.register({ ...device(1, false), repositories: { web: ["read"] } })).toMatchObject({ epoch: 1 });
    expect(controllers.register({ ...device(2, true), repositories: {} })).toMatchObject({ epoch: 1 });
  });
});
