import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { Hono } from "hono";
import { CloudGithubConnections } from "./github-connections.js";
import { createCloudGithubConnectionRoutes } from "./github-connection-routes.js";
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
import { resetMigratedTestDatabase } from "../test-database.js";
import { configureCloudPersonal } from "../db-context.js";
import { grantTestPro } from "../test-pro.js";
import { setTimeout as delay } from "node:timers/promises";
import { withSystemTx } from "../db.js";
import { CloudGithubConnectionStore } from "./github-connections-store.js";
import { createSelectedCloudGithubTokens } from "./github-selected-tokens.js";
import { HttpError } from "../authz.js";
import type { GithubBackendConfig } from "../config.js";

const database = process.env.TEST_DATABASE_URL ? describe : describe.skip;
database("cloud GitHub connection ownership and rotation", () => {
  let pool: pg.Pool, store: CloudGithubConnectionStore;
  let userId: string, organizationId: string, otherUserId: string;
  const keys = {
    currentKeyVersion: 1,
    keys: { 1: Buffer.alloc(32, 3).toString("base64url") },
  };
  const pat = {
    method: "pat" as const,
    accessToken: "synthetic-personal-credential",
    expiresAt: null,
  };
  const app = {
    method: "github-app" as const,
    accessToken: "synthetic-user-app-credential",
    refreshToken: "synthetic-app-refresh-credential",
    expiresAt: Date.now() + 3_600_000,
    refreshExpiresAt: Date.now() + 86_400_000,
  };
  const identity = { id: "123", login: "contributor" };
  const scope = () => ({ userId, organizationId });
  beforeAll(() => {
    pool = new pg.Pool({
      connectionString: process.env.TEST_DATABASE_URL,
      max: 4,
    });
  });
  afterAll(async () => {
    await pool.end();
  });
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    store = new CloudGithubConnectionStore(pool, keys);
    userId = randomUUID();
    otherUserId = randomUUID();
    organizationId = randomUUID();
    for (const id of [userId, otherUserId])
      await pool.query(
        "INSERT INTO users(id,email,display_name) VALUES($1,$2,'User')",
        [id, `${id}@example.test`],
      );
    await pool.query(
      "INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Org',$3,false,true)",
      [organizationId, `org-${organizationId}`, userId],
    );
    await pool.query(
      "INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner'),($1,$3,'member')",
      [organizationId, userId, otherUserId],
    );
  });
  async function save(material = pat, expected?: string) {
    return store.save(
      scope(),
      expected ?? (await store.status(scope())).generation,
      identity,
      material,
    );
  }
  /** A workspace's VM credential as the control plane grants it, over `on`, against a GitHub that admits it. */
  const heldTarget = { repository: "former/project", repositoryId: "42" };
  function heldTokens(on: CloudGithubConnectionStore) {
    const github = vi.fn(async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      if (path === "/user") return Response.json({ id: 123, login: "contributor" });
      if (path === "/repositories/42/branches") return Response.json([]);
      if (path === "/repositories/42") return Response.json({ id: 42, name: "project", owner: { login: "former" }, default_branch: "main",
        private: true, archived: false, permissions: { push: true } });
      throw new Error(`Unexpected fixture request ${path}`);
    });
    return createSelectedCloudGithubTokens(pool, new CloudGithubConnections(on, null, github), github);
  }
  it.each(["pat", "github-app"] as const)("keeps %s and its selection intact on an identity mismatch", async first => {
    const initial = first === "pat" ? pat : app;
    const second = first === "pat" ? app : pat;
    await store.save(scope(), await store.fingerprint(scope()), identity, initial);
    const before = await store.status(scope());
    const stored = () => pool.query("SELECT * FROM cloud_github_credentials WHERE org_id=$1 AND owner_user_id=$2", [organizationId, userId]).then(result => result.rows);
    const bytes = await stored();
    await expect(store.save(scope(), before.generation, { id: "456", login: "different-user" }, second))
      .rejects.toThrow(/is for @different-user, but your .* is for @contributor\. Use one GitHub account for both/);
    expect(await store.status(scope())).toEqual(before);
    expect(await stored()).toEqual(bytes);
    await store.save(scope(), before.generation, { ...identity, login: "renamed" }, second);
    expect((await store.status(scope())).selectedMethod).toBe(second.method);

    const other = { organizationId, userId: otherUserId };
    await store.save(other, await store.fingerprint(other), { id: "456", login: "different-user" }, second);
    expect((await store.status(other)).methods[second.method].login).toBe("different-user");
  });

  it("commits only one of two concurrent first credentials for different identities", async () => {
    const expected = await store.fingerprint(scope());
    const results = await Promise.allSettled([
      store.save(scope(), expected, identity, app),
      store.save(scope(), expected, { id: "456", login: "different-user" }, pat),
    ]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(Object.values((await store.status(scope())).methods).filter(method => method.configured)).toHaveLength(1);
  });

  it("refreshes a rejected but unexpired App token once and ignores late reports for its replacement", async () => {
    await store.save(scope(), await store.fingerprint(scope()), identity, app);
    const failedTokenSha256 = createHash("sha256").update(app.accessToken).digest("hex");
    const refresh = vi.fn(async () => ({ ...app, accessToken: "synthetic-renewed-user" }));
    const result = await store.credential(scope(), refresh, failedTokenSha256);
    expect(result.material.accessToken).toBe("synthetic-renewed-user");
    expect(refresh).toHaveBeenCalledOnce();
    expect((await store.credential(scope(), refresh, failedTokenSha256)).material.accessToken).toBe("synthetic-renewed-user");
    expect(refresh).toHaveBeenCalledOnce();
  });
  it("renews an App pair early only for a held grant, and serves the current pair when that renewal fails unspent", async () => {
    const ending = { ...app, expiresAt: Date.now() + 10.5 * 60_000 };
    await store.save(scope(), await store.fingerprint(scope()), identity, ending);
    const current = (renewBelowMs?: number) => withSystemTx(pool, tx => store.currentCredential(tx, scope(), renewBelowMs));
    // An ordinary read serves ten minutes; a held grant's opening read declines it so the renewing path runs.
    expect((await current())?.material.accessToken).toBe(ending.accessToken);
    expect(await current(11 * 60_000)).toBeNull();
    const refused = vi.fn(async (): Promise<typeof app> => { throw new HttpError(502, "github_oauth_failed", "unavailable"); });
    expect((await store.credential(scope(), refused)).material.accessToken).toBe(ending.accessToken);
    expect(refused).not.toHaveBeenCalled();
    expect((await store.credential(scope(), refused, undefined, undefined, 11 * 60_000)).material.accessToken).toBe(ending.accessToken);
    expect(refused).toHaveBeenCalledOnce();
    // This replica does not call GitHub again for that pair on every held read; it serves the pair as it is for a while.
    expect((await store.credential(scope(), refused, undefined, undefined, 11 * 60_000)).material.accessToken).toBe(ending.accessToken);
    expect((await current(11 * 60_000))?.material.accessToken).toBe(ending.accessToken);
    expect(refused).toHaveBeenCalledOnce();
    const other = new CloudGithubConnectionStore(pool, keys);
    const renewed = vi.fn(async () => ({ ...app, accessToken: "synthetic-early-renewal", expiresAt: Date.now() + 8 * 3_600_000 }));
    expect((await other.credential(scope(), renewed, undefined, undefined, 11 * 60_000)).material.accessToken).toBe("synthetic-early-renewal");
    expect(renewed).toHaveBeenCalledOnce();
    expect((await current(11 * 60_000))?.material.accessToken).toBe("synthetic-early-renewal");
  });
  it("withholds the pair while a lost early renewal's lease is live, then serves the confirmed token once it lapses", async () => {
    const ending = { ...app, expiresAt: Date.now() + 10.5 * 60_000 };
    await store.save(scope(), await store.fingerprint(scope()), identity, ending);
    const lost = vi.fn(async (): Promise<typeof app> => { throw new HttpError(503, "github_unavailable", "timed out"); });
    // The timeout may have spent the refresh token (GitHub then retires the old access token), so its lease stays.
    await expect(store.credential(scope(), lost, undefined, undefined, 11 * 60_000)).rejects.toMatchObject({ code: "github_unavailable" });
    expect(lost).toHaveBeenCalledOnce();
    const other = new CloudGithubConnectionStore(pool, keys), refresh = vi.fn(async () => app);
    expect(await withSystemTx(pool, tx => other.currentCredential(tx, scope(), 11 * 60_000))).toBeNull();
    expect(await withSystemTx(pool, tx => other.currentCredential(tx, scope()))).toBeNull();
    // Once that lease lapses unanswered, the token confirmed before it serves (short grants) until a required renewal
    // is due, which stays uncertain: a timeout before GitHub rotated forces no reconnect.
    await pool.query(`UPDATE cloud_github_credentials SET refresh_lease_until=refresh_lease_until-interval '2 minutes',
      updated_at=updated_at-interval '2 minutes' WHERE org_id=$1`, [organizationId]);
    const started = Date.now();
    const served = await other.credential(scope(), refresh, undefined, undefined, 11 * 60_000);
    expect(served.material.accessToken).toBe(ending.accessToken);
    // GitHub may already have retired it: marked, so a held VM grant of it is two minutes, never a hold.
    expect(served.renewalUncertain).toBe(true);
    const granted = await heldTokens(other)(scope(), heldTarget, "user", "git", async () => {}, undefined, undefined, 2 * 60 * 60_000);
    expect(granted.token).toBe(ending.accessToken);
    expect(granted.expiresAt).toBeLessThanOrEqual(Date.now() + 120_000);
    expect((await other.credential(scope(), refresh)).material.accessToken).toBe(ending.accessToken);
    expect((await withSystemTx(pool, tx => other.currentCredential(tx, scope(), 11 * 60_000)))?.material.accessToken).toBe(ending.accessToken);
    expect(Date.now() - started).toBeLessThan(2_000);
    await expect(other.credential(scope(), refresh, undefined, 11 * 60_000)).rejects.toMatchObject({ code: "github_refresh_uncertain" });
    expect(refresh).not.toHaveBeenCalled();
    expect(lost).toHaveBeenCalledOnce();
  });
  it("gives no reader the old token once GitHub rotated it, while the early renewal's answer is still on its way", async () => {
    const ending = { ...app, expiresAt: Date.now() + 10.5 * 60_000 };
    await store.save(scope(), await store.fingerprint(scope()), identity, ending);
    let rotated!: () => void, answer!: (value: typeof app) => void;
    const atGithub = new Promise<void>(resolve => { rotated = resolve; });
    const exchange = vi.fn(() => { rotated(); return new Promise<typeof app>(resolve => { answer = resolve; }); });
    const owner = store.credential(scope(), exchange, undefined, undefined, 11 * 60_000);
    await atGithub;
    const other = new CloudGithubConnectionStore(pool, keys), refresh = vi.fn(async () => app);
    const settled: string[] = [];
    const reader = <T>(name: string, read: Promise<T>) => read.finally(() => settled.push(name));
    const readers = [
      reader("same replica, held", store.credential(scope(), exchange, undefined, undefined, 11 * 60_000)),
      reader("same replica, ordinary", store.credential(scope(), exchange)),
      reader("other replica, held", other.credential(scope(), refresh, undefined, undefined, 11 * 60_000)),
      reader("other replica, ordinary", other.credential(scope(), refresh)),
    ];
    // The one-transaction reads decline the pair; the others wait for the renewal.
    expect(await withSystemTx(pool, tx => store.currentCredential(tx, scope(), 11 * 60_000))).toBeNull();
    expect(await withSystemTx(pool, tx => other.currentCredential(tx, scope()))).toBeNull();
    await new Promise(resolve => setTimeout(resolve, 500));
    expect(settled).toEqual([]);
    answer({ ...app, accessToken: "synthetic-rotated-early", expiresAt: Date.now() + 8 * 3_600_000 });
    expect((await owner).material.accessToken).toBe("synthetic-rotated-early");
    for (const result of await Promise.all(readers)) expect(result.material.accessToken).toBe("synthetic-rotated-early");
    expect(exchange).toHaveBeenCalledOnce();
    expect(refresh).not.toHaveBeenCalled();
  });
  it("refuses to hand out a token read before a renewal's claim once GitHub may have rotated it", async () => {
    const ending = { ...app, expiresAt: Date.now() + 10.5 * 60_000 };
    await store.save(scope(), await store.fingerprint(scope()), identity, ending);
    const other = new CloudGithubConnectionStore(pool, keys);
    // Read before the claim on both replicas, through credential() and the one-transaction read.
    const reads = [await store.credential(scope()), await other.credential(scope()),
      (await withSystemTx(pool, tx => other.currentCredential(tx, scope())))!];
    let rotated!: () => void, answer!: (value: typeof app) => void;
    const atGithub = new Promise<void>(resolve => { rotated = resolve; });
    const exchange = vi.fn(() => { rotated(); return new Promise<typeof app>(resolve => { answer = resolve; }); });
    const owner = store.credential(scope(), exchange, undefined, undefined, 11 * 60_000);
    await atGithub;
    const refused = { status: 503, code: "github_refresh_pending" };
    for (const read of reads) {
      expect(read.material.accessToken).toBe(ending.accessToken);
      // The recheck before hand-out, as a snapshot makes it and as a request context makes it in its transaction.
      await expect(read.assertCurrent()).rejects.toMatchObject(refused);
      await expect(withSystemTx(pool, tx => other.assertCurrent(scope(), read.generation, tx, read.credentialRow))).rejects.toMatchObject(refused);
    }
    answer({ ...app, accessToken: "synthetic-rotated-after-read", expiresAt: Date.now() + 8 * 3_600_000 });
    expect((await owner).material.accessToken).toBe("synthetic-rotated-after-read");
    // Saved: the version moved on, so the old read stays refused; reading again gets the new token.
    for (const read of reads) await expect(read.assertCurrent()).rejects.toMatchObject(refused);
    const fresh = await other.credential(scope());
    expect(fresh.material.accessToken).toBe("synthetic-rotated-after-read");
    await fresh.assertCurrent();
  });
  it("waits at most ten seconds per read for a renewal, its own, one it joins or another replica's", { timeout: 30_000 }, async () => {
    await store.save(scope(), await store.fingerprint(scope()), identity, { ...app, expiresAt: Date.now() + 10.5 * 60_000 });
    let answer!: (value: typeof app) => void;
    const hung = vi.fn(() => new Promise<typeof app>(resolve => { answer = resolve; }));
    const other = new CloudGithubConnectionStore(pool, keys);
    const timed = async (read: Promise<unknown>) => {
      const started = Date.now();
      const error = await read.then(() => undefined, (error: unknown) => error);
      return { error, elapsed: Date.now() - started };
    };
    const owner = timed(store.credential(scope(), hung, undefined, undefined, 11 * 60_000));
    await vi.waitFor(() => expect(hung).toHaveBeenCalledOnce());
    const results = await Promise.all([owner, timed(store.credential(scope(), hung)), timed(other.credential(scope(), hung, undefined, undefined, 11 * 60_000))]);
    for (const { error, elapsed } of results) {
      expect(error).toMatchObject({ status: 503, code: "github_refresh_pending" });
      expect(elapsed).toBeLessThan(12_000);
    }
    expect(hung).toHaveBeenCalledOnce();
    answer({ ...app, accessToken: "synthetic-late-rotation", expiresAt: Date.now() + 8 * 3_600_000 });
    await vi.waitFor(async () => expect((await other.credential(scope())).material.accessToken).toBe("synthetic-late-rotation"));
  });
  it("refuses a held VM credential whose renewal was claimed while its access was probed", async () => {
    await store.save(scope(), await store.fingerprint(scope()), identity, { ...app, expiresAt: Date.now() + 3 * 3_600_000 });
    const tokens = heldTokens(store);
    const other = new CloudGithubConnectionStore(pool, keys);
    let answer!: (value: typeof app) => void;
    const claimed = async () => {
      let rotated!: () => void;
      const atGithub = new Promise<void>(resolve => { rotated = resolve; });
      // A Mac's request that needs more than the pair has left renews it: GitHub rotates, the answer is on its way.
      void other.credential(scope(), () => { rotated(); return new Promise<typeof app>(resolve => { answer = resolve; }); }, undefined, 4 * 3_600_000)
        .catch(() => {});
      await atGithub;
    };
    await expect(tokens(scope(), heldTarget, "user", "git", claimed, undefined, undefined, 2 * 60 * 60_000))
      .rejects.toMatchObject({ code: "github_refresh_pending" });
    answer({ ...app, accessToken: "synthetic-rotated-during-probe", expiresAt: Date.now() + 8 * 3_600_000 });
    await vi.waitFor(async () => expect((await withSystemTx(pool, tx => store.currentCredential(tx, scope())))?.material.accessToken)
      .toBe("synthetic-rotated-during-probe"));
    expect((await tokens(scope(), heldTarget, "user", "git", async () => {}, undefined, undefined, 2 * 60 * 60_000)).token).toBe("synthetic-rotated-during-probe");
  });
  it("refuses a token read before a renewal lease that appeared and lapsed, then serves it unheld", async () => {
    await store.save(scope(), await store.fingerprint(scope()), identity, { ...app, expiresAt: Date.now() + 3 * 3_600_000 });
    const other = new CloudGithubConnectionStore(pool, keys);
    const read = await other.credential(scope());
    expect(read.renewalUncertain).toBeUndefined();
    // A renewal claimed after that read lost GitHub's answer, and its lease lapsed, before the read was handed out.
    await pool.query(`UPDATE cloud_github_credentials SET refresh_lease=gen_random_uuid(),refresh_lease_until=clock_timestamp()-interval '1 second',
      updated_at=updated_at-interval '2 minutes' WHERE org_id=$1`, [organizationId]);
    await expect(read.assertCurrent()).rejects.toMatchObject({ status: 503, code: "github_refresh_pending" });
    const again = await other.credential(scope());
    expect(again.material.accessToken).toBe(app.accessToken);
    expect(again.renewalUncertain).toBe(true);
    await again.assertCurrent();
    const granted = await heldTokens(other)(scope(), heldTarget, "user", "git", async () => {}, undefined, undefined, 2 * 60 * 60_000);
    expect(granted.token).toBe(app.accessToken);
    expect(granted.expiresAt).toBeLessThanOrEqual(Date.now() + 120_000);
  });
  it("never renews a cooling-down App pair early for a held grant", async () => {
    await store.save(scope(), await store.fingerprint(scope()), identity, { ...app, expiresAt: Date.now() + 10.5 * 60_000 });
    await pool.query("UPDATE cloud_github_credentials SET refresh_lease_until=clock_timestamp()+interval '1 minute' WHERE org_id=$1", [organizationId]);
    const refresh = vi.fn(async () => app);
    expect((await store.credential(scope(), refresh, undefined, undefined, 11 * 60_000)).material.accessToken).toBe(app.accessToken);
    expect((await withSystemTx(pool, tx => store.currentCredential(tx, scope(), 11 * 60_000)))?.material.accessToken).toBe(app.accessToken);
    expect(refresh).not.toHaveBeenCalled();
  });
  it("serves a PAT near its expiry to a held grant, which cannot renew it", async () => {
    await save({ ...pat, expiresAt: Date.now() + 10.5 * 60_000 } as unknown as typeof pat);
    const refresh = vi.fn(async () => app);
    expect((await store.credential(scope(), refresh, undefined, undefined, 11 * 60_000)).material.accessToken).toBe(pat.accessToken);
    expect((await withSystemTx(pool, tx => store.currentCredential(tx, scope(), 11 * 60_000)))?.material.accessToken).toBe(pat.accessToken);
    expect(refresh).not.toHaveBeenCalled();
  });
  it("keeps a rejected PAT expired until the user reconnects without substituting an App credential", async () => {
    await save();
    const hash = createHash("sha256").update(pat.accessToken).digest("hex");
    const refresh = vi.fn(async () => app);
    await expect(store.credential(scope(), refresh, hash)).rejects.toMatchObject({ code: "github_authorization_expired" });
    await expect(store.credential(scope(), refresh)).rejects.toMatchObject({ code: "github_authorization_expired" });
    expect(refresh).not.toHaveBeenCalled();
  });
  it("joins a rejected-token refresh across replicas and withholds the still-unexpired old token from ordinary reads", async () => {
    await store.save(scope(), await store.fingerprint(scope()), identity, app);
    const failed = createHash("sha256").update(app.accessToken).digest("hex");
    let finish!: (value: typeof app) => void;
    const refresh = vi.fn(() => new Promise<typeof app>(resolve => { finish = resolve; }));
    const first = store.credential(scope(), refresh, failed);
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    const other = new CloudGithubConnectionStore(pool, keys);
    const reads = vi.spyOn(other as unknown as { read: (value: ReturnType<typeof scope>) => Promise<unknown> }, "read");
    let settled = false;
    const joined = other.credential(scope(), refresh).finally(() => { settled = true; });
    try {
      await vi.waitFor(() => expect(reads.mock.calls.length).toBeGreaterThanOrEqual(2));
      await reads.mock.results[1]!.value;
      expect(settled).toBe(false);
    } finally { finish({ ...app, accessToken: "synthetic-joined-rotation" }); }
    expect((await first).material.accessToken).toBe("synthetic-joined-rotation");
    expect((await joined).material.accessToken).toBe("synthetic-joined-rotation");
    expect(refresh).toHaveBeenCalledOnce();
  });
  it("never releases a rejected token after an uncertain refresh or replays its rotating secret", async () => {
    await store.save(scope(), await store.fingerprint(scope()), identity, app);
    const failed = createHash("sha256").update(app.accessToken).digest("hex");
    const refresh = vi.fn(async () => { throw new HttpError(503, "github_unavailable", "unavailable"); });
    await expect(store.credential(scope(), refresh, failed)).rejects.toMatchObject({ code: "github_unavailable" });
    await pool.query("UPDATE cloud_github_credentials SET refresh_lease_until=clock_timestamp()-interval '1 second' WHERE org_id=$1", [organizationId]);
    await expect(store.credential(scope(), refresh)).rejects.toMatchObject({ code: "github_refresh_uncertain" });
    expect(refresh).toHaveBeenCalledOnce();
  });
  it("does not let a report for a retired connection expire a replacement PAT", async () => {
    await save();
    const failed = createHash("sha256").update(pat.accessToken).digest("hex");
    await save({ ...pat, accessToken: "synthetic-reconnected-personal" });
    expect((await store.credential(scope(), undefined, failed)).material.accessToken).toBe("synthetic-reconnected-personal");
    expect((await store.status(scope())).methods.pat.health).toBe("connected");
  });
  it("does not turn an uncertain token rotation into a confirmed access revocation or replay it", async () => {
    await store.save(scope(), await store.fingerprint(scope()), identity, { ...app, expiresAt: Date.now() - 1 });
    const refresh = vi.fn(async () => { throw new HttpError(503, "github_unavailable", "unavailable"); });
    await expect(store.credential(scope(), refresh)).rejects.toMatchObject({ code: "github_unavailable" });
    await pool.query("UPDATE cloud_github_credentials SET refresh_lease_until=clock_timestamp()-interval '1 second' WHERE org_id=$1", [organizationId]);
    await expect(store.credential(scope(), refresh)).rejects.toMatchObject({ status: 503, code: "github_refresh_uncertain" });
    expect(refresh).toHaveBeenCalledTimes(1);
  });
  it("joins another replica's active refresh lease without reusing the rotating refresh token", async () => {
    await store.save(scope(), await store.fingerprint(scope()), identity, { ...app, expiresAt: Date.now() - 1 });
    let finish!: (value: typeof app) => void;
    const refresh = vi.fn(() => new Promise<typeof app>(resolve => { finish = resolve; }));
    const first = store.credential(scope(), refresh);
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    const other = new CloudGithubConnectionStore(pool, keys);
    const reads = vi.spyOn(other as unknown as { read: (value: ReturnType<typeof scope>) => Promise<unknown> }, "read");
    const second = other.credential(scope(), refresh).then(value => ({ value }), error => ({ error }));
    try {
      await vi.waitFor(() => expect(reads.mock.calls.length).toBeGreaterThanOrEqual(2));
      await reads.mock.results[1]!.value;
    } finally {
      finish({ ...app, accessToken: "synthetic-renewed-by-first-replica" });
    }
    expect((await first).material.accessToken).toBe("synthetic-renewed-by-first-replica");
    expect(await second).toMatchObject({ value: { material: { accessToken: "synthetic-renewed-by-first-replica" } } });
    expect(refresh).toHaveBeenCalledOnce();
  });
  it("fingerprints the confirmed database identity across equivalent UUID spellings", async () => {
    await save();
    const canonical = await store.fingerprint(scope());
    expect(
      await store.fingerprint({
        organizationId: organizationId.toUpperCase(),
        userId: userId.toUpperCase(),
      }),
    ).toBe(canonical);
  });
  it("rechecks a connection's generation without reading its credential material", async () => {
    await save(app);
    const generation = (await store.status(scope())).generation;
    const statements: string[] = [];
    const original = pg.Client.prototype.query;
    const query = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: unknown[]) {
      const text = args[0];
      statements.push(typeof text === "string" ? text : String((text as { text?: string } | null)?.text ?? ""));
      return Reflect.apply(original, this, args) as never;
    });
    try {
      expect(await store.fingerprint(scope())).toBe(generation);
      await store.assertCurrent(scope(), generation);
      await withSystemTx(pool, tx => store.lockCurrent(tx, scope(), generation));
    } finally {
      query.mockRestore();
    }
    const credentialReads = statements.filter(text => /\bFROM cloud_github_credentials\b/.test(text));
    expect(credentialReads).toHaveLength(3);
    for (const text of credentialReads) expect(text).not.toMatch(/SELECT \*|ciphertext|nonce|auth_tag/);
  });
  it("binds saved credentials to the confirmed database identity", async () => {
    const alias = {
      organizationId: organizationId.toUpperCase(),
      userId: userId.toUpperCase(),
    };
    await store.save(alias, await store.fingerprint(alias), identity, pat);
    expect((await store.credential(scope())).material).toEqual(pat);
    expect((await store.credential(alias)).material).toEqual(pat);
  });
  it.each(["lockCurrent", "edit"] as const)("serializes %s across equivalent UUID spellings", async (method) => {
    await save();
    const generation = await store.fingerprint(scope());
    const alias = {
      organizationId: organizationId.toUpperCase(),
      userId: userId.toUpperCase(),
    };
    const holder = await pool.connect();
    let settled = false;
    let pending: Promise<unknown> | undefined;
    try {
      await holder.query("BEGIN");
      const { rows: [{ pid }] } = await holder.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid, pg_advisory_xact_lock(hashtextextended($1,0))",
        [JSON.stringify([organizationId, userId])],
      );
      pending = (
        method === "lockCurrent"
          ? withSystemTx(pool, (tx) => store.lockCurrent(tx, alias, generation))
          : store.disconnect(alias, generation, "pat")
      ).then(
        () => {
          settled = true;
          return { completed: true };
        },
        (error: unknown) => {
          settled = true;
          return error;
        },
      );
      await vi.waitFor(async () => {
        expect(settled).toBe(false);
        const waiting = await pool.query(
          "SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))",
          [pid],
        );
        expect(waiting.rowCount).toBe(1);
      });
      await holder.query(
        "UPDATE cloud_github_selections SET generation=gen_random_uuid() WHERE org_id=$1 AND owner_user_id=$2",
        [organizationId, userId],
      );
      await holder.query("COMMIT");
      expect(await pending).toMatchObject({
        code: "github_authorization_changed",
      });
      expect((await store.status(scope())).methods.pat.configured).toBe(true);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
      await pending;
    }
  });
  it("keeps credentials encrypted and returns only the selected user's metadata", async () => {
    await save();
    const status = await store.status(scope());
    expect(status).toMatchObject({
      selectedMethod: "pat",
      methods: {
        pat: { configured: true, login: "contributor" },
        "github-app": { configured: false },
      },
    });
    expect(JSON.stringify(status)).not.toContain(pat.accessToken);
    expect(
      (
        await pool.query("SELECT * FROM cloud_github_credentials")
      ).rows[0].ciphertext.toString(),
    ).not.toContain(pat.accessToken);
    expect(
      (await store.status({ userId: otherUserId, organizationId }))
        .selectedMethod,
    ).toBeNull();
    await expect(
      store.credential({ userId: otherUserId, organizationId }),
    ).rejects.toMatchObject({ code: "github_connection_required" });
  });
  it("fences stored author metadata to the selected member and connection generation", async () => {
    await save();
    const selected = await store.selectedIdentity(scope());
    expect(selected?.identity).toEqual(identity);
    expect(Object.keys(selected!).sort()).toEqual(["assertCurrent", "identity"]);
    expect(await store.selectedIdentity({ userId: otherUserId, organizationId })).toBeNull();
    await store.disconnect(scope(), await store.fingerprint(scope()), "pat");
    expect(await store.selectedIdentity(scope())).toBeNull();
    await expect(selected!.assertCurrent()).rejects.toMatchObject({ code: "github_authorization_changed" });
    await save();
    const reconnected = await store.selectedIdentity(scope());
    await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [organizationId, userId]);
    await expect(reconnected!.assertCurrent()).rejects.toMatchObject({ code: "not_found" });
    await expect(store.selectedIdentity(scope())).rejects.toMatchObject({ code: "not_found" });
  });
  it("keeps the working App selected when the saved PAT is revoked", async () => {
    await save();
    await store.save(scope(), await store.fingerprint(scope()), identity, app);
    const expected = await store.fingerprint(scope());
    const github = vi.fn(async (_url: unknown, init?: RequestInit) =>
      new Headers(init?.headers).get("authorization") === `Bearer ${pat.accessToken}`
        ? new Response(null, { status: 401 })
        : Response.json({ id: Number(identity.id), login: identity.login }));
    const api = new Hono();
    api.use("*", async (c, next) => { c.set("user", { id: userId } as never); await next(); });
    api.onError((error, c) => error instanceof HttpError
      ? c.json({ code: error.code }, error.status) : c.json({ code: "internal" }, 500));
    api.route("/", createCloudGithubConnectionRoutes(new CloudGithubConnections(store, null, github)));
    const response = await api.request("/v1/cloud-v2/github/connection", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "select", method: "pat", organizationId, expected }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: "github_authorization_expired" });
    expect(github).toHaveBeenCalledTimes(1);
    expect((await store.status(scope())).selectedMethod).toBe("github-app");
  });

  it("allows a pending App exchange to save after a Mac-only PAT is removed", async () => {
    const before = await store.status(scope());
    expect(before.methods.pat.configured).toBe(false);
    await store.disconnect(scope(), before.generation, "pat");
    await store.save(scope(), before.generation, identity, app);
    expect((await store.status(scope())).selectedMethod).toBe("github-app");
  });

  it("rejects a PAT that another replica was validating when an empty slot was disconnected", async () => {
    const expected = await store.fingerprint(scope());
    const otherReplica = new CloudGithubConnectionStore(pool, keys);
    const github = vi.fn(async () => {
      await otherReplica.disconnect(scope(), expected, "pat");
      return Response.json({ id: Number(identity.id), login: identity.login });
    });
    const service = new CloudGithubConnections(store, null, github);
    await expect(service.connectPat(scope(), expected, pat.accessToken)).rejects.toMatchObject({ code: "github_authorization_changed" });
    expect(github).toHaveBeenCalledOnce();
    expect((await store.status(scope())).methods.pat.configured).toBe(false);
  });

  it("stops using a method in Cloud without deleting any credential", async () => {
    await save();
    const before = await store.status(scope());
    expect(before.selectedMethod).toBe("pat");
    await store.deselect(scope(), before.generation);
    const after = await store.status(scope());
    expect(after.selectedMethod).toBeNull();
    expect(after.methods.pat.configured).toBe(true);
    expect(after.generation).not.toBe(before.generation);
    await expect(store.deselect(scope(), before.generation)).rejects.toThrow();
  });

  it("saves a credential without moving the selection when asked", async () => {
    await save();
    const before = await store.status(scope());
    await store.save(scope(), before.generation, identity, app, undefined, { select: false });
    const after = await store.status(scope());
    expect(after.selectedMethod).toBe("pat");
    expect(after.methods["github-app"].configured).toBe(true);
  });

  it("preserves inactive methods while selecting the explicit connection", async () => {
    await store.save(
      scope(),
      (await store.status(scope())).generation,
      identity,
      app,
    );
    await save();
    const status = await store.status(scope());
    await store.select(scope(), status.generation, "github-app", vi.fn());
    const access = await store.credential(scope());
    expect(access.material.method).toBe("github-app");
    expect((await store.status(scope())).methods.pat.configured).toBe(true);
  });
  it("rejects a delayed disconnect and save after replacement", async () => {
    await save();
    const old = (await store.status(scope())).generation;
    await save(
      { ...pat, accessToken: "synthetic-replacement-credential" },
      old,
    );
    await expect(store.disconnect(scope(), old, "pat")).rejects.toMatchObject({
      code: "github_authorization_changed",
    });
    await expect(save(pat, old)).rejects.toMatchObject({
      code: "github_authorization_changed",
    });
    expect((await store.credential(scope())).material.accessToken).toBe(
      "synthetic-replacement-credential",
    );
  });
  it("revokes issued authority after disconnect without selecting an inactive method", async () => {
    await store.save(
      scope(),
      (await store.status(scope())).generation,
      identity,
      app,
    );
    await save();
    const access = await store.credential(scope());
    await store.disconnect(
      scope(),
      (await store.status(scope())).generation,
      "pat",
    );
    await expect(access.assertCurrent()).rejects.toMatchObject({
      code: "github_authorization_changed",
    });
    await expect(store.credential(scope())).rejects.toMatchObject({
      code: "github_connection_required",
    });
    expect((await store.status(scope())).methods["github-app"].configured).toBe(
      true,
    );
  });
  it("fences A to B to A selection and current membership loss", async () => {
    await store.save(
      scope(),
      (await store.status(scope())).generation,
      identity,
      app,
    );
    await save();
    const access = await store.credential(scope());
    await store.select(
      scope(),
      (await store.status(scope())).generation,
      "github-app",
      vi.fn(),
    );
    await store.select(
      scope(),
      (await store.status(scope())).generation,
      "pat",
      vi.fn(),
    );
    await expect(access.assertCurrent()).rejects.toMatchObject({
      code: "github_authorization_changed",
    });
    const current = await store.credential(scope());
    await pool.query(
      "DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2",
      [organizationId, userId],
    );
    await expect(current.assertCurrent()).rejects.toMatchObject({
      code: "not_found",
    });
  });
  it("does not revive a removed App connection when a refresh finishes late", async () => {
    await store.save(
      scope(),
      (await store.status(scope())).generation,
      identity,
      { ...app, expiresAt: Date.now() - 1 },
    );
    let finish!: (value: typeof app) => void;
    const refresh = vi.fn(
      () =>
        new Promise<typeof app>((resolve) => {
          finish = resolve;
        }),
    );
    const pending = store.credential(scope(), refresh);
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    await store.disconnect(
      scope(),
      (await store.status(scope())).generation,
      "github-app",
    );
    finish({ ...app, accessToken: "synthetic-refreshed-credential" });
    await expect(pending).rejects.toMatchObject({
      code: "github_authorization_changed",
    });
    expect((await store.status(scope())).methods["github-app"].configured).toBe(
      false,
    );
  });
  describe("a rotation that fails midway", () => {
    const config = {
      appId: 99,
      clientId: "test-client",
      clientSecret: "synthetic-client-secret",
      apiBaseUrl: "https://api.github.test",
      webBaseUrl: "https://github.test",
    } as GithubBackendConfig;
    const rotated = { access_token: "synthetic-rotated-access", expires_in: 28_800,
      refresh_token: "synthetic-rotated-refresh", refresh_token_expires_in: 15_897_600 };
    type Handler = (path: string, init?: RequestInit) => Promise<Response> | Response;
    function connections(handler: Handler) {
      const github = vi.fn(async (url: unknown, init?: RequestInit) => handler(new URL(String(url)).pathname, init));
      const paths = () => github.mock.calls.map(([url, init]) => `${init?.method ?? "GET"} ${new URL(String(url)).pathname}`);
      return { service: new CloudGithubConnections(store, config, github), github, paths };
    }
    const stored = async () => (await pool.query<{ version: number; refresh_lease: string | null }>(
      "SELECT version,refresh_lease FROM cloud_github_credentials WHERE org_id=$1 AND owner_user_id=$2 AND method='github-app'",
      [organizationId, userId])).rows;
    const due = async () => store.save(scope(), await store.fingerprint(scope()), identity, { ...app, expiresAt: Date.now() - 1 });

    it("releases the refresh lease when GitHub refuses the exchange, so the next read can renew", async () => {
      await due();
      let refuse = true;
      const { service, paths } = connections(path => path === "/login/oauth/access_token"
        ? refuse ? Response.json({ error: "incorrect_client_credentials" }) : Response.json(rotated)
        : Response.json({ id: Number(identity.id), login: identity.login }));
      await expect(service.access(scope())).rejects.toMatchObject({ code: "github_oauth_failed" });
      expect(await stored()).toEqual([{ version: 1, refresh_lease: null }]);
      refuse = false;
      expect((await service.access(scope())).material.accessToken).toBe(rotated.access_token);
      expect(paths().filter(path => path.endsWith("/access_token"))).toHaveLength(2);
    });

    it("removes a connection whose refresh token GitHub refuses, so callers are asked to reconnect", async () => {
      await due();
      const { service, paths } = connections(path => path === "/login/oauth/access_token"
        ? Response.json({ error: "bad_refresh_token" })
        : Response.json({ id: Number(identity.id), login: identity.login }));
      await expect(service.access(scope())).rejects.toMatchObject({ status: 401, code: "github_authorization_expired" });
      expect(await stored()).toEqual([]);
      const audit = await pool.query("SELECT action,subject FROM github_audit_log WHERE owner_user_id=$1", [userId]);
      expect(audit.rows).toEqual([{ action: "github.cloud_credential.expired",
        subject: { organizationId, method: "github-app", reason: "refresh_refused" } }]);
      const status = await store.status(scope());
      expect(status.selectedMethod).toBeNull();
      expect(status.methods["github-app"].configured).toBe(false);
      await expect(service.access(scope())).rejects.toMatchObject({ code: "github_connection_required" });
      expect(paths().filter(path => path.endsWith("/access_token"))).toHaveLength(1);
    });

    it("keeps the rotated pair when the identity read after rotation fails", async () => {
      await due();
      let userFails = true;
      const { service, paths } = connections(path => {
        if (path === "/login/oauth/access_token") return Response.json(rotated);
        if (userFails) { userFails = false; return new Response(null, { status: 503 }); }
        return Response.json({ id: Number(identity.id), login: identity.login });
      });
      await expect(service.access(scope())).rejects.toMatchObject({ status: 503 });
      expect(await stored()).toEqual([{ version: 2, refresh_lease: null }]);
      expect((await service.access(scope())).material).toMatchObject({
        accessToken: rotated.access_token, refreshToken: rotated.refresh_token });
      expect(paths().filter(path => path.endsWith("/access_token"))).toHaveLength(1);
    });

    it("withholds a rotated token from other readers until its account is confirmed", async () => {
      await due();
      let confirm!: (account: typeof identity) => void;
      const rotation = {
        exchange: vi.fn(async () => ({ ...app, accessToken: "synthetic-unconfirmed-access" })),
        identify: vi.fn(() => new Promise<typeof identity>(resolve => { confirm = resolve; })),
        revoke: vi.fn(async () => {}),
      };
      const first = store.credential(scope(), rotation).then(value => ({ value }), error => ({ error }));
      await vi.waitFor(() => expect(rotation.identify).toHaveBeenCalledOnce());
      expect((await new CloudGithubConnectionStore(pool, keys).statusCredential(scope())).credential).toBeNull();
      const other = new CloudGithubConnectionStore(pool, keys);
      const reads = vi.spyOn(other as unknown as { read: (value: ReturnType<typeof scope>) => Promise<unknown> }, "read");
      let settled = false;
      const joined = other.credential(scope(), rotation).then(value => ({ value }), error => ({ error }))
        .finally(() => { settled = true; });
      try {
        await vi.waitFor(() => expect(reads.mock.calls.length).toBeGreaterThanOrEqual(2));
        await reads.mock.results[1]!.value;
        expect(settled).toBe(false);
      } finally { confirm({ id: "456", login: "different-user" }); }
      expect(await first).toMatchObject({ error: { code: "github_authorization_changed" } });
      expect(await joined).not.toHaveProperty("value");
      expect(rotation.exchange).toHaveBeenCalledOnce();
      expect(rotation.revoke).toHaveBeenCalledExactlyOnceWith("synthetic-unconfirmed-access");
      expect(await stored()).toEqual([]);
    });

    it("serves a rotated pair that expires within a minute without rotating again on the next read", async () => {
      await due();
      const { service, paths } = connections(path => path === "/login/oauth/access_token"
        ? Response.json({ ...rotated, expires_in: 30 })
        : Response.json({ id: Number(identity.id), login: identity.login }));
      const exchanges = () => paths().filter(path => path.endsWith("/access_token")).length;
      expect((await service.access(scope())).material.accessToken).toBe(rotated.access_token);
      expect((await service.access(scope())).material.accessToken).toBe(rotated.access_token);
      expect(exchanges()).toBe(1);
      await pool.query("UPDATE cloud_github_credentials SET refresh_lease_until=clock_timestamp()-interval '1 second' WHERE org_id=$1", [organizationId]);
      expect((await service.access(scope())).material.accessToken).toBe(rotated.access_token);
      expect(exchanges()).toBe(2);
    });

    it("keeps the rotated pair when an OAuth attempt changes the connection generation mid-refresh", async () => {
      await due();
      let finish!: (value: typeof app) => void;
      const refresh = vi.fn(() => new Promise<typeof app>(resolve => { finish = resolve; }));
      const pending = store.credential(scope(), refresh);
      await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
      await store.beginOauth(scope(), await store.fingerprint(scope()), "zcg_synthetic-midway-state", "v".repeat(43));
      finish({ ...app, accessToken: "synthetic-rotated-midway", refreshToken: "synthetic-rotated-midway-refresh" });
      await expect(pending).rejects.toMatchObject({ code: "github_authorization_changed" });
      expect(await stored()).toEqual([{ version: 2, refresh_lease: null }]);
      expect((await store.credential(scope(), refresh)).material).toMatchObject({
        accessToken: "synthetic-rotated-midway", refreshToken: "synthetic-rotated-midway-refresh" });
      expect(refresh).toHaveBeenCalledOnce();
    });

    it("revokes only the new access token when a disconnect wins the race", async () => {
      await due();
      const { service, github, paths } = connections(async (path, init) => {
        if (path === "/login/oauth/access_token") {
          await store.disconnect(scope(), await store.fingerprint(scope()), "github-app");
          return Response.json(rotated);
        }
        if (init?.method === "DELETE") return new Response(null, { status: 204 });
        return Response.json({ id: Number(identity.id), login: identity.login });
      });
      await expect(service.access(scope())).rejects.toMatchObject({ code: "github_authorization_changed" });
      expect(paths()).toEqual(["POST /login/oauth/access_token", "DELETE /applications/test-client/token"]);
      expect(JSON.parse(String(github.mock.calls[1]![1]!.body))).toEqual({ access_token: rotated.access_token });
      expect(await stored()).toEqual([]);
    });

    it("removes and revokes a rotated pair that belongs to a different GitHub account", async () => {
      await due();
      const { service, paths } = connections((path, init) => path === "/login/oauth/access_token"
        ? Response.json(rotated)
        : init?.method === "DELETE" ? new Response(null, { status: 204 }) : Response.json({ id: 456, login: "different-user" }));
      await expect(service.access(scope())).rejects.toMatchObject({ code: "github_authorization_changed" });
      expect(paths()).toEqual(["POST /login/oauth/access_token", "GET /user", "DELETE /applications/test-client/token"]);
      expect(await stored()).toEqual([]);
    });
  });

  it("rejects a token envelope copied to a different organization or connection", async () => {
    await save();
    await pool.query(
      "UPDATE cloud_github_credentials SET generation=gen_random_uuid() WHERE owner_user_id=$1",
      [userId],
    );
    await expect(store.credential(scope())).rejects.toMatchObject({
      code: "github_authorization_expired",
    });
  });
  it("consumes OAuth state once and fences an already-consumed callback after cancel", async () => {
    await save();
    const before = (await store.status(scope())).generation;
    const expected = await store.beginOauth(
      scope(),
      before,
      "zcg_synthetic-oauth-state",
      "v".repeat(43),
    );
    const pending = await store.consumeOauth("zcg_synthetic-oauth-state");
    expect(pending).toMatchObject({ scope: scope(), expected });
    await expect(
      store.consumeOauth("zcg_synthetic-oauth-state"),
    ).rejects.toMatchObject({ code: "oauth_state_expired" });
    await store.cancelOauth(scope(), expected);
    await expect(
      store.save(pending.scope, pending.expected, identity, app),
    ).rejects.toMatchObject({ code: "github_authorization_changed" });
    expect((await store.credential(scope())).material.method).toBe("pat");
  });

  it("lists a create's sources only for a current member with a selected connection, and writes nothing", async () => {
    await save();
    const repository = { id: 42, name: "project", owner: { login: "owner" }, default_branch: "main", private: true, archived: false };
    let onBranches = async () => {};
    const github = vi.fn(async (url: unknown) => {
      if (new URL(String(url)).pathname.endsWith("/branches")) { await onBranches(); return Response.json([{ name: "main" }]); }
      return Response.json(repository);
    });
    const api = new Hono();
    let actor = userId;
    api.use("*", async (c, next) => { c.set("user", { id: actor } as never); await next(); });
    api.onError((error, c) => error instanceof HttpError
      ? c.json({ code: error.code }, error.status) : c.json({ code: "internal" }, 500));
    api.route("/", createCloudGithubConnectionRoutes(new CloudGithubConnections(store, null, github)));
    const list = () => api.request(`/v1/cloud-v2/organizations/${organizationId}/github/repositories/owner/project/branches`);
    const credentials = () => pool.query("SELECT id,version,updated_at,expires_at FROM cloud_github_credentials ORDER BY id").then(result => result.rows);
    const before = await credentials();

    const response = await list();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ branches: [{ name: "main", isDefault: true }] });
    expect(await credentials()).toEqual(before);

    actor = otherUserId;
    expect(await (await list()).json()).toMatchObject({ error: { code: "github_connection_required" } });
    actor = randomUUID();
    await pool.query("INSERT INTO users(id,email,display_name) VALUES($1,$2,'Outsider')", [actor, `${actor}@example.test`]);
    expect((await list()).status).toBe(404);
    expect(github).toHaveBeenCalledTimes(2);

    actor = userId;
    onBranches = async () => { await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [organizationId, userId]); };
    const removed = await list();
    expect(removed.status).toBe(404);
    expect(await removed.json()).toEqual({ error: { code: "not_found", message: expect.any(String) } });
  });

  describe("the account's App connection in every organization", () => {
    let accountStore: CloudGithubConnectionStore, personalId: string, otherOrgId: string;
    const personal = () => ({ organizationId: personalId, userId });
    const other = () => ({ organizationId: otherOrgId, userId });
    const otherPerson = { id: "456", login: "different-user" };
    beforeEach(async () => {
      accountStore = new CloudGithubConnectionStore(pool, keys, { accountConnection: true });
      personalId = randomUUID();
      otherOrgId = randomUUID();
      await pool.query(`INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed)
        VALUES($1,$2,'Personal',$3,true,false),($4,$5,'Other',$3,false,true)`, [personalId, `p-${personalId}`, userId, otherOrgId, `o-${otherOrgId}`]);
      await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$3,'owner'),($2,$3,'owner')", [personalId, otherOrgId, userId]);
    });
    afterEach(() => configureCloudPersonal(pool, false));
    const connect = (person = identity, material: typeof app = app) =>
      accountStore.saveAccount(userId, { intent: "connect", select: true }, person, material);
    const selectApp = async (target = scope()) => accountStore.select(target, await accountStore.fingerprint(target), "github-app", async () => {});
    const appRows = async () => (await pool.query<{ id: string; org_id: string; generation: string; version: number }>(
      "SELECT id,org_id,generation,version FROM cloud_github_credentials WHERE owner_user_id=$1 AND method='github-app' ORDER BY updated_at DESC",
      [userId])).rows;

    it("reads the account's App row in another organization only while the flag is on", async () => {
      const saved = await connect();
      expect((await store.status(scope())).methods["github-app"].configured).toBe(false);
      expect((await accountStore.status(scope())).methods["github-app"]).toMatchObject({ configured: true, login: identity.login });
      await selectApp();
      const credential = await accountStore.credential(scope());
      expect(credential.material).toEqual(app);
      expect(credential.identity).toEqual(identity);
      expect((await accountStore.selectedIdentity(scope()))?.identity).toEqual(identity);
      await withSystemTx(pool, async (tx) => {
        expect((await accountStore.fingerprintsForPeople(tx, organizationId, [userId])).get(userId)).toBe(await accountStore.fingerprint(scope(), tx));
        expect(await accountStore.gitAuthor(scope(), tx)).toEqual({ name: identity.login, email: `${identity.id}+${identity.login}@users.noreply.github.com` });
        expect(await store.gitAuthor(scope(), tx)).toBeNull();
      });
      expect(await appRows()).toEqual([expect.objectContaining({ id: saved.id, org_id: personalId })]);
    });

    it("keeps an organization's fingerprint through a same-user reconnect and changes it on a switch", async () => {
      await connect();
      await selectApp();
      const before = await accountStore.fingerprint(scope());
      await accountStore.saveAccount(userId, { intent: "reconnect", select: true }, identity, { ...app, accessToken: "synthetic-replaced" });
      expect(await accountStore.fingerprint(scope())).toBe(before);
      expect((await accountStore.credential(scope())).material.accessToken).toBe("synthetic-replaced");
      await accountStore.saveAccount(userId, { intent: "switch", select: true }, otherPerson, app);
      expect(await accountStore.fingerprint(scope())).not.toBe(before);
    });

    it("renews the account row from another organization under the Personal organization's lock", async () => {
      await connect(identity, { ...app, expiresAt: Date.now() - 1 });
      await selectApp();
      const refresh = vi.fn(async () => ({ ...app, accessToken: "synthetic-renewed" }));
      const holder = await pool.connect();
      try {
        await holder.query("BEGIN");
        await holder.query(
          `SELECT pg_advisory_xact_lock(hashtextextended(format('["%s","%s"]',$1::uuid::text,$2::uuid::text),0))`, [personalId, userId]);
        let settled = false;
        const pending = accountStore.credential(scope(), refresh).finally(() => { settled = true; });
        pending.catch(() => {});
        await delay(300);
        expect(settled).toBe(false);
        expect(refresh).not.toHaveBeenCalled();
        await holder.query("COMMIT");
        expect((await pending).material.accessToken).toBe("synthetic-renewed");
      } finally {
        holder.release();
      }
      expect(refresh).toHaveBeenCalledOnce();
      expect(await appRows()).toEqual([expect.objectContaining({ org_id: personalId, version: 2 })]);
      expect((await pool.query("SELECT refresh_lease FROM cloud_github_credentials WHERE org_id=$1", [personalId])).rows)
        .toEqual([{ refresh_lease: null }]);
    });

    it("only stops using the App when an organization disconnects it; Personal removes the connection", async () => {
      await connect();
      await selectApp();
      await selectApp(other());
      await accountStore.disconnect(scope(), await accountStore.fingerprint(scope()), "github-app");
      expect((await accountStore.status(scope())).selectedMethod).toBeNull();
      expect(await appRows()).toHaveLength(1);
      expect((await accountStore.credential(other())).material).toEqual(app);

      configureCloudPersonal(pool, true);
      await grantTestPro(pool, userId);
      const workspace = randomUUID();
      await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
        VALUES($1,$2,$3,'Other','example/project','work','main','stopped')`, [workspace, otherOrgId, userId]);
      const revision = async () => (await pool.query<{ login_revision: string }>(
        "SELECT login_revision::text FROM cloud_v2_workspaces WHERE id=$1", [workspace])).rows[0]!.login_revision;
      const before = await revision();
      await accountStore.disconnect(personal(), await accountStore.fingerprint(personal()), "github-app");
      expect(await appRows()).toEqual([]);
      expect(await revision()).not.toBe(before);
      await expect(accountStore.credential(other())).rejects.toMatchObject({ code: "github_connection_required" });
    });

    it("keeps one GitHub account for an organization's PAT and the account's App", async () => {
      await store.save(scope(), await store.fingerprint(scope()), otherPerson, pat);
      await connect();
      await expect(selectApp()).rejects.toMatchObject({ code: "github_account_mismatch" });
      await expect(accountStore.saveAccount(userId, { intent: "reconnect", select: true, organizationId,
        expected: await accountStore.fingerprint(scope()) }, identity, app)).rejects.toMatchObject({ code: "github_account_mismatch" });
      await expect(accountStore.save(other(), await accountStore.fingerprint(other()), otherPerson, pat))
        .rejects.toMatchObject({ code: "github_account_mismatch" });
      expect((await accountStore.status(scope())).selectedMethod).toBe("pat");
    });

    it("saves an organization's App connection into the account row and selects it only there", async () => {
      const saved = await accountStore.saveAccount(userId, { intent: "connect", select: true, organizationId,
        expected: await accountStore.fingerprint(scope()) }, identity, app);
      expect(await appRows()).toEqual([expect.objectContaining({ id: saved.id, org_id: personalId })]);
      expect((await accountStore.status(scope())).selectedMethod).toBe("github-app");
      expect((await accountStore.status(other())).selectedMethod).toBeNull();
      await expect(accountStore.saveAccount(userId, { intent: "connect", select: true, organizationId,
        expected: "0".repeat(64) }, identity, app)).rejects.toMatchObject({ code: "github_authorization_changed" });
    });

    it("moves the newest leftover App row into the account connection once, keeping its id and generation", async () => {
      await store.save(scope(), await store.fingerprint(scope()), identity, { ...app, accessToken: "synthetic-older" });
      await store.save(other(), await store.fingerprint(other()), identity, { ...app, accessToken: "synthetic-newer" });
      await pool.query("UPDATE cloud_github_credentials SET updated_at=now()-interval '1 hour' WHERE org_id=$1", [organizationId]);
      const [newer, older] = await appRows();
      const otherFingerprint = await store.fingerprint(other());
      const results = await Promise.all([accountStore.account(userId), accountStore.account(userId), accountStore.status(scope())]);
      expect(results[0]?.row).toMatchObject({ id: newer!.id, material: expect.objectContaining({ accessToken: "synthetic-newer" }) });
      expect(results[1]?.row?.id).toBe(newer!.id);
      expect(await appRows()).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: newer!.id, org_id: personalId, generation: newer!.generation }),
        expect.objectContaining({ id: older!.id, org_id: organizationId, generation: older!.generation }),
      ]));
      expect(await appRows()).toHaveLength(2);
      expect((await accountStore.credential(scope())).material.accessToken).toBe("synthetic-newer");
      expect(await accountStore.fingerprint(other())).toBe(otherFingerprint);
      await expect(store.credential(other())).rejects.toMatchObject({ code: "github_connection_required" });
    });

    it("waits for a leftover row's renewal to finish before moving it", async () => {
      await store.save(scope(), await store.fingerprint(scope()), identity, app);
      await pool.query("UPDATE cloud_github_credentials SET refresh_lease=gen_random_uuid(),refresh_lease_until=now()+interval '45 seconds' WHERE org_id=$1",
        [organizationId]);
      expect((await accountStore.account(userId))?.row).toBeNull();
      await expect(accountStore.credential(scope())).rejects.toMatchObject({ code: "github_connection_required" });
      await pool.query("UPDATE cloud_github_credentials SET refresh_lease=NULL,refresh_lease_until=NULL WHERE org_id=$1", [organizationId]);
      expect((await accountStore.credential(scope())).material).toEqual(app);
      expect(await appRows()).toEqual([expect.objectContaining({ org_id: personalId })]);
    });

    it("moves a leftover row whose renewal lease lapsed", async () => {
      await store.save(scope(), await store.fingerprint(scope()), identity, app);
      await pool.query("UPDATE cloud_github_credentials SET refresh_lease=gen_random_uuid(),refresh_lease_until=now()-interval '1 second' WHERE org_id=$1",
        [organizationId]);
      expect((await accountStore.account(userId))?.row).toMatchObject({ material: app, leaseLapsed: false });
      expect((await pool.query("SELECT org_id,refresh_lease FROM cloud_github_credentials WHERE owner_user_id=$1", [userId])).rows)
        .toEqual([{ org_id: personalId, refresh_lease: null }]);
    });

    it("asks every cloud workspace to sign in again when a leftover row moves", async () => {
      await store.save(other(), await store.fingerprint(other()), identity, app);
      const workspace = randomUUID();
      await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
        VALUES($1,$2,$3,'Team','example/project','work','main','stopped')`, [workspace, organizationId, userId]);
      const revision = async () => (await pool.query<{ login_revision: string }>(
        "SELECT login_revision::text FROM cloud_v2_workspaces WHERE id=$1", [workspace])).rows[0]!.login_revision;
      const before = await revision();
      expect((await accountStore.account(userId))?.row?.material).toEqual(app);
      expect(await revision()).not.toBe(before);
    });

    it("ends an organization's own App rows with the account connection, so no later read moves one back", async () => {
      await store.save(scope(), await store.fingerprint(scope()), identity, { ...app, accessToken: "synthetic-team" });
      await connect();
      await selectApp();
      const retired: string[] = [];
      accountStore.retirePair = async pair => { retired.push(pair.accessToken); return true; };
      configureCloudPersonal(pool, true);
      await grantTestPro(pool, userId);
      await accountStore.disconnect(personal(), await accountStore.fingerprint(personal()), "github-app");
      for (let read = 0; read < 2; read++) {
        await expect(accountStore.credential(scope())).rejects.toMatchObject({ code: "github_connection_required" });
        expect((await accountStore.account(userId))?.row).toBeNull();
      }
      expect(await appRows()).toEqual([]);
      expect(retired).toEqual(["synthetic-team"]);
    });

    it("ends an organization's own App rows when GitHub refuses to renew the account connection", async () => {
      await store.save(scope(), await store.fingerprint(scope()), identity, { ...app, accessToken: "synthetic-team" });
      await connect(identity, { ...app, expiresAt: Date.now() - 1 });
      await selectApp();
      const retired: string[] = [];
      accountStore.retirePair = async pair => { retired.push(pair.accessToken); return true; };
      const refused = vi.fn(async () => { throw new HttpError(401, "github_authorization_expired", "Reconnect."); });
      await expect(accountStore.credential(scope(), refused)).rejects.toBeInstanceOf(HttpError);
      expect(await appRows()).toEqual([]);
      expect((await accountStore.account(userId))?.row).toBeNull();
      await expect(accountStore.credential(scope())).rejects.toMatchObject({ code: "github_connection_required" });
      expect(retired).toEqual(["synthetic-team"]);
    });

    it("moves no leftover App row while the person's organizations disagree on the GitHub account", async () => {
      // Organization Y holds a PAT and an App row for one account and selects the App; X holds a newer App row for another.
      await store.save(scope(), await store.fingerprint(scope()), identity, pat);
      await store.save(scope(), await store.fingerprint(scope()), identity, app);
      await store.select(scope(), await store.fingerprint(scope()), "github-app", async () => {});
      await store.save(other(), await store.fingerprint(other()), otherPerson, { ...app, accessToken: "synthetic-hobby" });
      await pool.query("UPDATE cloud_github_credentials SET updated_at=now()-interval '1 hour' WHERE org_id=$1", [organizationId]);
      await expect(accountStore.credential(scope())).rejects.toMatchObject({ code: "github_connection_required" });
      expect((await accountStore.account(userId))?.row).toBeNull();
      expect((await appRows()).map(row => row.org_id).sort()).toEqual([organizationId, otherOrgId].sort());
    });

    it("reads a never-connected account and an unmovable leftover without taking a lock", async () => {
      const query = vi.spyOn(pg.Client.prototype, "query");
      const locks = () => query.mock.calls.filter(([text]) => typeof text === "string" && /pg_(try_)?advisory_xact_lock/.test(text)).length;
      const reads = async () => {
        const before = locks();
        for (let read = 0; read < 3; read++) {
          expect((await accountStore.account(userId))?.row).toBeNull();
          await expect(accountStore.credential(scope())).rejects.toMatchObject({ code: "github_connection_required" });
        }
        return locks() - before;
      };
      try {
        expect(await reads()).toBe(0);
        // A leftover row that cannot be opened.
        await store.save(scope(), await store.fingerprint(scope()), identity, app);
        await pool.query("UPDATE cloud_github_credentials SET auth_tag=$2 WHERE org_id=$1", [organizationId, Buffer.alloc(16)]);
        expect(await reads()).toBe(0);
        // A renewal still holds the leftover row.
        await pool.query("DELETE FROM cloud_github_credentials WHERE owner_user_id=$1", [userId]);
        await store.save(scope(), await store.fingerprint(scope()), identity, app);
        await pool.query("UPDATE cloud_github_credentials SET refresh_lease=gen_random_uuid(),refresh_lease_until=now()+interval '45 seconds' WHERE org_id=$1",
          [organizationId]);
        expect(await reads()).toBe(0);
        // Leftover rows for two GitHub accounts.
        await pool.query("UPDATE cloud_github_credentials SET refresh_lease=NULL,refresh_lease_until=NULL WHERE org_id=$1", [organizationId]);
        await store.save(other(), await store.fingerprint(other()), otherPerson, app);
        expect(await reads()).toBe(0);
      } finally {
        query.mockRestore();
      }
    });
  });
});
