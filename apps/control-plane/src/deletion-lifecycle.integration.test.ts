import { randomBytes, randomUUID } from "node:crypto";

import { Hono } from "hono";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  ensureUser,
  resolveAuthenticatedUser,
  type AuthedUser,
} from "./auth.js";
import { HttpError } from "./authz.js";
import { withSystemTx } from "./db.js";
import type { CloudWorkspaceBackendConfig } from "./config.js";
import {
  createDeletionLifecycleRoutes,
  DeletionLifecycleProcessor,
} from "./deletion-lifecycle.js";
import { purgeRemoved } from "./remote-hosts/removed.js";
import { resetMigratedTestDatabase } from "./test-database.js";
import { sealGithubCredential } from "./cloud/github-credential-envelope.js";
import { createOpsRoutes } from "./ops.js";
import {
  MAX_ACCOUNT_WORKOS_ERASURE_SUBJECTS,
  workOSProviderSubjectHash,
  workOSProviderSubjectLockKey,
} from "./workos-provider-locks.js";

const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;

type DeletionResponse = {
  deletion: {
    id: string;
    recoveryCode: string;
    state: string;
    targetKind: "account" | "organization";
    targetId: string;
  };
};

d("account, organization, and operator deletion lifecycle", () => {
  let pool: pg.Pool;
  let actor: AuthedUser;
  let app: Hono;

  const signup = (name: string) => {
    const suffix = randomUUID().replaceAll("-", "");
    const now = Math.floor(Date.now() / 1_000);
    return ensureUser(pool, {
      provider: "workos",
      providerSubject: `user_${suffix}`,
      email: `${name.toLowerCase()}-${suffix}@example.test`,
      displayName: name,
      session: {
        id: `session_${suffix}`,
        clientKind: "web",
        authTime: now,
        tokenExpiresAt: now + 3_600,
      },
    });
  };

  const asActor = (user: AuthedUser) => {
    actor = user;
  };

  const request = (
    path: string,
    init?: { method?: string; body?: Record<string, unknown> },
  ) =>
    app.request(path, {
      method: init?.method ?? "GET",
      headers: init?.body ? { "content-type": "application/json" } : undefined,
      body: init?.body ? JSON.stringify(init.body) : undefined,
    });

  const createOrganization = async (
    owner: AuthedUser,
    name: string,
  ): Promise<string> => {
    const slug = `${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${randomUUID().slice(0, 8)}`;
    const organization = await pool.query<{ id: string }>(
      `INSERT INTO organizations (
         slug, name, created_by, is_personal, cloud_workspaces_allowed
       ) VALUES ($1, $2, $3, false, true)
       RETURNING id`,
      [slug, name, owner.id],
    );
    const organizationId = organization.rows[0]!.id;
    await pool.query(
      `INSERT INTO organization_members (org_id, user_id, role)
       VALUES ($1, $2, 'owner')`,
      [organizationId, owner.id],
    );
    const team = await pool.query<{ id: string }>(
      `INSERT INTO teams (org_id, slug, name, is_default, created_by)
       VALUES ($1, 'default', 'Default', true, $2)
       RETURNING id`,
      [organizationId, owner.id],
    );
    await pool.query(
      `INSERT INTO team_members (team_id, org_id, user_id, role)
       VALUES ($1, $2, $3, 'maintainer')`,
      [team.rows[0]!.id, organizationId, owner.id],
    );
    return organizationId;
  };

  const addOrganizationMember = async (
    organizationId: string,
    user: AuthedUser,
    role: "owner" | "admin" | "member",
  ): Promise<void> => {
    await pool.query(
      `INSERT INTO organization_members (org_id, user_id, role)
       VALUES ($1, $2, $3)`,
      [organizationId, user.id, role],
    );
    await pool.query(
      `INSERT INTO team_members (team_id, org_id, user_id, role)
       SELECT id, org_id, $2,
              CASE WHEN $3::organization_role IN ('owner', 'admin')
                   THEN 'maintainer'::team_role ELSE 'member'::team_role END
       FROM teams WHERE org_id = $1 AND is_default AND deleted_at IS NULL`,
      [organizationId, user.id, role],
    );
  };

  const defaultOrganizationOf = async (user: AuthedUser): Promise<string> => {
    const organization = await pool.query<{ id: string }>(
      `SELECT id FROM organizations WHERE created_by = $1 AND is_personal`,
      [user.id],
    );
    return organization.rows[0]!.id;
  };

  const scheduleAccount = async (user: AuthedUser) => {
    asActor(user);
    const response = await request("/v1/account/deletion", {
      method: "POST",
      body: { confirmation: "DELETE MY ACCOUNT" },
    });
    const body = (await response.json()) as DeletionResponse;
    return { response, body };
  };

  const makeDue = async (requestId: string) => {
    // Cases retain their rows in this schema. Mature retries from an earlier
    // case must not steal this case's tick(1) or private claim() calls.
    await pool.query(
      `UPDATE deletion_requests
       SET next_attempt_at = GREATEST(
             next_attempt_at,
             now() + interval '1 hour'
           )
       WHERE id <> $1
         AND state IN ('scheduled', 'purging', 'provider_deleting', 'failed')`,
      [requestId],
    );
    await pool.query(
      `UPDATE deletion_requests
       SET requested_at = requested_at - interval '31 days',
           purge_after = purge_after - interval '31 days',
           next_attempt_at = now()
       WHERE id = $1`,
      [requestId],
    );
  };

  const succeedPurgeCommand = async (requestId: string) => {
    const request = await pool.query<{ purge_command_id: string | null }>(
      `SELECT purge_command_id FROM deletion_requests WHERE id = $1`,
      [requestId],
    );
    const commandId = request.rows[0]!.purge_command_id;
    expect(commandId).not.toBeNull();
    await pool.query(
      `UPDATE workos_command_outbox
       SET state = 'succeeded', completed_at = now(), updated_at = now(),
           lease_owner = NULL, lease_expires_at = NULL
       WHERE id = $1 OR payload->>'deletionRequestId' = $2::text`,
      [commandId, requestId],
    );
    await pool.query(
      `UPDATE deletion_requests SET next_attempt_at = now() WHERE id = $1`,
      [requestId],
    );
  };

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url, max: 3 });
    await resetMigratedTestDatabase(pool);
    actor = await signup("Bootstrap");

    app = new Hono();
    app.use("*", async (c, next) => {
      c.set("user", actor);
      await next();
    });
    app.route("/", createDeletionLifecycleRoutes(pool));
    app.route("/", createOpsRoutes(pool, "alpha"));
    app.onError((error, c) => {
      if (error instanceof HttpError) {
        return c.json(
          { error: { code: error.code, message: error.message } },
          error.status,
        );
      }
      throw error;
    });
  });

  afterAll(async () => {
    await pool.end();
  });

  it("cascades a sole-member Pro organization and restores the exact account snapshot", async () => {
    const customer = await signup("ProOwner");
    const organizationId = await createOrganization(customer, "Solo Pro");
    const { response, body } = await scheduleAccount(customer);

    expect(response.status).toBe(202);
    expect(body.deletion).toMatchObject({
      state: "scheduled",
      targetKind: "account",
      targetId: customer.id,
    });
    const account = await pool.query<{
      auth_status: string;
      deletion_request_id: string;
    }>(`SELECT auth_status, deletion_request_id FROM users WHERE id = $1`, [
      customer.id,
    ]);
    expect(account.rows[0]).toEqual({
      auth_status: "deletion_pending",
      deletion_request_id: body.deletion.id,
    });
    const organization = await pool.query<{
      lifecycle_status: string;
      parent_request_id: string;
    }>(
      `SELECT o.lifecycle_status, r.parent_request_id
       FROM organizations o
       JOIN deletion_requests r ON r.id = o.deletion_request_id
       WHERE o.id = $1`,
      [organizationId],
    );
    expect(organization.rows[0]).toEqual({
      lifecycle_status: "scheduled",
      parent_request_id: body.deletion.id,
    });
    await expect(
      pool.query(
        `SELECT status FROM auth_sessions
         WHERE user_id = $1 AND status = 'active'`,
        [customer.id],
      ),
    ).resolves.toMatchObject({ rows: [] });

    asActor({ ...customer, accountStatus: "deletion_pending" });
    const restored = await request("/v1/account/deletion/restore", {
      method: "POST",
      body: { requestId: body.deletion.id },
    });
    expect(restored.status).toBe(200);
    await expect(restored.json()).resolves.toMatchObject({
      deletion: { id: body.deletion.id, state: "restored" },
    });
    await expect(
      pool.query(
        `SELECT auth_status, deletion_request_id FROM users WHERE id = $1`,
        [customer.id],
      ),
    ).resolves.toMatchObject({
      rows: [{ auth_status: "active", deletion_request_id: null }],
    });
    await expect(
      pool.query(
        `SELECT lifecycle_status, deletion_request_id
         FROM organizations WHERE id = $1`,
        [organizationId],
      ),
    ).resolves.toMatchObject({
      rows: [{ lifecycle_status: "active", deletion_request_id: null }],
    });
  });

  it("requires ownership transfer but leaves a shared Business organization active", async () => {
    const departingOwner = await signup("BusinessOwner");
    const secondOwner = await signup("BusinessSuccessor");
    const organizationId = await createOrganization(
      departingOwner,
      "Shared Business",
    );
    await addOrganizationMember(organizationId, secondOwner, "member");

    const blocked = await scheduleAccount(departingOwner);
    expect(blocked.response.status).toBe(409);
    expect(blocked.body).toMatchObject({
      error: { code: "ownership_transfer_required" },
    });

    await pool.query(
      `UPDATE organization_members SET role = 'owner'
       WHERE org_id = $1 AND user_id = $2`,
      [organizationId, secondOwner.id],
    );
    const scheduled = await scheduleAccount(departingOwner);
    expect(scheduled.response.status).toBe(202);
    await expect(
      pool.query(
        `SELECT lifecycle_status, deletion_request_id
         FROM organizations WHERE id = $1`,
        [organizationId],
      ),
    ).resolves.toMatchObject({
      rows: [{ lifecycle_status: "active", deletion_request_id: null }],
    });
    await expect(
      pool.query(
        `SELECT role FROM organization_members
         WHERE org_id = $1 AND user_id = $2`,
        [organizationId, secondOwner.id],
      ),
    ).resolves.toMatchObject({ rows: [{ role: "owner" }] });

    asActor({ ...departingOwner, accountStatus: "deletion_pending" });
    const restored = await request("/v1/account/deletion/restore", {
      method: "POST",
      body: { requestId: scheduled.body.deletion.id },
    });
    expect(restored.status).toBe(200);
  });

  it("treats a default organization with other members like a shared organization", async () => {
    const creator = await signup("DefaultCreator");
    const colleague = await signup("DefaultColleague");
    const defaultOrganizationId = await defaultOrganizationOf(creator);
    await addOrganizationMember(defaultOrganizationId, colleague, "member");

    const blocked = await scheduleAccount(creator);
    expect(blocked.response.status).toBe(409);
    expect(blocked.body).toMatchObject({
      error: { code: "ownership_transfer_required" },
    });
    await expect(
      pool.query(`SELECT auth_status FROM users WHERE id = $1`, [creator.id]),
    ).resolves.toMatchObject({ rows: [{ auth_status: "active" }] });

    await pool.query(
      `UPDATE organization_members SET role = 'owner'
       WHERE org_id = $1 AND user_id = $2`,
      [defaultOrganizationId, colleague.id],
    );
    const scheduled = await scheduleAccount(creator);
    expect(scheduled.response.status).toBe(202);
    const requestId = scheduled.body.deletion.id;
    await expect(
      pool.query(
        `SELECT lifecycle_status, deletion_request_id
         FROM organizations WHERE id = $1`,
        [defaultOrganizationId],
      ),
    ).resolves.toMatchObject({
      rows: [{ lifecycle_status: "active", deletion_request_id: null }],
    });

    await pool.query(
      `UPDATE workos_command_outbox
       SET state = 'succeeded', completed_at = now(), updated_at = now()
       WHERE user_id = $1 AND operation = 'sessions.revoke_all'
         AND state = 'queued'`,
      [creator.id],
    );
    await makeDue(requestId);
    const processor = new DeletionLifecycleProcessor(pool, {
      workerId: "test-default-organization-retained",
      logger: { warn: () => undefined, error: () => undefined },
    });
    expect(await processor.tick(1)).toBe(1);
    await succeedPurgeCommand(requestId);
    expect(await processor.tick(1)).toBe(1);
    await expect(
      pool.query(`SELECT state FROM deletion_requests WHERE id = $1`, [
        requestId,
      ]),
    ).resolves.toMatchObject({ rows: [{ state: "purged" }] });

    await expect(
      pool.query(
        `SELECT user_id, role FROM organization_members
         WHERE org_id = $1 ORDER BY user_id`,
        [defaultOrganizationId],
      ),
    ).resolves.toMatchObject({
      rows: [{ user_id: colleague.id, role: "owner" }],
    });
    await expect(
      pool.query(
        `SELECT metadata->>'organizationId' AS organization_id
         FROM deletion_request_events
         WHERE deletion_request_id = $1
           AND action = 'purge.default_organization_retained'`,
        [requestId],
      ),
    ).resolves.toMatchObject({
      rows: [{ organization_id: defaultOrganizationId }],
    });
  });

  it("lets the last member's purge delete a default organization retained after its creator's purge", async () => {
    const creator = await signup("RetainedCreator");
    const heir = await signup("RetainedHeir");
    const visitor = await signup("RetainedVisitor");
    const defaultOrganizationId = await defaultOrganizationOf(creator);
    const heirDefaultOrganizationId = await defaultOrganizationOf(heir);
    await addOrganizationMember(defaultOrganizationId, heir, "owner");
    const processor = new DeletionLifecycleProcessor(pool, {
      workerId: "test-default-organization-retained-then-deleted",
      logger: { warn: () => undefined, error: () => undefined },
    });
    const purgeAccount = async (user: AuthedUser) => {
      const scheduled = await scheduleAccount(user);
      expect(scheduled.response.status).toBe(202);
      const requestId = scheduled.body.deletion.id;
      await pool.query(
        `UPDATE workos_command_outbox
         SET state = 'succeeded', completed_at = now(), updated_at = now()
         WHERE user_id = $1 AND operation = 'sessions.revoke_all'
           AND state = 'queued'`,
        [user.id],
      );
      await makeDue(requestId);
      expect(await processor.tick(1)).toBe(1);
      await succeedPurgeCommand(requestId);
      expect(await processor.tick(1)).toBe(1);
      await expect(
        pool.query(`SELECT state FROM deletion_requests WHERE id = $1`, [
          requestId,
        ]),
      ).resolves.toMatchObject({ rows: [{ state: "purged" }] });
      return requestId;
    };

    const creatorRequestId = await purgeAccount(creator);
    await expect(
      pool.query(
        `SELECT count(*)::integer AS count
         FROM deletion_request_events
         WHERE deletion_request_id = $1
           AND action = 'purge.default_organization_retained'`,
        [creatorRequestId],
      ),
    ).resolves.toMatchObject({ rows: [{ count: 1 }] });

    // As the retained organization's only owner with another member, the
    // heir must still hand it over first.
    await addOrganizationMember(defaultOrganizationId, visitor, "member");
    const blocked = await scheduleAccount(heir);
    expect(blocked.response.status).toBe(409);
    expect(blocked.body).toMatchObject({
      error: { code: "ownership_transfer_required" },
    });
    await pool.query(
      `DELETE FROM team_members WHERE org_id = $1 AND user_id = $2`,
      [defaultOrganizationId, visitor.id],
    );
    await pool.query(
      `DELETE FROM organization_members WHERE org_id = $1 AND user_id = $2`,
      [defaultOrganizationId, visitor.id],
    );

    // As its only member, the heir is not blocked, and the heir's purge
    // settles the organization its creator left behind.
    await pool.query("INSERT INTO drives(id,org_id,kind) VALUES($1,$1,'bot')", [defaultOrganizationId]);
    const heirRequestId = await purgeAccount(heir);
    expect((await pool.query(
      "SELECT step FROM drive_emptyings WHERE org_id=$1 AND drive_id=$1", [defaultOrganizationId],
    )).rows).toEqual([{ step: "close" }]);
    await expect(
      pool.query(
        `SELECT id FROM organizations WHERE id = ANY($1::uuid[])`,
        [[defaultOrganizationId, heirDefaultOrganizationId]],
      ),
    ).resolves.toMatchObject({ rows: [] });
    await expect(
      pool.query(
        `SELECT count(*)::integer AS count
         FROM deletion_request_events
         WHERE deletion_request_id = $1
           AND action = 'purge.default_organization_retained'`,
        [heirRequestId],
      ),
    ).resolves.toMatchObject({ rows: [{ count: 0 }] });
  });

  it("still refuses to schedule a default organization on its own", async () => {
    const creator = await signup("DefaultPermanent");
    const colleague = await signup("DefaultPermanentColleague");
    const defaultOrganizationId = await defaultOrganizationOf(creator);
    await addOrganizationMember(defaultOrganizationId, colleague, "owner");
    asActor(creator);
    const response = await request(
      `/v1/organizations/${defaultOrganizationId}`,
      { method: "DELETE", body: { confirmation: "DefaultPermanent" } },
    );
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "personal_organization" },
    });
  });

  it("lists an owner's recoverable organizations by name, and only to owners", async () => {
    const owner = await signup("RecoverableOwner");
    const member = await signup("RecoverableMember");
    const organizationId = await createOrganization(owner, "Northwind");
    await addOrganizationMember(organizationId, member, "member");

    asActor(owner);
    const scheduled = await request(`/v1/organizations/${organizationId}`, {
      method: "DELETE",
      body: { confirmation: "Northwind" },
    });
    expect(scheduled.status).toBe(202);
    const { deletion } = (await scheduled.json()) as DeletionResponse;

    const listed = await request("/v1/deletions");
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as {
      deletions: Array<Record<string, unknown>>;
    };
    expect(body.deletions).toContainEqual(
      expect.objectContaining({
        id: deletion.id,
        recoveryCode: deletion.recoveryCode,
        targetKind: "organization",
        targetId: organizationId,
        targetName: "Northwind",
      }),
    );

    asActor(member);
    const hidden = (await (await request("/v1/deletions")).json()) as {
      deletions: Array<{ id: string }>;
    };
    expect(hidden.deletions.map((item) => item.id)).not.toContain(deletion.id);
  });

  async function previousCloudUse(org: string, user: string) {
    const workspace = randomUUID();
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
      VALUES($1,$2,$3,'Usage','example/project','topic','main','running')`, [workspace, org, user]);
    await pool.query("UPDATE cloud_v2_workspaces SET machine_person_activity_at=now(),state='deleting' WHERE id=$1", [workspace]);
    await pool.query("DELETE FROM cloud_v2_workspaces WHERE id=$1", [workspace]);
    expect((await pool.query("SELECT user_id FROM cloud_awake_periods WHERE workspace_id=$1", [workspace])).rows).toEqual([{ user_id: user }]);
    expect((await pool.query("SELECT 1 FROM cloud_first_uses WHERE workspace_id=$1", [workspace])).rowCount).toBe(1);
    return workspace;
  }

  it("waits for WorkOS user deletion before final account erasure and completion notification", async () => {
    const customer = await signup("AccountPurge");
    const retainedOrg = await defaultOrganizationOf(await signup("Retained"));
    const previous = await previousCloudUse(retainedOrg, customer.id);
    const operator = await pool.connect();
    try {
      await operator.query("BEGIN");
      await operator.query("SELECT set_config('app.user_id',$1,true),set_config('app.organization_plan_reason','Test assignment',true)", [customer.id]);
      await operator.query("INSERT INTO organization_plans(org_id,plan) VALUES($1,'lite')", [retainedOrg]);
      await operator.query("COMMIT");
    } finally {
      operator.release(true);
    }
    const defaultOrganizationId = await defaultOrganizationOf(customer);
    const installationId = randomUUID();
    await pool.query(`INSERT INTO ios_push_installations(user_id,installation_id,provider,provider_session_id,bundle_id,
      apns_environment,app_version,device_box,device_mac,destination_tags) VALUES($1,$2,'workos',$3,'build.zeros.ios.alpha','sandbox','1.0.0','{}',$4,ARRAY[$5::bytea])`,
    [customer.id, installationId, randomUUID(), randomBytes(32), randomBytes(32)]);
    await pool.query(`INSERT INTO ios_push_activities(user_id,installation_id,activity_id,apns_environment,token_box,token_mac)
      VALUES($1,$2,'fixture','sandbox','{}',$3)`, [customer.id, installationId, randomBytes(32)]);
    const originalEmail = customer.email;
    const scheduled = await scheduleAccount(customer);
    expect(scheduled.response.status).toBe(202);
    const requestId = scheduled.body.deletion.id;
    const candidateSubject = `user_account_purge_candidate_${randomUUID().replaceAll("-", "")}`;
    const candidateCredentialHash = randomBytes(32);
    await pool.query(
      `INSERT INTO workos_browser_sessions (
         credential_hash, kind, sealed_session, provider_session_id,
         provider_sub, email, display_name, access_token_expires_at,
         expires_at, revision
       ) VALUES ($1, 'session', 'sealed-candidate', $2, $3, $4, $5,
                 now() + interval '1 hour', now() + interval '7 days', 1)`,
      [
        candidateCredentialHash,
        `session_account_purge_candidate_${randomUUID().replaceAll("-", "")}`,
        candidateSubject,
        originalEmail,
        "Account Purge Candidate",
      ],
    );
    const detachedSessionId = `session_detached_${randomUUID().replaceAll("-", "")}`;
    await pool.query(
      `INSERT INTO auth_sessions (
         provider_session_id, provider_sub, user_id, client_kind, status,
         revoked_at, revocation_reason
       ) VALUES ($1, $2, NULL, 'unknown', 'revoked', now(),
                 'workos_session_revoked')`,
      [detachedSessionId, customer.identity.subject],
    );
    const invitationEventId = `event_invitation_${randomUUID().replaceAll("-", "")}`;
    const controlInvitationEventId = `event_invitation_${randomUUID().replaceAll("-", "")}`;
    await pool.query(
      `INSERT INTO workos_event_inbox (
         event_id, event_type, event_created_at, source, object_id,
         workos_organization_id, data, state, attempt_count, processed_at
       ) VALUES
         ($1, 'invitation.revoked', now(), 'webhook', $2, $3,
          jsonb_build_object('id', $2::text, 'email', $4::text),
          'ignored', 1, now()),
         ($5, 'invitation.revoked', now(), 'webhook', $6, $3,
          jsonb_build_object('id', $6::text, 'email', $7::text),
          'ignored', 1, now())`,
      [
        invitationEventId,
        `invitation_${randomUUID().replaceAll("-", "")}`,
        `org_${randomUUID().replaceAll("-", "")}`,
        originalEmail,
        controlInvitationEventId,
        `invitation_${randomUUID().replaceAll("-", "")}`,
        `retained-${randomUUID()}@example.test`,
      ],
    );
    const unlinkedIdentityEventId = `event_identity_${randomUUID().replaceAll("-", "")}`;
    await pool.query(
      `INSERT INTO identity_provider_events (
         event_id, event_type, event_created_at, provider_sub, email,
         email_verified, status, processed_at
       ) VALUES ($1, 'user.updated', now(), $2, $3, true,
                 'unlinked', now())`,
      [
        unlinkedIdentityEventId,
        `user_unlinked_${randomUUID().replaceAll("-", "")}`,
        originalEmail,
      ],
    );
    const historicalCommand = await pool.query<{ id: string }>(
      `INSERT INTO workos_command_outbox (
         operation, idempotency_key, aggregate_key, ordering_key,
         aggregate_revision, provider_object_id, payload, state, completed_at
       ) VALUES (
         'session.revoke', $1, $2, $2, 1, $3,
         jsonb_build_object(
           'sessionId', 'session_historical',
           'workosUserId', $3::text,
           'email', $4::text
         ),
         'succeeded', now()
       )
       RETURNING id`,
      [
        `privacy-account-${randomUUID()}`,
        `privacy-account:${customer.id}`,
        customer.identity.subject,
        originalEmail,
      ],
    );
    await pool.query(
      `UPDATE workos_command_outbox
       SET state = 'succeeded', completed_at = now(), updated_at = now()
       WHERE user_id = $1 AND operation = 'sessions.revoke_all'
         AND state = 'queued'`,
      [customer.id],
    );
    await makeDue(requestId);

    const processor = new DeletionLifecycleProcessor(pool, {
      workerId: "test-account-purge",
      logger: { warn: () => undefined, error: () => undefined },
    });
    expect(await processor.tick(1)).toBe(1);
    await expect(
      pool.query(`SELECT state FROM deletion_requests WHERE id = $1`, [
        requestId,
      ]),
    ).resolves.toMatchObject({ rows: [{ state: "provider_deleting" }] });
    await expect(
      pool.query(
        `SELECT metadata->'workosSubjectHashes'->>0 AS subject_hash
         FROM deletion_request_events
         WHERE deletion_request_id = $1
           AND action = 'purge.provider_erasure_fenced'
         ORDER BY subject_hash`,
        [requestId],
      ),
    ).resolves.toMatchObject({
      rows: [
        workOSProviderSubjectHash({ kind: "user", id: candidateSubject }),
        workOSProviderSubjectHash({
          kind: "user",
          id: customer.identity.subject,
        }),
      ]
        .sort()
        .map((subject_hash) => ({ subject_hash })),
    });
    await expect(
      pool.query(
        `SELECT operation, provider_object_id, state,
                payload->>'workosUserId' AS workos_user_id,
                payload->>'deletionRequestId' AS deletion_request_id
         FROM workos_command_outbox
         WHERE operation = 'user.delete' AND user_id = $1
           AND payload->>'deletionRequestId' = $2::text
         ORDER BY workos_user_id`,
        [customer.id, requestId],
      ),
    ).resolves.toMatchObject({
      rows: [customer.identity.subject, candidateSubject]
        .sort()
        .map((workos_user_id) => ({
          operation: "user.delete",
          state: "queued",
          workos_user_id,
          provider_object_id: workos_user_id,
          deletion_request_id: requestId,
        })),
    });

    await succeedPurgeCommand(requestId);
    expect(await processor.tick(1)).toBe(1);
    await expect(
      pool.query(`SELECT state FROM deletion_requests WHERE id = $1`, [
        requestId,
      ]),
    ).resolves.toMatchObject({ rows: [{ state: "purged" }] });
    await expect(
      pool.query(
        `SELECT auth_status, email::text, display_name
         FROM users WHERE id = $1`,
        [customer.id],
      ),
    ).resolves.toMatchObject({
      rows: [
        {
          auth_status: "deleted",
          email: expect.stringMatching(/^deleted\+[a-f0-9]+@deleted\.invalid$/),
          display_name: null,
        },
      ],
    });
    await expect(
      pool.query(`SELECT 1 FROM organizations WHERE id = $1`, [
        defaultOrganizationId,
      ]),
    ).resolves.toMatchObject({ rows: [] });
    expect((await pool.query("SELECT org_id,user_id FROM cloud_awake_periods WHERE workspace_id=$1", [previous])).rows)
      .toEqual([{ org_id: retainedOrg, user_id: null }]);
    expect((await pool.query("SELECT actor_user_id,next_plan FROM organization_plan_changes WHERE org_id=$1", [retainedOrg])).rows)
      .toEqual([{ actor_user_id: null, next_plan: "lite" }]);
    await expect(pool.query(`SELECT 1 FROM ios_push_installations WHERE user_id=$1
      UNION ALL SELECT 1 FROM ios_push_activities WHERE user_id=$1`, [customer.id])).resolves.toMatchObject({ rows: [] });
    await expect(
      pool.query(`SELECT 1 FROM user_identities WHERE user_id = $1`, [
        customer.id,
      ]),
    ).resolves.toMatchObject({ rows: [] });
    await expect(
      pool.query(`SELECT 1 FROM workos_command_outbox WHERE id = $1`, [
        historicalCommand.rows[0]!.id,
      ]),
    ).resolves.toMatchObject({ rows: [] });
    await expect(
      pool.query(`SELECT 1 FROM auth_sessions WHERE provider_session_id = $1`, [
        detachedSessionId,
      ]),
    ).resolves.toMatchObject({ rows: [] });
    await expect(
      pool.query(
        `SELECT 1 FROM workos_browser_sessions WHERE credential_hash = $1`,
        [candidateCredentialHash],
      ),
    ).resolves.toMatchObject({ rows: [] });
    await expect(
      pool.query(
        `SELECT event_id FROM workos_event_inbox
         WHERE event_id = ANY($1::text[]) ORDER BY event_id`,
        [[invitationEventId, controlInvitationEventId]],
      ),
    ).resolves.toMatchObject({
      rows: [{ event_id: controlInvitationEventId }],
    });
    await expect(
      pool.query(`SELECT 1 FROM identity_provider_events WHERE event_id = $1`, [
        unlinkedIdentityEventId,
      ]),
    ).resolves.toMatchObject({ rows: [] });
    await expect(
      pool.query(
        `SELECT count(*)::integer AS count
         FROM workos_command_outbox command
         WHERE position($1::text in command.aggregate_key) > 0
            OR position($1::text in command.ordering_key) > 0
            OR command.provider_object_id = $2
            OR command.payload::text LIKE '%' || $2 || '%'
            OR command.payload::text LIKE '%' || $3 || '%'`,
        [customer.id, customer.identity.subject, originalEmail],
      ),
    ).resolves.toMatchObject({ rows: [{ count: 0 }] });
    await expect(
      pool.query(
        `SELECT destination_email::text, user_id
         FROM security_notification_outbox
         WHERE template = 'account_deletion_completed'
           AND destination_email = $1`,
        [originalEmail],
      ),
    ).resolves.toMatchObject({
      rows: [{ destination_email: originalEmail, user_id: null }],
    });

    const replaySessionId = customer.authentication.sessionId;
    if (!replaySessionId) throw new Error("WorkOS signup session is missing");
    const now = Math.floor(Date.now() / 1_000);
    await expect(
      resolveAuthenticatedUser(pool, {
        provider: "workos",
        providerSubject: customer.identity.subject,
        email: originalEmail,
        displayName: "AccountPurge",
        session: {
          id: replaySessionId,
          clientKind: "web",
          authTime: now,
          tokenExpiresAt: now + 3_600,
        },
      }),
    ).rejects.toMatchObject({ status: 401, code: "account_deleted" });
    await expect(
      pool.query(
        `SELECT
           (SELECT count(*)::integer FROM user_identities
            WHERE provider = 'workos' AND provider_sub = $1) AS identities,
           (SELECT count(*)::integer FROM auth_sessions
            WHERE provider = 'workos' AND provider_session_id = $2) AS sessions,
           (SELECT count(*)::integer FROM organizations o
            JOIN users u ON u.id = o.created_by
            WHERE u.email = $3 AND o.is_personal) AS personal_organizations`,
        [customer.identity.subject, replaySessionId, originalEmail],
      ),
    ).resolves.toMatchObject({
      rows: [{ identities: 0, sessions: 0, personal_organizations: 0 }],
    });
  });

  it("waits for an in-flight WorkOS user mutation and drains queued account commands before deletion", async () => {
    const customer = await signup("AccountProviderRace");
    const scheduled = await scheduleAccount(customer);
    expect(scheduled.response.status).toBe(202);
    const requestId = scheduled.body.deletion.id;
    const session = await pool.query<{ provider_session_id: string }>(
      `INSERT INTO auth_sessions (
         provider_session_id, provider_sub, user_id, client_kind, status,
         revoked_at, revocation_reason
       ) VALUES ($1, $2, $3, 'web', 'revoked', now(),
                 'account_deletion_scheduled')
       RETURNING provider_session_id`,
      [
        `session_scope_${randomUUID().replaceAll("-", "")}`,
        customer.identity.subject,
        customer.id,
      ],
    );
    const sessionOnlyCommand = await pool.query<{ id: string }>(
      `INSERT INTO workos_command_outbox (
         operation, idempotency_key, aggregate_key, ordering_key,
         aggregate_revision, payload
       ) VALUES (
         'session.revoke', $1, $2, $2, 1,
         jsonb_build_object('sessionId', $3::text)
       ) RETURNING id`,
      [
        `account-session-only-${randomUUID()}`,
        `unlinked-session:${randomUUID()}`,
        session.rows[0]!.provider_session_id,
      ],
    );
    await pool.query(
      `UPDATE workos_command_outbox
       SET state = 'succeeded', completed_at = now(), updated_at = now()
       WHERE user_id = $1 AND operation = 'sessions.revoke_all'
         AND state = 'queued'`,
      [customer.id],
    );
    await makeDue(requestId);

    const providerConnection = await pool.connect();
    await providerConnection.query(
      `SELECT pg_advisory_lock(
         hashtextextended('workos-provider-user:' || $1::text, 0)
       )`,
      [customer.id],
    );
    const processor = new DeletionLifecycleProcessor(pool, {
      workerId: "account-provider-race-purge-worker",
      logger: { warn: () => undefined, error: () => undefined },
    });
    let settled = false;
    const processing = processor.tick(1).finally(() => {
      settled = true;
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(settled).toBe(false);
    } finally {
      await providerConnection.query(
        `SELECT pg_advisory_unlock(
           hashtextextended('workos-provider-user:' || $1::text, 0)
         )`,
        [customer.id],
      );
      providerConnection.release();
    }
    await expect(processing).resolves.toBe(1);
    await expect(
      pool.query(
        `SELECT state, purge_command_id, lease_owner
         FROM deletion_requests WHERE id = $1`,
        [requestId],
      ),
    ).resolves.toMatchObject({
      rows: [{ state: "purging", purge_command_id: null, lease_owner: null }],
    });
    await expect(
      pool.query(
        `SELECT operation, state FROM workos_command_outbox WHERE id = $1`,
        [sessionOnlyCommand.rows[0]!.id],
      ),
    ).resolves.toMatchObject({
      rows: [{ operation: "session.revoke", state: "queued" }],
    });
  });

  it("serializes account purge with an authenticated WorkOS subject", async () => {
    const customer = await signup("AccountAuthenticationRace");
    const scheduled = await scheduleAccount(customer);
    expect(scheduled.response.status).toBe(202);
    const requestId = scheduled.body.deletion.id;
    await pool.query(
      `UPDATE workos_command_outbox
       SET state = 'succeeded', completed_at = now(), updated_at = now()
       WHERE user_id = $1 AND operation = 'sessions.revoke_all'
         AND state = 'queued'`,
      [customer.id],
    );
    await makeDue(requestId);

    const subjectLockKey = workOSProviderSubjectLockKey({
      kind: "user",
      id: customer.identity.subject,
    });
    const authenticationConnection = await pool.connect();
    await authenticationConnection.query(
      `SELECT pg_advisory_lock(hashtextextended($1::text, 0))`,
      [subjectLockKey],
    );
    const processor = new DeletionLifecycleProcessor(pool, {
      workerId: "account-authentication-race-purge-worker",
      logger: { warn: () => undefined, error: () => undefined },
    });
    let settled = false;
    const processing = processor.tick(1).finally(() => {
      settled = true;
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(settled).toBe(false);
    } finally {
      await authenticationConnection.query(
        `SELECT pg_advisory_unlock(hashtextextended($1::text, 0))`,
        [subjectLockKey],
      );
      authenticationConnection.release();
    }

    await expect(processing).resolves.toBe(1);
    await expect(
      pool.query(
        `SELECT request.state, event.metadata
         FROM deletion_requests request
         JOIN deletion_request_events event
           ON event.deletion_request_id = request.id
          AND event.action = 'purge.provider_erasure_fenced'
         WHERE request.id = $1`,
        [requestId],
      ),
    ).resolves.toMatchObject({
      rows: [
        {
          state: "provider_deleting",
          metadata: {
            provider: "workos",
            workosSubjectHashes: [
              workOSProviderSubjectHash({
                kind: "user",
                id: customer.identity.subject,
              }),
            ],
          },
        },
      ],
    });
  });

  it("defers provider-lock contention without spending a purge attempt", async () => {
    const customer = await signup("AccountPurgeLockContention");
    const scheduled = await scheduleAccount(customer);
    expect(scheduled.response.status).toBe(202);
    const requestId = scheduled.body.deletion.id;
    await pool.query(
      `UPDATE workos_command_outbox
       SET state = 'succeeded', completed_at = now(), updated_at = now()
       WHERE user_id = $1 AND operation = 'sessions.revoke_all'
         AND state = 'queued'`,
      [customer.id],
    );
    await makeDue(requestId);

    const subjectLockKey = workOSProviderSubjectLockKey({
      kind: "user",
      id: customer.identity.subject,
    });
    const blocker = await pool.connect();
    await blocker.query(
      `SELECT pg_advisory_lock(hashtextextended($1::text, 0))`,
      [subjectLockKey],
    );
    const processing = new DeletionLifecycleProcessor(pool, {
      workerId: "account-purge-lock-contender",
      providerLockTimeoutMs: 25,
      logger: { warn: () => undefined, error: () => undefined },
    }).tick(1);
    try {
      // Pool/claim work can delay lock acquisition beyond any fixed sleep.
      // Keep contention in place until the attempt has actually deferred.
      await expect(processing).resolves.toBe(1);
    } finally {
      try {
        await blocker.query(
          `SELECT pg_advisory_unlock(hashtextextended($1::text, 0))`,
          [subjectLockKey],
        );
      } finally {
        blocker.release();
      }
    }

    await expect(
      pool.query(
        `SELECT state, attempt_count, lease_owner, lease_expires_at,
                last_error_code
         FROM deletion_requests WHERE id = $1`,
        [requestId],
      ),
    ).resolves.toMatchObject({
      rows: [
        {
          state: "purging",
          attempt_count: 0,
          lease_owner: null,
          lease_expires_at: null,
          last_error_code: "workos_provider_lock_timeout",
        },
      ],
    });
  });

  it("erases the account's cloud GitHub credentials in every organization and retires them only after commit", async () => {
    const customer = await signup("GithubPurge");
    const owner = await signup("GithubPurgeOwner");
    const organizationId = await createOrganization(owner, "GitHub Purge Team");
    await addOrganizationMember(organizationId, customer, "member");
    const personal = (await pool.query<{ id: string }>(
      "SELECT id FROM organizations WHERE created_by=$1 AND is_personal", [customer.id])).rows[0]!.id;
    const keys = { currentKeyVersion: 1, keys: { 1: Buffer.alloc(32, 9).toString("base64url") } };
    const seeded: string[] = [];
    const seed = async (orgId: string, method: "github-app" | "pat") => {
      const id = randomUUID(), generation = randomUUID();
      const material = method === "pat"
        ? { method, accessToken: "synthetic-purge-pat", expiresAt: null }
        : { method, accessToken: `synthetic-purge-${orgId}`, refreshToken: "synthetic-purge-refresh",
          expiresAt: Date.now() + 3_600_000, refreshExpiresAt: Date.now() + 86_400_000 };
      const sealed = sealGithubCredential(material, { id, organizationId: orgId, userId: customer.id, method, generation, version: 1, keyVersion: 1 }, keys);
      await pool.query(`INSERT INTO cloud_github_selections(org_id,owner_user_id,selected_method) VALUES($1,$2,$3)
        ON CONFLICT(org_id,owner_user_id) DO NOTHING`, [orgId, customer.id, method]);
      await pool.query(`INSERT INTO cloud_github_credentials(id,org_id,owner_user_id,method,generation,github_user_id,github_login,
        key_version,nonce,ciphertext,auth_tag) VALUES($1,$2,$3,$4,$5,'77','purged',1,$6,$7,$8)`,
      [id, orgId, customer.id, method, generation, sealed.nonce, sealed.ciphertext, sealed.authTag]);
      seeded.push(id);
    };
    await seed(personal, "github-app");
    await seed(organizationId, "github-app");
    await seed(organizationId, "pat");
    const scheduled = await scheduleAccount(customer);
    expect(scheduled.response.status).toBe(202);
    const requestId = scheduled.body.deletion.id;
    await pool.query(`UPDATE workos_command_outbox SET state = 'succeeded', completed_at = now(), updated_at = now()
      WHERE user_id = $1 AND operation = 'sessions.revoke_all' AND state = 'queued'`, [customer.id]);
    await makeDue(requestId);
    const remaining = async () => (await pool.query(
      "SELECT 1 FROM cloud_github_credentials WHERE owner_user_id=$1 UNION ALL SELECT 1 FROM cloud_github_selections WHERE owner_user_id=$1",
      [customer.id])).rowCount;
    const retired: { ids: string[]; remainingThen: number | null }[] = [];
    const processor = new DeletionLifecycleProcessor(pool, {
      workerId: "test-github-purge",
      logger: { warn: () => undefined, error: () => undefined },
      retireGithubCredentials: async (rows) => {
        retired.push({ ids: rows.map((row) => row.id).sort(), remainingThen: await remaining() });
        throw new Error("GitHub is unreachable");
      },
    });
    expect(await processor.tick(1)).toBe(1);
    expect(retired).toEqual([]);
    await succeedPurgeCommand(requestId);
    expect(await processor.tick(1)).toBe(1);
    await expect(pool.query(`SELECT state FROM deletion_requests WHERE id = $1`, [requestId]))
      .resolves.toMatchObject({ rows: [{ state: "purged" }] });
    expect(await remaining()).toBe(0);
    expect(retired).toEqual([{ ids: seeded.sort(), remainingThen: 0 }]);
  });

  it("erases what is kept about the account's computers, its own and an organization's", async () => {
    const customer = await signup("ComputersPurge"), owner = await signup("ComputersPurgeOwner");
    const organizationId = await createOrganization(owner, "Computers Purge Team");
    await addOrganizationMember(organizationId, customer, "member");
    const own = randomUUID(), shared = randomUUID(), workspace = randomUUID(), key = () => randomBytes(32).toString("base64url");
    const computer = `INSERT INTO remote_machines(id,org_id,owner_user_id,host_id,profile_id,host_key,name,offline_history,max_age_ms)
      VALUES($1,$2,$3,gen_random_uuid(),gen_random_uuid(),$4,$5,'allowed',$6)`;
    await pool.query(computer, [own, null, customer.id, key(), "My laptop", null]);
    await pool.query(computer, [shared, organizationId, null, key(), "Build server", 900_000]);
    for (const [id, org] of [[own, null], [shared, organizationId]]) {
      await pool.query("INSERT INTO remote_machine_people(machine_id,user_id,org_id) VALUES($1,$2,$3)", [id, customer.id, org]);
      await pool.query("INSERT INTO remote_machine_devices(machine_id,user_id,device_key) VALUES($1,$2,$3)", [id, customer.id, key()]);
    }
    await pool.query("INSERT INTO remote_machine_people(machine_id,user_id,org_id) VALUES($1,$2,$3)", [shared, owner.id, organizationId]);
    await pool.query("INSERT INTO remote_machine_wishes(id,machine_id,user_id,device_key) VALUES($1,$2,$3,$4)", [key(), own, customer.id, key()]);
    await pool.query(`INSERT INTO remote_usage_months(user_id,period_start,period_end,messages,bytes)
      VALUES($1,now(),now()+interval '1 month',3,4)`, [customer.id]);
    await pool.query("INSERT INTO remote_github_off(user_id) VALUES($1)", [customer.id]);
    for (const user of [customer, owner]) await pool.query("INSERT INTO cloud_api_keys(org_id,owner_user_id,name,prefix,token_hash) VALUES($1,$2,'My script','zk_abcd',$3)", [organizationId, user.id, randomBytes(32)]);
    await pool.query(`INSERT INTO cloud_v2_workspaces(id,org_id,creator_user_id,name,repository,branch,base_branch,state)
      VALUES($1,$2,$3,'Shared','acme/example','topic','main','stopped')`, [workspace, organizationId, owner.id]);
    const handover = `INSERT INTO agent_handovers(id,user_id,workspace_id,chat_id,machine_id,input_sha256,document,deadline)
      VALUES(gen_random_uuid(),$1,$2,'chat',$3,sha256('x'),'{}',clock_timestamp()+interval '30 minutes')`;
    for (const user of [customer, owner]) await pool.query(handover, [user.id, workspace, shared]);
    await pool.query("INSERT INTO agent_handover_lookups(id,machine_id,user_id) VALUES(gen_random_uuid(),$1,$2)", [shared, customer.id]);
    const mac = randomUUID();
    await pool.query(`INSERT INTO cloud_v2_device_machines(id,user_id,public_key,name,platform,shell,provider_session_id)
      VALUES($1,$2,$3,'My laptop','darwin','posix','session')`, [mac, customer.id, key()]);
    // The app itself on that computer, its key for approvals and a code it showed.
    const app = randomUUID(), approver = randomBytes(32).toString("hex");
    const registerApp = () => pool.query(`INSERT INTO local_command_devices(user_id,device_id,provider_session_id,registration_id,instance_id,registration_request_id,registration_hash,name)
      VALUES($1,$2,'session',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),sha256('x'),'My laptop')`, [customer.id, app]);
    await registerApp();
    await pool.query("INSERT INTO cloud_v2_approver_keys(user_id,key_id,public_key,device_id) VALUES($1,$2,$3,$4)", [customer.id, approver, key(), app]);
    await pool.query(`INSERT INTO cloud_v2_device_pairings(id,user_id,workspace_id,chat_id,code_digest,approver_key_id,expires_at)
      VALUES(gen_random_uuid(),$1,$2,'chat',sha256('code'),$3,clock_timestamp()+interval '5 minutes')`, [customer.id, workspace, approver]);
    // Commands for them, in a workspace that stays: on the paired computer, through the app, and one that found none.
    const command = `INSERT INTO local_command_requests(workspace_id,request_id,chat_id,sender_user_id,target_kind,target_machine_id,target_device_id,target_name,default_mac_name,access_epoch,stop_generation,
        worker_boot_id,execution_id,input_hash,phase,outcome,terminal_at,timeout_ms,delivery_deadline,approval_deadline,result_summary)
      VALUES($1,gen_random_uuid(),'chat',$2,$3,$4,$5,$6,$7,0,0,gen_random_uuid(),'execution',sha256('x'),'terminal',$8,now(),60000,now(),now(),$9)`;
    for (const [kind, machine, device, target, standard, outcome, result] of [
      ["machine", mac, null, "My laptop", null, "completed", { outcome: "completed", mac: "My laptop" }],
      ["mac", null, app, "My laptop", "My laptop", "completed", { outcome: "completed", mac: "My laptop" }],
      ["mac", null, null, null, null, "no_target", { outcome: "no_target", connectedMacs: [{ name: "My laptop", isDefault: true }] }],
    ]) await pool.query(command, [workspace, customer.id, kind, machine, device, target, standard, outcome, JSON.stringify(result)]);

    // Each table about computers that names whose a row is, so that a new one is asked for here too.
    const { rows: tables } = await pool.query<{ name: string; person: string }>(`SELECT c.conrelid::regclass::text AS name, a.attname AS person
      FROM pg_constraint c JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=c.conkey[1]
      WHERE c.contype='f' AND c.confrelid='users'::regclass AND c.confdeltype='c' AND c.conrelid::regclass::text ~ '^(remote_|agent_handover|cloud_v2_device_|cloud_v2_approver_keys|local_command_devices)'
      ORDER BY 1`);
    const kept = async (user: AuthedUser) => Object.fromEntries(await Promise.all(tables.map(async ({ name, person }) =>
      [name, (await pool.query(`SELECT 1 FROM ${name} WHERE ${person}=$1`, [user.id])).rowCount!] as const)));
    const before = await kept(customer);
    expect(Object.keys(before)).toContain("remote_machines");
    expect(Object.values(before).every(Boolean), JSON.stringify(before)).toBe(true);

    const scheduled = await scheduleAccount(customer);
    expect(scheduled.response.status).toBe(202);
    await pool.query(`UPDATE workos_command_outbox SET state = 'succeeded', completed_at = now(), updated_at = now()
      WHERE user_id = $1 AND operation = 'sessions.revoke_all' AND state = 'queued'`, [customer.id]);
    await makeDue(scheduled.body.deletion.id);
    const processor = new DeletionLifecycleProcessor(pool, { workerId: "test-computers-purge", logger: { warn: () => undefined, error: () => undefined } });
    expect(await processor.tick(1)).toBe(1);
    await succeedPurgeCommand(scheduled.body.deletion.id);
    expect(await processor.tick(1)).toBe(1);
    await expect(pool.query("SELECT state FROM deletion_requests WHERE id=$1", [scheduled.body.deletion.id])).resolves.toMatchObject({ rows: [{ state: "purged" }] });
    expect(await kept(customer)).toEqual(Object.fromEntries(tables.map(({ name }) => [name, 0])));
    expect((await pool.query("SELECT id FROM remote_machines WHERE id=ANY($1)", [[own, shared]])).rows).toEqual([{ id: shared }]);
    const commands = await pool.query("SELECT target_name,default_mac_name,result_summary FROM local_command_requests WHERE workspace_id=$1 ORDER BY outcome", [workspace]);
    expect(commands.rows).toEqual(["completed", "completed", "no_target"].map(outcome => ({ target_name: null, default_mac_name: null, result_summary: { outcome } })));
    expect(await kept(owner)).toMatchObject({ remote_machine_people: 1, agent_handovers: 1 });
    expect((await pool.query("SELECT owner_user_id FROM cloud_api_keys")).rows).toEqual([{ owner_user_id: owner.id }]);

    // What an account deleted before this left behind goes with the clean-up.
    await registerApp();
    await pool.query("UPDATE local_command_requests SET target_name='My laptop' WHERE workspace_id=$1", [workspace]);
    await purgeRemoved(pool);
    expect(await kept(customer)).toMatchObject({ local_command_devices: 0 });
    expect((await pool.query("SELECT 1 FROM local_command_requests WHERE target_name IS NOT NULL")).rowCount).toBe(0);
    expect(await kept(owner)).toMatchObject({ remote_machine_people: 1, agent_handovers: 1 });
  });

  it("keeps organization Personal classification immutable", async () => {
    const customer = await signup("PersonalClassification");
    const personal = await pool.query<{ id: string }>(
      `SELECT id FROM organizations
       WHERE created_by = $1 AND is_personal`,
      [customer.id],
    );
    const collaborativeId = await createOrganization(
      customer,
      "Classification Company",
    );
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await expect(
        client.query(
          `UPDATE organizations SET is_personal = false WHERE id = $1`,
          [personal.rows[0]!.id],
        ),
      ).rejects.toThrow(/Personal classification is immutable/i);
      await client.query("ROLLBACK");

      await client.query("BEGIN");
      await expect(
        client.query(
          `UPDATE organizations SET is_personal = true WHERE id = $1`,
          [collaborativeId],
        ),
      ).rejects.toThrow(/Personal classification is immutable/i);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });

  it("fails closed instead of truncating an oversized WorkOS subject capture", async () => {
    const customer = await signup("ProviderSubjectOverflow");
    const scheduled = await scheduleAccount(customer);
    expect(scheduled.response.status).toBe(202);
    const prefix = randomUUID().replaceAll("-", "");
    await pool.query(
      `INSERT INTO workos_browser_sessions (
         credential_hash, kind, sealed_session, provider_session_id,
         provider_sub, email, display_name, access_token_expires_at,
         expires_at, revision
       )
       SELECT digest($1 || ':' || candidate::text, 'sha256'),
              'session', 'sealed-overflow',
              'session_overflow_' || $1 || '_' || candidate::text,
              'user_overflow_' || $1 || '_' || candidate::text,
              $2::citext, 'Overflow Candidate', now() + interval '1 hour',
              now() + interval '7 days', 1
       FROM generate_series(1, $3::integer) candidate`,
      [prefix, customer.email, MAX_ACCOUNT_WORKOS_ERASURE_SUBJECTS],
    );
    await pool.query(
      `UPDATE workos_command_outbox
       SET state = 'succeeded', completed_at = now(), updated_at = now()
       WHERE user_id = $1 AND operation = 'sessions.revoke_all'
         AND state = 'queued'`,
      [customer.id],
    );
    await makeDue(scheduled.body.deletion.id);

    const processor = new DeletionLifecycleProcessor(pool, {
      workerId: "test-provider-subject-overflow",
      logger: { warn: () => undefined, error: () => undefined },
    });
    expect(await processor.tick(1)).toBe(1);
    await expect(
      pool.query(
        `SELECT state, last_error_code
         FROM deletion_requests WHERE id = $1`,
        [scheduled.body.deletion.id],
      ),
    ).resolves.toMatchObject({
      rows: [
        {
          state: "failed",
          last_error_code: "workos_user_erasure_subject_limit_exceeded",
        },
      ],
    });
    await expect(
      pool.query(
        `SELECT count(*)::int AS count FROM workos_command_outbox
         WHERE operation = 'user.delete' AND user_id = $1`,
        [customer.id],
      ),
    ).resolves.toMatchObject({ rows: [{ count: 0 }] });
  });

  it("fails closed when a captured WorkOS subject has no request-bound delete command", async () => {
    const customer = await signup("MissingProviderDeleteCommand");
    const scheduled = await scheduleAccount(customer);
    expect(scheduled.response.status).toBe(202);
    await pool.query(
      `UPDATE workos_command_outbox
       SET state = 'succeeded', completed_at = now(), updated_at = now()
       WHERE user_id = $1 AND operation = 'sessions.revoke_all'
         AND state = 'queued'`,
      [customer.id],
    );
    await makeDue(scheduled.body.deletion.id);

    const processor = new DeletionLifecycleProcessor(pool, {
      workerId: "test-missing-provider-delete-command",
      logger: { warn: () => undefined, error: () => undefined },
    });
    expect(await processor.tick(1)).toBe(1);
    await pool.query(
      `UPDATE deletion_requests
       SET purge_command_id = NULL, next_attempt_at = now()
       WHERE id = $1`,
      [scheduled.body.deletion.id],
    );
    await pool.query(
      `DELETE FROM workos_command_outbox
       WHERE operation = 'user.delete' AND user_id = $1
         AND payload->>'deletionRequestId' = $2::text`,
      [customer.id, scheduled.body.deletion.id],
    );

    expect(await processor.tick(1)).toBe(1);
    await expect(
      pool.query(
        `SELECT request.state, request.last_error_code,
                account.auth_status,
                EXISTS (
                  SELECT 1 FROM user_identities identity
                  WHERE identity.user_id = account.id
                    AND identity.provider = 'workos'
                ) AS identity_retained
         FROM deletion_requests request
         JOIN users account ON account.id = request.target_user_id
         WHERE request.id = $1`,
        [scheduled.body.deletion.id],
      ),
    ).resolves.toMatchObject({
      rows: [
        {
          state: "failed",
          last_error_code: "provider_delete_command_missing",
          auth_status: "deletion_pending",
          identity_retained: true,
        },
      ],
    });
  });

  it("waits for an in-flight WorkOS organization mutation and drains it before provider deletion", async () => {
    const owner = await signup("ProviderRaceOwner");
    const organizationId = await createOrganization(
      owner,
      "Provider Race Company",
    );
    const workosOrganizationId = `org_${randomUUID().replaceAll("-", "")}`;
    await pool.query(
      `INSERT INTO workos_organization_links (
         organization_id, workos_organization_id, external_id, state
       ) VALUES ($1::uuid, $2, $1::uuid::text, 'active')`,
      [organizationId, workosOrganizationId],
    );
    await pool.query(
      `INSERT INTO workos_command_outbox (
         operation, idempotency_key, aggregate_key, ordering_key,
         aggregate_revision, organization_id, payload, state,
         attempt_count, lease_owner, lease_expires_at
       ) VALUES (
         'organization.update', $1, $2, $2, 2, $3::uuid,
         jsonb_build_object('externalId', $3::text, 'name', 'Provider Race'),
         'processing', 1, 'in-flight-provider-worker',
         now() + interval '60 seconds'
       )`,
      [
        `provider-race-${randomUUID()}`,
        `organization:${organizationId}`,
        organizationId,
      ],
    );

    asActor(owner);
    const scheduled = await request(`/v1/organizations/${organizationId}`, {
      method: "DELETE",
      body: { confirmation: "Provider Race Company" },
    });
    expect(scheduled.status).toBe(202);
    const body = (await scheduled.json()) as DeletionResponse;
    await makeDue(body.deletion.id);

    const providerConnection = await pool.connect();
    await providerConnection.query(
      `SELECT pg_advisory_lock(
         hashtextextended('workos-provider-org:' || $1::text, 0)
       )`,
      [organizationId],
    );
    const processor = new DeletionLifecycleProcessor(pool, {
      workerId: "provider-race-purge-worker",
      logger: { warn: () => undefined, error: () => undefined },
    });
    let settled = false;
    const processing = processor.tick(1).finally(() => {
      settled = true;
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(settled).toBe(false);
    } finally {
      await providerConnection.query(
        `SELECT pg_advisory_unlock(
           hashtextextended('workos-provider-org:' || $1::text, 0)
         )`,
        [organizationId],
      );
      providerConnection.release();
    }
    await expect(processing).resolves.toBe(1);
    await expect(
      pool.query(
        `SELECT state, purge_command_id, lease_owner
         FROM deletion_requests WHERE id = $1`,
        [body.deletion.id],
      ),
    ).resolves.toMatchObject({
      rows: [{ state: "purging", purge_command_id: null, lease_owner: null }],
    });
  });

  it("resumes a scheduled purge when WorkOS already reported the Organization deleted", async () => {
    const owner = await signup("ProviderDeletedOrg");
    const organizationId = await createOrganization(
      owner,
      "Provider Deleted Company",
    );
    await pool.query("INSERT INTO drives(id,org_id,kind) VALUES($1,$1,'bot')", [organizationId]);
    const previous = await previousCloudUse(organizationId, owner.id);
    const workosOrganizationId = `org_${randomUUID().replaceAll("-", "")}`;
    await pool.query(
      `INSERT INTO workos_organization_links (
         organization_id, workos_organization_id, external_id, state
       ) VALUES ($1::uuid, $2, $1::uuid::text, 'active')`,
      [organizationId, workosOrganizationId],
    );

    asActor(owner);
    const scheduled = await request(`/v1/organizations/${organizationId}`, {
      method: "DELETE",
      body: { confirmation: "Provider Deleted Company" },
    });
    expect(scheduled.status).toBe(202);
    const body = (await scheduled.json()) as DeletionResponse;
    await pool.query(
      `UPDATE organizations
       SET lifecycle_status = 'provider_deleted', deleted_at = now()
       WHERE id = $1`,
      [organizationId],
    );
    await pool.query(
      `UPDATE workos_organization_links SET state = 'deleted' WHERE organization_id = $1`,
      [organizationId],
    );
    await makeDue(body.deletion.id);
    const processor = new DeletionLifecycleProcessor(pool, {
      workerId: "test-provider-deleted-organization",
      logger: { warn: () => undefined, error: () => undefined },
    });

    expect(await processor.tick(1)).toBe(1);
    await expect(
      pool.query(
        `SELECT request.state, organization.lifecycle_status,
                command.operation, command.state AS command_state
         FROM deletion_requests request
         JOIN organizations organization
           ON organization.id = request.target_organization_id
         JOIN workos_command_outbox command
           ON command.id = request.purge_command_id
         WHERE request.id = $1`,
        [body.deletion.id],
      ),
    ).resolves.toMatchObject({
      rows: [
        {
          state: "provider_deleting",
          lifecycle_status: "purging",
          operation: "organization.delete",
          command_state: "queued",
        },
      ],
    });
    await succeedPurgeCommand(body.deletion.id);
    expect(await processor.tick(1)).toBe(1);
    await expect(
      pool.query(`SELECT 1 FROM organizations WHERE id = $1`, [organizationId]),
    ).resolves.toMatchObject({ rows: [] });
    expect((await pool.query("SELECT 1 FROM cloud_awake_periods WHERE workspace_id=$1", [previous])).rowCount).toBe(0);
    expect((await pool.query("SELECT 1 FROM cloud_first_uses WHERE workspace_id=$1", [previous])).rowCount).toBe(0);
    expect((await pool.query(
      "SELECT step FROM drive_emptyings WHERE org_id=$1 AND drive_id=$1", [organizationId],
    )).rows).toEqual([{ step: "close" }]);
  });

  it("fences a reclaimed same-worker deletion lease with a monotonic revision", async () => {
    // Model overdue work left by a prior case.
    // The fixture must isolate the request being exercised from that backlog.
    const previousOwner = await signup("PreviousDeletionLease");
    const previous = await scheduleAccount(previousOwner);
    expect(previous.response.status).toBe(202);
    await makeDue(previous.body.deletion.id);
    await pool.query(
      `UPDATE deletion_requests
       SET requested_at = requested_at - interval '1 day',
           purge_after = purge_after - interval '1 day'
       WHERE id = $1`,
      [previous.body.deletion.id],
    );

    const owner = await signup("DeletionLeaseFence");
    const organizationId = await createOrganization(
      owner,
      "Lease Fence Company",
    );
    const workosOrganizationId = `org_${randomUUID().replaceAll("-", "")}`;
    await pool.query(
      `INSERT INTO workos_organization_links (
         organization_id, workos_organization_id, external_id, state
       ) VALUES ($1::uuid, $2, $1::uuid::text, 'active')`,
      [organizationId, workosOrganizationId],
    );
    asActor(owner);
    const scheduled = await request(`/v1/organizations/${organizationId}`, {
      method: "DELETE",
      body: { confirmation: "Lease Fence Company" },
    });
    expect(scheduled.status).toBe(202);
    const body = (await scheduled.json()) as DeletionResponse;
    await makeDue(body.deletion.id);
    const processor = new DeletionLifecycleProcessor(pool, {
      workerId: "shared-deletion-worker",
      logger: { warn: () => undefined, error: () => undefined },
    });
    expect(await processor.tick(1)).toBe(1);
    await expect(
      pool.query(`SELECT state FROM deletion_requests WHERE id = $1`, [
        body.deletion.id,
      ]),
    ).resolves.toMatchObject({ rows: [{ state: "provider_deleting" }] });
    await pool.query(
      `UPDATE deletion_requests SET next_attempt_at = now() WHERE id = $1`,
      [body.deletion.id],
    );

    type InternalClaim = { id: string; lease_revision: string | number };
    const controls = processor as unknown as {
      claim(): Promise<InternalClaim | null>;
      release(request: InternalClaim, delayMs: number): Promise<void>;
    };
    const first = await controls.claim();
    expect(first).toMatchObject({ id: body.deletion.id });
    await pool.query(
      `UPDATE deletion_requests
       SET lease_expires_at = now() - interval '1 second', next_attempt_at = now()
       WHERE id = $1`,
      [body.deletion.id],
    );
    const second = await controls.claim();
    expect(second).toMatchObject({ id: body.deletion.id });
    expect(Number(second!.lease_revision)).toBeGreaterThan(
      Number(first!.lease_revision),
    );

    await controls.release(first!, 0);
    await expect(
      pool.query<{
        lease_owner: string | null;
        lease_revision: string | number;
      }>(
        `SELECT lease_owner, lease_revision
         FROM deletion_requests WHERE id = $1`,
        [body.deletion.id],
      ),
    ).resolves.toMatchObject({
      rows: [
        {
          lease_owner: "shared-deletion-worker",
          lease_revision: String(second!.lease_revision),
        },
      ],
    });
    await controls.release(second!, 0);
    await expect(
      pool.query(`SELECT lease_owner FROM deletion_requests WHERE id = $1`, [
        body.deletion.id,
      ]),
    ).resolves.toMatchObject({ rows: [{ lease_owner: null }] });
  });

  it("requires exact-case owner grants and two people for Business recovery and forced purge", async () => {
    const customer = await signup("OpsCustomer");
    const coworker = await signup("OpsCoworker");
    const owner = await signup("PlatformOwner");
    const developer = await signup("Developer");
    await pool.query(
      `UPDATE users SET staff_role = 'platform_owner' WHERE id = $1`,
      [owner.id],
    );
    await pool.query(
      `UPDATE users SET staff_role = 'developer' WHERE id = $1`,
      [developer.id],
    );
    const organizationId = await createOrganization(customer, "Ops Business");
    await addOrganizationMember(organizationId, coworker, "member");

    asActor(customer);
    const scheduled = await request(`/v1/organizations/${organizationId}`, {
      method: "DELETE",
      body: { confirmation: "Ops Business" },
    });
    const body = (await scheduled.json()) as DeletionResponse;
    const code = body.deletion.recoveryCode;
    const supportCaseReference = "CASE-OPS-1001";
    const verified = {
      supportCaseReference,
      ownershipVerification: "confirmed_out_of_band",
    };

    asActor({ ...owner, staffRole: "platform_owner" });
    const lookup = await request(`/v1/ops/deletions/${code}/lookup`, {
      method: "POST",
      body: verified,
    });
    expect(lookup.status).toBe(200);
    await expect(lookup.json()).resolves.toMatchObject({
      target: { businessOrganization: true, name: "Ops Business" },
    });
    const ownerRestore = await request(`/v1/ops/deletions/${code}/restore`, {
      method: "POST",
      body: verified,
    });
    expect(ownerRestore.status).toBe(409);
    await expect(ownerRestore.json()).resolves.toMatchObject({
      error: { code: "two_person_approval_required" },
    });
    const grantResponse = await request(`/v1/ops/deletions/${code}/grants`, {
      method: "POST",
      body: {
        ...verified,
        granteeUserId: developer.id,
        capability: "deletion.restore",
        expiresInMinutes: 15,
      },
    });
    expect(grantResponse.status).toBe(201);
    const grant = (await grantResponse.json()) as { grant: { id: string } };

    asActor({ ...developer, staffRole: "developer" });
    const wrongCaseLookup = await request(`/v1/ops/deletions/${code}/lookup`, {
      method: "POST",
      body: { ...verified, supportCaseReference: "CASE-WRONG-1001" },
    });
    expect(wrongCaseLookup.status).toBe(404);
    const restored = await request(`/v1/ops/deletions/${code}/restore`, {
      method: "POST",
      body: { ...verified, grantId: grant.grant.id },
    });
    expect(restored.status).toBe(200);
    await expect(
      pool.query(`SELECT used_at FROM staff_operation_grants WHERE id = $1`, [
        grant.grant.id,
      ]),
    ).resolves.toMatchObject({ rows: [{ used_at: expect.any(Date) }] });

    // A grant is a one-shot approval, including when the downstream state
    // transition fails after authorization. Burning it first prevents a
    // partial-success/retry path from replaying destructive authority.
    const failureOrganizationId = await createOrganization(
      customer,
      "Grant Failure",
    );
    asActor(customer);
    const failureScheduled = await request(
      `/v1/organizations/${failureOrganizationId}`,
      {
        method: "DELETE",
        body: { confirmation: "Grant Failure" },
      },
    );
    const failureBody = (await failureScheduled.json()) as DeletionResponse;
    const failureVerified = {
      supportCaseReference: "CASE-OPS-1003",
      ownershipVerification: "confirmed_out_of_band",
    };
    asActor({ ...owner, staffRole: "platform_owner" });
    const failureGrantResponse = await request(
      `/v1/ops/deletions/${failureBody.deletion.recoveryCode}/grants`,
      {
        method: "POST",
        body: {
          ...failureVerified,
          granteeUserId: developer.id,
          capability: "deletion.restore",
          expiresInMinutes: 15,
        },
      },
    );
    const failureGrant = (await failureGrantResponse.json()) as {
      grant: { id: string };
    };
    await pool.query(
      `UPDATE deletion_requests
       SET state = 'failed', purge_started_at = now()
       WHERE id = $1`,
      [failureBody.deletion.id],
    );
    asActor({ ...developer, staffRole: "developer" });
    const failedRestore = await request(
      `/v1/ops/deletions/${failureBody.deletion.recoveryCode}/restore`,
      {
        method: "POST",
        body: { ...failureVerified, grantId: failureGrant.grant.id },
      },
    );
    expect(failedRestore.status).toBe(409);
    await expect(failedRestore.json()).resolves.toMatchObject({
      error: { code: "deletion_not_recoverable" },
    });
    await expect(
      pool.query(`SELECT used_at FROM staff_operation_grants WHERE id = $1`, [
        failureGrant.grant.id,
      ]),
    ).resolves.toMatchObject({ rows: [{ used_at: expect.any(Date) }] });

    asActor(customer);
    const forceScheduled = await request(
      `/v1/organizations/${organizationId}`,
      {
        method: "DELETE",
        body: { confirmation: "Ops Business" },
      },
    );
    const forceBody = (await forceScheduled.json()) as DeletionResponse;
    const forceCode = forceBody.deletion.recoveryCode;
    const forceCase = "CASE-OPS-1002";
    const forceVerified = {
      supportCaseReference: forceCase,
      ownershipVerification: "confirmed_out_of_band",
    };
    asActor({ ...owner, staffRole: "platform_owner" });
    const ownerForce = await request(
      `/v1/ops/deletions/${forceCode}/force-purge`,
      {
        method: "POST",
        body: {
          ...forceVerified,
          confirmation: `FORCE PURGE ${forceCode}`,
        },
      },
    );
    expect(ownerForce.status).toBe(409);
    const forceGrantResponse = await request(
      `/v1/ops/deletions/${forceCode}/grants`,
      {
        method: "POST",
        body: {
          ...forceVerified,
          granteeUserId: developer.id,
          capability: "deletion.force_purge",
          expiresInMinutes: 15,
        },
      },
    );
    const forceGrant = (await forceGrantResponse.json()) as {
      grant: { id: string };
    };
    asActor({ ...developer, staffRole: "developer" });
    const purging = await request(
      `/v1/ops/deletions/${forceCode}/force-purge`,
      {
        method: "POST",
        body: {
          ...forceVerified,
          grantId: forceGrant.grant.id,
          confirmation: `FORCE PURGE ${forceCode}`,
        },
      },
    );
    expect(purging.status).toBe(202);
    await expect(purging.json()).resolves.toMatchObject({
      deletion: { state: "purging" },
    });
  });
});
