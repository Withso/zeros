import { once } from "node:events";
import { WebSocket } from "ws";
import { DriveRemovals } from "./removals.js";
import { createPrivateKey, createPublicKey, randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { beforeAll, afterAll, beforeEach, it, expect, describe, vi } from "vitest";
import { resetMigratedTestDatabase } from "../test-database.js";
import { DriveTickets, DriveRequest, rights, type Resource } from "./tickets.js";
import { driveSettings } from "./settings.js";
import { withSystemTx, withUserTx } from "../db.js";

const me = randomUUID(),
  other = randomUUID(),
  admin = randomUUID(),
  org = randomUUID();
const project = randomUUID(),
  mine = randomUUID(),
  empty = randomUUID();
const mac = (id = me) => ({
  id,
  authentication: {
    sessionId: id,
    clientKind: "desktop" as const,
    authTime: null,
    tokenExpiresAt: null,
  },
});
const ask = (id = project, kind: "private" | "project" | "both" = "project") => ({ projects: [{ project: id, kind }] });
const key = randomBytes(32);
const settings = { key, origin: "https://example.invalid" };
const publicKey = createPublicKey(
  createPrivateKey({
    key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), key]),
    format: "der",
    type: "pkcs8",
  }),
).export({ format: "jwk" }).x!;
let room: {
  verify(
    key: string,
    value: string,
    drive: string,
    now: number,
  ):
    | {
        person: boolean;
        organization: boolean;
        revision: number;
        machine: string;
      }
    | undefined;
};
beforeAll(async () => {
  room = await import(new URL("../../../drive-rooms/src/ticket.ts", import.meta.url).href);
});

it("offers no unconfigured issuer and never accepts a person's name, a Bot or administrative requests", () => {
  expect(driveSettings({})).toBeUndefined();
  expect(() =>
    driveSettings({
      DRIVE_SIGNING_KEY: key.toString("base64url"),
      DRIVE_ROOM_ORIGIN: "http://example.invalid",
    }),
  ).toThrow();
  for (const fields of [{ person: other }, { kind: "bot" }, { emptyBin: true }, { deleteDrive: true }]) {
    expect(
      DriveRequest.safeParse({
        projects: [{ project, kind: "private", ...fields }],
      }).success,
    ).toBe(false);
  }
  const env = { DRIVE_SIGNING_KEY: key.toString("base64url"), DRIVE_ROOM_ORIGIN: settings.origin };
  expect(driveSettings(env)).toEqual(settings);
  expect(driveSettings({ DRIVE_ROOM_ORIGIN: settings.origin })).toBeUndefined();
  const list = Array.from({ length: 100 }, () => ({
    project: randomUUID(),
    kind: "both",
  }));
  expect(DriveRequest.safeParse({ projects: list }).success).toBe(true);
  expect(
    DriveRequest.safeParse({
      projects: [...list, { project, kind: "project" }],
    }).success,
  ).toBe(false);
});
const all = { read: true, write: true, emptyBin: true, deleteDrive: true };
const edit = { ...all, emptyBin: false, deleteDrive: false };
const none = { ...edit, read: false, write: false };
it("allows shared project edits to visible members, bin purge and Drive deletion to signed-in admins and owners only", () => {
  for (const role of ["member", "admin", "owner"]) {
    const resource: Resource = { kind: "shared", role };
    expect(rights(resource, me, true, false)).toEqual(role === "member" ? edit : all);
    expect(rights(resource, me, false, false)).toEqual(none);
    expect(rights(resource, me, true, true)).toEqual(edit);
  }
});
it.each(["personal", "private", "bot"] as const)("checks both sides of %s access, including owner actions", (kind) => {
  const resource = { kind, owner: me };
  expect(rights(resource, me, true, false)).toEqual(all);
  expect(rights(resource, me, true, true)).toEqual(edit);
  expect(rights(resource, admin, false, false)).toEqual(none);
  expect(rights(resource, admin, true, false)).toEqual(kind === "bot" ? edit : none);
});
describe.skipIf(!process.env.TEST_DATABASE_URL)("Drive tickets", () => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const issuer = new DriveTickets(pool, settings);
  afterAll(() => pool.end());
  beforeEach(async () => {
    await resetMigratedTestDatabase(pool);
    await pool.query("INSERT INTO users(id,email) SELECT id,id::text||'@example.test' FROM unnest($1::uuid[]) u(id)", [
      [me, other, admin],
    ]);
    await pool.query(
      "INSERT INTO organizations(id,name,slug,created_by,cloud_workspaces_allowed) VALUES($1,'x','test-org',$2,true)",
      [org, other],
    );
    await pool.query(
      "INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member'),($1,$3,'owner'),($1,$4,'admin')",
      [org, me, other, admin],
    );
    await pool.query(
      "INSERT INTO cloud_projects(id,org_id,name,level,owner_user_id) VALUES($1,$2,'x','organization',null),($3,$2,'y','personal',$4),($5,$2,'z','organization',null)",
      [project, org, mine, me, empty],
    );
    await pool.query(
      "INSERT INTO cloud_project_repositories(project_id,position,repository,repository_id) VALUES($1,0,'org/x','1'),($2,0,'org/y','2')",
      [project, mine],
    );
    await pool.query(
      `SELECT set_config('app.user_id',$1,false),set_config('app.organization_plan_reason','Drive test',false)`,
      [other],
    );
    await pool.query(
      `INSERT INTO auth_sessions(provider_session_id,provider_sub,user_id,client_kind)
       SELECT u::text,u::text,u,'desktop' FROM unnest($1::uuid[]) u`,
      [[me, other, admin]],
    );
    await pool.query("INSERT INTO organization_plans(org_id,plan) VALUES($1,'lite')", [org]);
  });
  it("matches a Mac only by the verified repository number and the caller's visible projects", async () => {
    const server = issuer;
    const repositories = [{ repository: "1" }, { repository: "2" }, { repository: "3" }];
    const result = await server.repositories(mac(), { repositories });
    expect(result.matches).toMatchObject([
      { index: 0, project, organization: org },
      { index: 1, project: mine },
    ]);
    expect(result.grant?.drives).toHaveLength(4);
    expect((await server.repositories(mac(admin), { repositories })).matches).toMatchObject([{ project }]);
    const wrong = [
      { repository: "1", organization: randomUUID() },
      { repository: "2", project },
    ];
    expect((await server.repositories(mac(), { repositories: wrong })).grant).toBeNull();
    await expect(
      issuer.repositories({ ...mac(), authentication: { ...mac().authentication, sessionId: null } }, { repositories }),
    ).rejects.toMatchObject({ status: 403 });
    await pool.query("UPDATE auth_sessions SET status='revoked',revoked_at=now() WHERE user_id=$1", [me]);
    expect((await server.repositories(mac(), { repositories })).matches).toEqual([]);
  });
  it.each([false, true])(
    "rechecks the repository mapping in a new transaction (keeps changing %s)",
    async (unstable) => {
      const server = new DriveTickets(pool, settings);
      const issue = server.desktop.bind(server);
      let attempts = 0;
      vi.spyOn(server, "desktop").mockImplementation(async (user, request, tx) => {
        const result = await issue(user, request, tx);
        if (++attempts === 1 || unstable)
          await tx!.query("UPDATE cloud_projects SET name='changed' WHERE id=$1", [project]);
        return result;
      });
      const answer = server.repositories(mac(), { repositories: [{ repository: "1" }] });
      if (unstable) await expect(answer).rejects.toMatchObject({ status: 503 });
      else expect((await answer).matches).toMatchObject([{ project, projectName: "x" }]);
      expect(attempts).toBe(2);
      expect((await pool.query("SELECT * FROM drives")).rowCount).toBe(unstable ? 0 : 2);
    },
  );
  it("reports a person without projects separately from a repository that did not match", async () => {
    const input = { repositories: [{ repository: "90210" }] };
    expect((await issuer.repositories(mac(), input)).noProjects).not.toBe(true);
    await pool.query("DELETE FROM organization_members WHERE user_id=$1", [me]);
    expect((await issuer.repositories(mac(), input)).noProjects).toBe(true);
  });

  it("uses private repository numbers only for a read and never returns, records or logs them", async () => {
    const secret = "83729501234167";
    const logs = (["log", "error", "warn", "info", "debug"] as const).map((k) => vi.spyOn(console, k));
    const client = await pool.connect();
    const query = vi.spyOn(client, "query");
    client.release();
    try {
      const input = { repositories: [{ repository: secret }, { repository: "1" }] };
      const result = await issuer.repositories(mac(), input);
      expect(result.matches).toHaveLength(1);
      expect(JSON.stringify(result)).not.toContain(secret);
      const uses = query.mock.calls.filter((call) => JSON.stringify(call).includes(secret));
      expect(uses.length).toBeGreaterThan(0);
      for (const [text] of uses) {
        expect(String(text)).toMatch(/^\s*SELECT /i);
        expect(String(text)).not.toMatch(/\b(insert|update|delete|into|call)\b/i);
        expect(String(text)).not.toContain(secret);
      }
      query.mockImplementationOnce(() => {
        throw new Error("query failed for " + secret);
      });
      await expect(issuer.repositories(mac(), input)).rejects.toThrow("Drive lookup unavailable");
      for (const log of logs) expect(JSON.stringify(log.mock.calls)).not.toContain(secret);
    } finally {
      query.mockRestore();
      for (const log of logs) log.mockRestore();
    }
  });
  it("leaves an ambiguous repository unbound until this account chooses a visible project", async () => {
    const server = issuer;
    await pool.query("UPDATE cloud_project_repositories SET repository_id='1' WHERE project_id=$1", [mine]);
    const result = await server.repositories(mac(), { repositories: [{ repository: "1" }] });
    expect(result.ambiguous).toEqual([0]);
    expect(result.grant).toBeNull();
    expect((await pool.query("SELECT * FROM drives")).rowCount).toBe(0);
    const selected = await server.repositories(mac(), { repositories: [{ repository: "1", project: mine }] });
    expect(selected.grant?.drives.map((d) => d.project)).toEqual([mine, mine]);
  });
  it("fits both Drives of 100 projects in one ticket and keeps their ids on renewal", async () => {
    const projects = Array.from({ length: 100 }, () => ({ project: randomUUID(), kind: "both" as const }));
    await pool.query(
      `WITH added AS (
      INSERT INTO cloud_projects(id,org_id,name,level)
        SELECT p,$1,p::text,'organization' FROM unnest($2::uuid[]) p RETURNING id)
      INSERT INTO cloud_project_repositories(project_id,position,repository,repository_id)
        SELECT id,0,'org/code','1' FROM added`,
      [org, projects.map((p) => p.project)],
    );
    const [a, b] = await Promise.all([issuer.desktop(mac(), { projects }), issuer.desktop(mac(), { projects })]);
    expect(a.drives).toHaveLength(200);
    expect(new Set(a.drives.map((d) => d.id))).toEqual(new Set(b.drives.map((d) => d.id)));
    expect(room.verify(publicKey, a.ticket, b.drives.at(-1)!.id, Date.now())).toBeDefined();
    expect((await pool.query("SELECT * FROM drive_grants")).rowCount).toBe(200);
    const harness = await import(new URL("../../../drive-rooms/test/harness.ts", import.meta.url).href);
    const h = await harness.start();
    try {
      const tickets = new DriveTickets(pool, { key: Buffer.from(harness.key.secretKey), origin: await h.url() });
      const result = await tickets.desktop(mac(), { projects });
      const socket = new WebSocket((await h.url()).replace(/^http/, "ws") + result.drives[199]!.id, {
        headers: { Authorization: "Bearer " + result.ticket },
      });
      await once(socket, "open");
      socket.close();
      await once(socket, "close");
    } finally {
      await h.close();
    }
  });
  it("signs one ticket for shared, personal and private Drives with separate AGENTS.md rules", async () => {
    const result = await issuer.desktop(mac(), {
      projects: [...ask(project, "both").projects, ...ask(mine).projects],
    });
    expect(result.drives).toHaveLength(3);
    for (const d of result.drives) {
      expect(room.verify(publicKey, result.ticket, d.id, Date.now())).toMatchObject({
        person: false,
        account: me,
        write: true,
        org,
        limit: 10e9,
        organization: d.project === project && d.kind === "project",
      });
    }
    expect(room.verify(publicKey, result.ticket, randomUUID(), Date.now())).toBeUndefined();
    expect(room.verify(publicKey, result.ticket, result.drives[0]!.id, result.expires)).toBeUndefined();
    const second = await issuer.desktop(mac(admin), ask(project, "both"));
    for (const d of second.drives) expect(result.drives.some((row) => row.id === d.id)).toBe(d.kind === "project");
    const privateId = result.drives.find((d) => d.kind === "private")!.id;
    expect(room.verify(publicKey, second.ticket, privateId, Date.now())).toBeUndefined();
    await expect(withUserTx(pool, admin, async (tx) => (await tx.query("SELECT * FROM drives")).rows)).resolves.toEqual(
      [],
    );
  });
  it("denies other personal projects, unlisted projects, nonmembers and Free", async () => {
    for (const id of [other, admin])
      await expect(issuer.desktop(mac(id), ask(mine))).rejects.toMatchObject({
        status: 403,
      });
    await pool.query("DELETE FROM organization_members WHERE user_id=$1", [me]);
    await expect(issuer.desktop(mac(), ask())).rejects.toMatchObject({
      status: 403,
    });
    await pool.query("UPDATE organization_plans SET plan='free' WHERE org_id=$1", [org]);
    await expect(issuer.desktop(mac(other), ask())).rejects.toMatchObject({
      status: 403,
    });
  });
  const workspace = async (mode = "legacy", owner: string | null = null) => {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,project_id,name,repository,branch,base_branch,state,execution_mode,private_owner_user_id)
      VALUES($1,$2,$3,$4,'Fixture','org/x','work','main','running',$5,$6)`,
      [id, org, me, owner ? mine : project, mode, owner],
    );
    return { id, creatorUserId: me, projectId: owner ? mine : project, organizationId: org };
  };
  it("retries the real worker ticket route when a shared boot moves from starting to running", async () => {
    const harness = await import(new URL("../../../drive-rooms/test/harness.ts", import.meta.url).href);
    const { CloudDrive } = await import(new URL("../../../cloud-worker/src/drive.ts", import.meta.url).href);
    const { HybridTransport } = await import(
      new URL("../../../cloud-worker/src/hybrid-transport.ts", import.meta.url).href
    );
    const { CloudV2Store } = await import("../cloud/store.js");
    const { createCloudV2WorkerRoutes } = await import("../cloud/worker-routes.js");
    const { newCloudV2Token } = await import("../cloud/tokens.js");
    const { Hono } = await import("hono");
    const { HttpError } = await import("../authz.js");
    const { mkdtempSync, writeFileSync, existsSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const root = mkdtempSync(join(tmpdir(), "drive-boot-"));
    const h = await harness.start();
    const w = await workspace("active");
    const tokenFile = join(root, "worker"),
      token = newCloudV2Token("worker");
    writeFileSync(tokenFile, token.token, { mode: 0o600 });
    const api = new Hono();
    api.onError((error, c) => {
      if (error instanceof HttpError) return c.json({ error: { code: error.code } }, error.status);
      throw error;
    });
    const tickets = new DriveTickets(pool, {
      key: Buffer.from(harness.key.secretKey),
      origin: (await h.url()).replace(/\/$/, ""),
    });
    api.route(
      "/",
      createCloudV2WorkerRoutes(
        {
          store: new CloudV2Store(pool),
          runtimeSha256: "a".repeat(64),
          config: async () => {
            throw Error("unexpected config");
          },
          githubToken: async () => {
            throw Error("unexpected GitHub request");
          },
        },
        tickets,
      ),
    );
    const statuses: number[] = [],
      lines: string[] = [];
    const worker = new HybridTransport({
      apiUrl: "https://local.invalid",
      workspaceId: w.id,
      tokenFile,
      runtimeSha256: "a".repeat(64),
      fetch: async (url: string, init: RequestInit) => {
        const response = await api.request(url, init);
        statuses.push(response.status);
        return response;
      },
    });
    const d = new CloudDrive(
      { project, private: false },
      { workspace: w, workspaceRoot: root, root: join(root, "repo") },
      join(root, "state"),
      worker.driveTicket,
      (line: string) => lines.push(line),
    );
    try {
      await pool.query(
        "UPDATE cloud_v2_workspaces SET state='starting',worker_boot_id=$2,worker_token_hash=$3 WHERE id=$1",
        [w.id, worker.bootId, token.hash],
      );
      d.start();
      await expect.poll(() => statuses).toEqual([403]);
      await pool.query("UPDATE cloud_v2_workspaces SET state='running' WHERE id=$1", [w.id]);
      await expect.poll(() => existsSync(join(root, ".context/drive/.zeros-drive")), { timeout: 6000 }).toBe(true);
      expect(statuses).toEqual([403, 200]);
      expect(lines).toEqual(["[drive] ticket refused (403)"]);
    } finally {
      await d.stop();
      await h.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 20000);

  const pending = async () => (await pool.query("SELECT * FROM drive_grants WHERE due_at IS NOT NULL")).rowCount;
  // Confirm the issuer is waiting for our first row before changing the second.
  // A bounded lock wait fails even if a retry would hide a deadlock from the caller.
  async function race(renew: () => Promise<unknown>, first: [string, string], change: [string, string]) {
    await renew();
    const tx = await pool.connect();
    let result: Promise<unknown> | undefined;
    try {
      await tx.query("BEGIN");
      await tx.query("SET LOCAL lock_timeout='300ms'");
      const { pid } = (await tx.query("SELECT pg_backend_pid() AS pid")).rows[0];
      await tx.query(first[0], [first[1]]);
      result = renew().catch((error: unknown) => error);
      await expect
        .poll(
          async () =>
            (
              await pool.query(
                "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))",
                [pid],
              )
            ).rowCount,
          { timeout: 3000 },
        )
        .toBe(1);
      expect((await tx.query(change[0], [change[1]])).rowCount).toBe(1);
      await tx.query("COMMIT");
    } catch (error) {
      await tx.query("ROLLBACK");
      await result;
      throw error;
    } finally {
      tx.release();
    }
    expect(await result).toMatchObject({ status: 403 });
    expect((await pool.query("SELECT 1 FROM drive_grants WHERE due_at IS NULL")).rowCount).toBe(0);
    expect(await pending()).toBe(1);
  }

  const renewMac = () => issuer.desktop(mac(), ask());
  const revoke: [string, string] = ["UPDATE auth_sessions SET status='revoked',revoked_at=now() WHERE user_id=$1", me];
  it("lets account closure revoke the session while a ticket waits for the person", async () => {
    await race(renewMac, ["SELECT 1 FROM users WHERE id=$1 FOR UPDATE", me], revoke);
  });
  it("locks the person before the organization", async () => {
    await race(
      renewMac,
      ["SELECT 1 FROM users WHERE id=$1 FOR UPDATE", me],
      ["UPDATE organizations SET lifecycle_status='scheduled' WHERE id=$1", org],
    );
  });
  it("locks membership before the project", async () => {
    await race(
      renewMac,
      ["SELECT 1 FROM organization_members WHERE user_id=$1 FOR UPDATE", me],
      ["DELETE FROM cloud_projects WHERE id=$1", project],
    );
  });
  it("lets the organization remove a member before renewal", async () => {
    await race(
      renewMac,
      ["SELECT 1 FROM organizations WHERE id=$1 FOR UPDATE", org],
      ["DELETE FROM organization_members WHERE user_id=$1", me],
    );
  });
  it("queues new tickets behind a shared person lock so account closure cannot starve", async () => {
    await race(renewMac, ["SELECT 1 FROM users WHERE id=$1 FOR SHARE", me], revoke);
  });
  it("queues new tickets behind a shared organization lock so removals cannot starve", async () => {
    await race(
      renewMac,
      ["SELECT 1 FROM organizations WHERE id=$1 FOR SHARE", org],
      ["DELETE FROM organization_members WHERE user_id=$1", me],
    );
  });
  it("lets the organization delete a project before renewal", async () => {
    await race(
      renewMac,
      ["SELECT 1 FROM organizations WHERE id=$1 FOR NO KEY UPDATE", org],
      ["DELETE FROM cloud_projects WHERE id=$1", project],
    );
  });
  it("checks sign-out after waiting for the project", async () => {
    await race(renewMac, ["SELECT 1 FROM cloud_projects WHERE id=$1 FOR UPDATE", project], revoke);
  });
  it("checks the current session after waiting for sign-out itself", async () => {
    await race(renewMac, ["SELECT 1 FROM auth_sessions WHERE user_id=$1 FOR UPDATE", me], revoke);
  });
  it("lets a project detach its shared workspace before renewal", async () => {
    const w = await workspace("active");
    await race(
      () => issuer.cloud(w, ask()),
      ["SELECT 1 FROM cloud_projects WHERE id=$1 FOR UPDATE", project],
      ["UPDATE cloud_v2_workspaces SET project_id=NULL WHERE id=$1", w.id],
    );
  });
  it("lets a workspace become shared before private renewal", async () => {
    const w = await workspace("active", me);
    await race(
      () => issuer.cloud(w, ask(w.projectId, "private")),
      ["SELECT 1 FROM cloud_projects WHERE id=$1 FOR UPDATE", mine],
      ["UPDATE cloud_v2_workspaces SET private_owner_user_id=NULL WHERE id=$1", w.id],
    );
  });
  it("rechecks private access after waiting for the workspace itself", async () => {
    const w = await workspace("active", me);
    await race(
      () => issuer.cloud(w, ask(w.projectId, "private")),
      ["SELECT 1 FROM cloud_v2_workspaces WHERE id=$1 FOR UPDATE", w.id],
      ["UPDATE cloud_v2_workspaces SET private_owner_user_id=NULL WHERE id=$1", w.id],
    );
  });
  it("retries a rolled-back ticket in a fresh transaction", async () => {
    await pool.query(`CREATE SEQUENCE drive_retry_test;
      GRANT USAGE ON SEQUENCE drive_retry_test TO zeros_app;
      CREATE FUNCTION fail_first_grant() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF nextval('drive_retry_test')=1 THEN RAISE deadlock_detected; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER fail_first_grant BEFORE INSERT ON drive_grants FOR EACH ROW EXECUTE FUNCTION fail_first_grant()`);
    try {
      expect((await renewMac()).drives).toHaveLength(1);
      expect((await pool.query("SELECT 1 FROM drive_grants")).rowCount).toBe(1);
    } finally {
      await pool.query(
        "DROP TRIGGER fail_first_grant ON drive_grants; DROP FUNCTION fail_first_grant(); DROP SEQUENCE drive_retry_test",
      );
    }
  });
  it.each(["legacy", "prepared"])(
    "keeps private data off a %s disk that can become shared on its next boot",
    async (mode) => {
      const w = await workspace(mode);
      const answer = await issuer.cloud(w, ask(project, "both"));
      expect(answer.drives.map((d) => d.kind)).toEqual(["project"]);
      await expect(issuer.cloud(w, ask(w.projectId, "private"))).rejects.toMatchObject({ status: 403 });
    },
  );
  it("stops issuing private tickets after sharing the project even when the old disk remains private", async () => {
    const w = await workspace("legacy", me);
    await issuer.cloud(w, ask(mine, "private"));
    await pool.query("UPDATE cloud_projects SET level='organization',owner_user_id=NULL WHERE id=$1", [mine]);
    expect(await pending()).toBe(1);
    await expect(issuer.cloud(w, ask(mine, "private"))).rejects.toMatchObject({ status: 403 });
    expect((await issuer.cloud(w, ask(mine, "both"))).drives.map((d) => d.kind)).toEqual(["project"]);
  });
  it("signs the acting account for a personal worker and no account for a shared worker", async () => {
    for (const [w, account] of [
      [await workspace("legacy", me), me],
      [await workspace("active"), null],
    ] as const) {
      const result = await issuer.cloud(w, ask(w.projectId));
      expect(room.verify(publicKey, result.ticket, result.drives[0]!.id, Date.now())).toMatchObject({ account });
    }
  });
  it("never grants a private Drive to shared execution", async () => {
    await expect(issuer.cloud(await workspace("active"), ask(project, "private"))).rejects.toMatchObject({
      status: 403,
    });
  });
  it.each(["legacy", "active"])("revokes a private grant on sharing a %s workspace", async (mode) => {
    const w = await workspace(mode, me);
    await issuer.cloud(w, ask(w.projectId, "private"));
    await pool.query("UPDATE cloud_v2_workspaces SET execution_mode='active',private_owner_user_id=NULL WHERE id=$1", [
      w.id,
    ]);
    expect(await pending()).toBe(1);
  });
  it("keeps the project grant on a shared machine if the creator leaves", async () => {
    const w = await workspace("active");
    const first = await issuer.cloud(w, ask());
    await pool.query("DELETE FROM organization_members WHERE user_id=$1", [me]);
    expect(await pending()).toBe(0);
    expect((await issuer.cloud({ ...w, creatorUserId: null }, ask())).drives).toEqual(first.drives);
  });
  it.each([
    ["sign-out", "UPDATE auth_sessions SET status='revoked',revoked_at=now() WHERE user_id=$1", me],
    ["blocked account", "UPDATE users SET auth_status='suspended' WHERE id=$1", me],
    ["closing account", "UPDATE users SET auth_status='deletion_pending' WHERE id=$1", me],
    ["closing organization", "UPDATE organizations SET lifecycle_status='scheduled' WHERE id=$1", org],
    ["deleted organization", "UPDATE organizations SET deleted_at=now() WHERE id=$1", org],
  ])("queues both Drives on %s and refuses renewals", async (_, sql, id) => {
    await issuer.desktop(mac(), ask(project, "both"));
    await pool.query(sql, [id]);
    expect(await pending()).toBe(2);
    await expect(issuer.desktop(mac(), ask())).rejects.toMatchObject({ status: 403 });
  });
  it("does not issue to a member on Hold", async () => {
    // Lite ranks members by join time after the owner. The fourth person is on Hold.
    const fourth = randomUUID();
    await pool.query("INSERT INTO users(id,email) VALUES($1,$2)", [fourth, `${fourth}@example.test`]);
    await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member')", [org, fourth]);
    await pool.query(
      "INSERT INTO auth_sessions(provider_session_id,provider_sub,user_id,client_kind) VALUES($1,$1,$2,'desktop')",
      [fourth, fourth],
    );
    await expect(issuer.desktop(mac(fourth), ask())).rejects.toMatchObject({ status: 403 });
    await pool.query("DELETE FROM organization_members WHERE org_id=$1 AND user_id=$2", [org, me]);
    await expect(issuer.desktop(mac(fourth), ask())).resolves.toMatchObject({ drives: [expect.anything()] });
  });
  it("returns the allowed Drives and only the refused project ids", async () => {
    const gone = randomUUID();
    const result = await issuer.desktop(mac(), {
      projects: [...ask(gone).projects, ...ask().projects, ...ask(empty).projects],
    });
    expect(result.drives).toHaveLength(1);
    expect(result.refused).toEqual([gone, empty]);
  });
  it("replaces personal rules with shared rules on sharing a project", async () => {
    const first = await issuer.desktop(mac(), ask(mine));
    await pool.query("UPDATE cloud_projects SET level='organization',owner_user_id=NULL WHERE id=$1", [mine]);
    expect(await pending()).toBe(1);
    const again = await issuer.desktop(mac(), ask(mine));
    expect(room.verify(publicKey, again.ticket, first.drives[0]!.id, Date.now())?.organization).toBe(true);
  });
  it("does not rewrite Drive rows on renewal", async () => {
    await issuer.desktop(mac(), ask(project, "both"));
    const stamps = async () => (await pool.query("SELECT id,xmin FROM drives ORDER BY id")).rows;
    const before = await stamps();
    await issuer.desktop(mac(), ask(project, "both"));
    expect(await stamps()).toEqual(before);
  });
  it("keeps a Cloud boot on its own project and refuses a missing desktop proof", async () => {
    const w = await workspace();
    const result = await issuer.cloud(w, ask());
    expect(room.verify(publicKey, result.ticket, result.drives[0]!.id, Date.now())?.machine).toBe("cloud-" + w.id);
    expect(() => issuer.cloud(w, ask(mine))).toThrow();
    expect(() =>
      issuer.desktop(
        {
          ...mac(),
          authentication: { ...mac().authentication, sessionId: null },
        },
        ask(),
      ),
    ).toThrow();
  });
  it("ends only Cloud access when an organization switches Cloud off", async () => {
    const w = await workspace();
    await issuer.cloud(w, ask());
    await issuer.desktop(mac(), ask());
    const set = (change: string) =>
      withSystemTx(pool, (tx) => tx.query("UPDATE organizations SET " + change + " WHERE id=$1", [org]));
    await set("name='renamed'");
    await set("cloud_workspaces_allowed=true");
    expect(await pending()).toBe(0);
    await set("cloud_workspaces_allowed=false");
    const { rows } = await pool.query("SELECT workspace_id FROM drive_grants WHERE due_at<=clock_timestamp()");
    expect(rows).toEqual([{ workspace_id: w.id }]);
    expect((await pool.query("SELECT machine FROM drive_grants WHERE due_at IS NULL")).rows).toEqual([
      { machine: expect.stringMatching(/^desktop-/) },
    ]);
    await expect(issuer.cloud(w, ask())).rejects.toMatchObject({ status: 403 });
    await set("cloud_workspaces_allowed=true");
    await issuer.cloud(w, ask());
    expect((await pool.query("SELECT 1 FROM drive_grants WHERE due_at IS NULL")).rowCount).toBe(2);
  });
  it("retains project and private Drives in the bin for 30 days and queues every machine", async () => {
    await issuer.desktop(mac(), ask(project, "both"));
    await issuer.desktop(mac(admin), ask());
    await pool.query("DELETE FROM cloud_projects WHERE id=$1", [project]);
    expect(
      (
        await pool.query(
          "SELECT * FROM drives WHERE deleted_at IS NOT NULL AND purge_after=deleted_at+interval '30 days'",
        )
      ).rowCount,
    ).toBe(2);
    expect((await pool.query("SELECT * FROM drive_grants WHERE due_at IS NOT NULL")).rowCount).toBe(3);
  });

  it("revokes in a local room within five seconds after a lost delivery, preserving a later rejoin", async () => {
    const harness = await import(new URL("../../../drive-rooms/test/harness.ts", import.meta.url).href);
    const h = await harness.start();
    const config = {
      key: Buffer.from(harness.key.secretKey),
      origin: (await h.url()).replace(/\/$/, ""),
    };
    const tickets = new DriveTickets(pool, config);
    let tries = 0;
    const job = new DriveRemovals(pool, config, async (url, options) => {
      if (++tries === 1) throw Error("lost");
      return fetch(url, options);
    });
    try {
      const first = await tickets.desktop(mac(), ask());
      const drive = first.drives[0]!.id;
      const socket = await harness.connect(h, drive, "unused", {}, 0, undefined, first.ticket);
      const started = performance.now();
      await pool.query("DELETE FROM organization_members WHERE user_id=$1", [me]);
      job.notify();
      await pool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'member')", [org, me]);
      const second = await tickets.desktop(mac(), ask());
      await socket.closed;
      expect(performance.now() - started).toBeLessThan(5000);
      expect(tries).toBe(2);
      expect((await h.upgrade(drive, first.ticket)).status).toBe(403);
      const fresh = await harness.connect(h, drive, "unused", {}, 0, undefined, second.ticket);
      await job.stop();
      expect((await pool.query("SELECT * FROM drive_grants WHERE due_at IS NOT NULL")).rowCount).toBe(0);
      fresh.close();
    } finally {
      await job.stop();
      await h.close();
    }
  }, 12000);
});
