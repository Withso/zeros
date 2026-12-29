import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import pg from "pg";
import { Hono } from "hono";
import { createRemoteProviderRoutes } from "./remote-provider.js";
import { createRemoteAgentRoutes } from "./remote-agent-routes.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readStaffSnapshot } from "../compare-staff-pro.js";
import { compareStaffPro } from "../staff-pro-comparison.js";
import { configureOrganizationPlans } from "../db-context.js";
import { withPlanOperator } from "../test-organization-plan.js";
import { resetMigratedTestDatabase } from "../test-database.js";
import { withSystemTx, withUserTx } from "../db.js";
import { syntheticCodexCache } from "./codex-auth-test-fixture.js";
import { seedCredentialOwner } from "./test-fixtures.js";
import { DatabaseCloudAgentCredentialService } from "./agent-credentials.js";
import { approveRemoteAgentLogin, restoreRemoteAgentLogin, renewRemoteAgentLogin, revokeRemoteAgentLogin } from "./remote-agent-login.js";

const suite = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const keyring = () => ({ currentKeyVersion: 1, keys: { 1: randomBytes(32).toString("base64url") } });
const keys = { ...keyring(), refreshFingerprints: keyring() };

suite("an owner's explicit remote use of a selected Cloud agent", () => {
  let pool: pg.Pool;
  beforeAll(() => { pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 4 }); });
  afterAll(() => pool.end());
  beforeEach(async () => { await resetMigratedTestDatabase(pool); configureOrganizationPlans(pool, false); });

  async function setup(provider: "claude" | "cursor" | "codex" = "claude") {
    const { userId, organizationId } = await seedCredentialOwner(pool);
    const sessionId = randomUUID();
    const accountRevision = await withSystemTx(pool, async tx => {
      await tx.query(`INSERT INTO auth_sessions(provider_session_id,provider_sub,user_id,client_kind,last_token_expires_at)
        VALUES($1,$2,$3,'desktop',now()+interval '1 hour')`, [sessionId, "workos|" + userId, userId]);
      return Number((await tx.query("SELECT auth_revision FROM users WHERE id=$1", [userId])).rows[0].auth_revision);
    });
    let now = Date.now();
    const owner = { id: userId, accountRevision, identity: { provider: "workos", subject: "workos|" + userId }, authentication: { sessionId, tokenExpiresAt: Math.floor(now / 1000) + 3600 } };
    const service = new DatabaseCloudAgentCredentialService(pool, keys);
    const credentialId = randomUUID();
    const apiKey = randomBytes(24).toString("hex") + "+/~=";
    const material = { kind: provider + "-api-key", apiKey };
    const model = { claude: "claude-haiku-4-5", cursor: "default", codex: "gpt-6-luna" }[provider];
    const input = { ownerUserId: userId, organizationId, credentialId, displayName: "Synthetic", material };
    await service.put({ ...input, operationId: randomUUID(), expectedRevision: 0 });
    const selection = { credentialId, credentialRevision: 1, models: [model] };
    await service.setOrganizationConnection(userId, organizationId, provider, { expectedRevision: 0, ...selection });
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const scope = { hostId: randomUUID(), profileId: randomUUID(), controllerId: randomUUID(),
      grantEpoch: 1, repositoryId: "web", provider, model };
    const approval = { ...scope, organizationId, credentialId, credentialRevision: 1, connectionRevision: 1,
      hostKey: publicKey.export({ format: "jwk" }).x!, consent: "remote-text" };
    const run = vi.fn(async () => "reply");
    const deps = { pool, keys, now: () => now, run };
    const approve = (selection: unknown = approval, actor = owner) =>
      approveRemoteAgentLogin(deps, actor, selection);
    function request(id: string, overrides = {}, key = privateKey) {
      const fields = { ...scope, grantId: id, turnId: randomUUID(), prompt: "hello", ...overrides };
      const bytes = JSON.stringify(["zeros.remote.agent-text.v1", fields.grantId, fields.hostId, fields.profileId,
        fields.controllerId, fields.grantEpoch, fields.repositoryId, fields.provider, fields.model, fields.turnId, fields.prompt]);
      return { ...fields, signature: sign(null, Buffer.from(bytes), key).toString("base64url") };
    }
    return { deps, owner, approval, privateKey, scope, run, service, material, input, approve, request, advance: () => { now += 300_000; } };
  }

  it("keeps the account path with plans off and respects the selected organization's own Cloud gate with them on", async () => {
    const w = await setup();
    await withPlanOperator(pool, w.owner.id, tx => tx.query("INSERT INTO organization_plans(org_id,plan) VALUES($1,'free')",
      [w.approval.organizationId]));
    expect(await w.approve()).not.toBeNull();
    configureOrganizationPlans(pool, true);
    await seedCredentialOwner(pool, { ownerUserId: w.owner.id });
    expect(await w.approve()).toBeNull();
    await withPlanOperator(pool, w.owner.id, tx => tx.query("DELETE FROM organization_plans WHERE org_id=$1", [w.approval.organizationId]));
    expect(await w.approve()).not.toBeNull();
  });

  it("with plans on requires staff and Cloud in any active membership, rechecking both before work", async () => {
    const w = await setup();
    const { id } = w.owner;
    const other = await seedCredentialOwner(pool, { ownerUserId: id });
    await pool.query("DELETE FROM account_entitlements WHERE user_id=$1", [id]);
    await pool.query("UPDATE staff_pro_benefits SET revoked_at=now() WHERE user_id=$1", [id]);
    await withPlanOperator(pool, id, tx => tx.query("INSERT INTO organization_plans(org_id,plan) VALUES($1,'internal')", [other.organizationId]));
    expect(await w.approve()).toBeNull();
    configureOrganizationPlans(pool, true);
    const grant = await w.approve();
    expect(grant).not.toBeNull();
    expect((await grant!.execute(w.request(grant!.id))).ok).toBe(true);
    await pool.query("UPDATE organizations SET cloud_workspaces_allowed=false WHERE id=$1", [other.organizationId]);
    expect((await grant!.execute(w.request(grant!.id))).ok).toBe(false);
    expect(await w.approve()).toBeNull();
    await pool.query("UPDATE organizations SET cloud_workspaces_allowed=true WHERE id=$1", [other.organizationId]);
    expect(await w.approve()).not.toBeNull();
    await pool.query("UPDATE users SET staff_role=NULL WHERE id=$1", [id]);
    expect(await w.approve()).toBeNull();
  });

  it("predicts actual preview approvals after staff Pro ends, including a member on Hold", async () => {
    configureOrganizationPlans(pool, true);
    const people = [await setup(), await setup(), await setup(), await setup(), await setup()];
    const ids = people.map(p => p.owner.id);
    // Keep each selected organization unchanged. Only the first three have a place in Lite.
    const { organizationId } = await seedCredentialOwner(pool, { ownerUserId: ids[0]! });
    await pool.query(`INSERT INTO organization_members(org_id,user_id,role,created_at)
      SELECT $1,id,'member',now()-interval '1 day'+n*interval '1 minute'
      FROM unnest($2::uuid[]) WITH ORDINALITY AS u(id,n)`, [organizationId, ids.slice(1, 4)]);
    await withPlanOperator(pool, ids[0]!, tx => tx.query("INSERT INTO organization_plans(org_id,plan) VALUES($1,'lite')", [organizationId]));
    await pool.query("DELETE FROM account_entitlements WHERE user_id=ANY($1)", [ids]);
    for (const person of people) expect(await person.approve()).not.toBeNull();
    const report = compareStaffPro(await readStaffSnapshot(pool, [], false, true));
    const lost = report.together.losses.filter(l => l.right === "previewSignIn").map(l => l.userId);
    expect(lost.sort()).toEqual(ids.slice(3).sort());
    await pool.query("UPDATE staff_pro_benefits SET revoked_at=now() WHERE user_id=ANY($1)", [ids]);
    for (const person of people) expect(await person.approve() === null).toBe(lost.includes(person.owner.id));
  });

  it.each(["claude", "codex"] as const)("runs only an explicitly approved %s API key through the signed route", async provider => {
    const w = await setup(provider);
    const upstream = vi.fn(async (request: Request) => {
      const key = provider === "claude" ? request.headers.get("x-api-key") : request.headers.get("authorization")?.slice(7);
      if (key !== w.material.apiKey) throw new Error("Unexpected credential");
      const body = await request.json() as { model: string };
      return Response.json(provider === "claude" ? {
        type: "message", role: "assistant", model: body.model, stop_reason: "end_turn", content: [{ type: "text", text: "5" }],
      } : {
        status: "completed", model: body.model,
        output: [{ type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text: "5" }] }],
      });
    });
    const service = () => createRemoteProviderRoutes({ pool, keys, send: upstream });
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("user", w.owner as never); await next(); });
    app.route("/", service().owner);
    const post = (target: Hono, path: string, body: unknown) => target.request("/v1/remote-agent/" + path, {
      method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" },
    });
    expect((await post(app, "approve", w.approval)).status).toBe(403);
    const fixture = (await w.approve())!;
    expect((await post(service().host, "turn", w.request(fixture.id))).status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
    const issued = await post(app, "approve", { ...w.approval, consent: "remote-provider-text" });
    expect(issued.status).toBe(200);
    const grant = await issued.json() as { id: string; consentId: string };
    const signed = w.request(grant.id);
    const tooLong = w.request(grant.id, { prompt: "中".repeat(1500) });
    expect((await post(service().host, "turn", tooLong)).ok).toBe(false);
    const budget = await withSystemTx(pool, tx => tx.query("SELECT remaining FROM remote_agent_consents WHERE grant_id=$1", [grant.id]));
    expect(budget.rows[0].remaining).toBe(4);
    const reply = await post(service().host, "turn", signed);
    expect(await reply.json()).toEqual({ ok: true, text: "5" });
    expect((await post(service().host, "turn", signed)).status).toBe(403);
    expect((await post(app, "revoke", { consentId: grant.consentId })).ok).toBe(true);
    expect((await post(service().host, "turn", w.request(grant.id))).status).toBe(403);
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  it("leaves unrelated preview routes and their rate limits alone", async () => {
    const routes = createRemoteProviderRoutes({ pool, keys, requireOwnerSession: true });
    const app = new Hono();
    app.route("/", routes.owner);
    app.route("/", routes.host);
    app.get("/v1/me", c => c.text("unrelated"));
    expect(await (await app.request("/v1/me")).text()).toBe("unrelated");
  });

  it("requires the authorizing owner session as well as a signed turn in a Dev preview", async () => {
    const w = await setup();
    const send = vi.fn(async () => Response.json({ type: "message", role: "assistant",
      model: w.approval.model, stop_reason: "end_turn", content: [{ type: "text", text: "reply" }] }));
    const routes = createRemoteProviderRoutes({ pool, keys, send, requireOwnerSession: true });
    const post = (actor: typeof w.owner | undefined, method: string, body: unknown) => {
      const app = new Hono();
      if (actor) app.use("*", async (c, next) => { c.set("user", actor as never); await next(); });
      app.route("/", routes.owner);
      app.route("/", routes.host);
      return app.request("/v1/remote-agent/" + method, {
        method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" },
      });
    };
    const issued = await post(w.owner, "approve", { ...w.approval, consent: "remote-provider-text" });
    const grant = await issued.json() as { id: string; consentId: string };
    expect(grant.id).toBeTruthy();
    const signed = w.request(grant.id);
    for (const actor of [undefined, { ...w.owner, id: randomUUID() }, { ...w.owner, authentication: {
      ...w.owner.authentication, sessionId: randomUUID(),
    } }]) expect((await post(actor, "turn", signed)).status).toBe(403);
    expect((await post(w.owner, "turn", { ...signed, prompt: "substituted" })).status).toBe(403);
    expect(send).not.toHaveBeenCalled();
    expect(await (await post(w.owner, "turn", signed)).json()).toEqual({ ok: true, text: "reply" });
    expect((await post(w.owner, "revoke", { consentId: grant.consentId })).ok).toBe(true);
    expect((await post(w.owner, "turn", w.request(grant.id))).status).toBe(403);
    expect(send).toHaveBeenCalledOnce();
  });

  it("does not issue a paid model grant for an SDK-only login", async () => {
    const w = await setup("cursor");
    const send = vi.fn();
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("user", w.owner as never); await next(); });
    app.route("/", createRemoteProviderRoutes({ pool, keys, send }).owner);
    const response = await app.request("/v1/remote-agent/approve", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...w.approval, consent: "remote-provider-text" }),
    });
    expect(response.status).toBe(403);
    expect(send).not.toHaveBeenCalled();
  });

  it("separates the owner API from signed host traffic and denies unsigned and changed requests", async () => {
    const w = await setup();
    const routes = createRemoteAgentRoutes(w.deps);
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("user", w.owner as never); await next(); });
    app.route("/", routes.owner);
    const post = (target: Hono, path: string, body: unknown) =>
      target.request("/v1/remote-agent/" + path, { method: "POST", body: JSON.stringify(body),
        headers: { "content-type": "application/json" } });
    expect((await post(routes.owner, "approve", w.approval)).ok).toBe(false);
    expect((await post(routes.host, "approve", w.approval)).ok).toBe(false);
    const issued = await post(app, "approve", w.approval);
    expect(issued.status).toBe(200);
    expect(issued.headers.get("cache-control")).toBe("no-store");
    const grant = await issued.json() as { id: string; consentId: string };
    expect(Object.keys(grant).sort()).toEqual(["consentId", "expiresAt", "id"]);
    const recovered = await post(app, "current", { consentId: grant.consentId });
    expect(recovered.ok).toBe(true);
    expect(await recovered.json()).toEqual(grant);
    const signed = w.request(grant.id);
    const fresh = createRemoteAgentRoutes(w.deps);
    for (const invalid of [{ ...signed, signature: undefined }, { ...signed, prompt: "changed" }, { ...signed, bearer: "ignored" }]) {
      const rejected = await post(fresh.host, "turn", invalid);
      expect(rejected.ok).toBe(false);
      expect(await rejected.json()).toEqual({ ok: false });
    }
    expect(w.run).not.toHaveBeenCalled();
    const root = new URL(process.env.CLOUD_API_TEST_CLIENT_ROOT ?? "../../../../", import.meta.url);
    const { remoteAgentClient } = await import(new URL("apps/desktop/src/engine/host/dev-agent-login.ts", root).href);
    const execute = remoteAgentClient("https://control.example.test", (request: Request) => fresh.host.fetch(request));
    expect(await execute(signed, new AbortController().signal)).toEqual({ ok: true, text: "reply" });
    expect(await execute(signed, new AbortController().signal)).toEqual({ ok: false });
    expect((await post(app, "revoke", { consentId: grant.consentId })).ok).toBe(true);
    expect(await execute(w.request(grant.id), new AbortController().signal)).toEqual({ ok: false });
    expect(w.run).toHaveBeenCalledTimes(1);
  });

  it("shares a durable budget and duplicate fence across replicas, including a lost acknowledgement", async () => {
    const w = await setup();
    const first = (await w.approve())!;
    const other = (await restoreRemoteAgentLogin(w.deps, first.id))!;
    const signed = w.request(first.id);
    const replies = await Promise.all([first.execute(signed), other.execute(signed)]);
    expect(replies.filter(r => r.ok)).toHaveLength(1);
    const third = (await restoreRemoteAgentLogin(w.deps, first.id))!;
    expect((await third.execute(signed)).ok).toBe(false);
    const more = await Promise.all([first, other, third, first].map(g => g.execute(w.request(g.id))));
    expect(more.filter(r => r.ok)).toHaveLength(3);
    expect(w.run).toHaveBeenCalledTimes(4);
    const rows = await withSystemTx(pool, tx => tx.query("SELECT * FROM remote_agent_consents"));
    expect(rows.rowCount).toBe(1);
    for (const value of [w.material.apiKey, signed.prompt, signed.signature, w.owner.authentication.sessionId])
      expect(JSON.stringify(rows.rows)).not.toContain(value);
    const hidden = await withUserTx(pool, w.owner.id, tx => tx.query("SELECT * FROM remote_agent_consents"));
    expect(hidden.rowCount).toBe(0);
  });

  it("requires explicit permission to issue another lease", async () => {
    const w = await setup();
    const grant = (await w.approve())!;
    w.advance();
    expect(await renewRemoteAgentLogin(w.deps, w.owner, grant.id)).toBeNull();
  });

  it("renews only from the same owner session and never resets the turn history", async () => {
    const w = await setup();
    const first = (await w.approve({ ...w.approval, remember: true }))!;
    const turn = w.request(first.id);
    expect((await first.execute(turn)).ok).toBe(true);
    expect(await renewRemoteAgentLogin(w.deps, w.owner, first.id)).toBeNull();
    w.advance();
    expect(await restoreRemoteAgentLogin(w.deps, first.id)).toBeNull();
    const foreign = { ...w.owner, id: randomUUID() };
    expect(await renewRemoteAgentLogin(w.deps, foreign, first.id)).toBeNull();
    expect(await revokeRemoteAgentLogin(w.deps, foreign, first.consentId)).toBe(false);
    const renewals = await Promise.all([1, 2].map(() => renewRemoteAgentLogin(w.deps, w.owner, first.id)));
    expect(renewals.filter(Boolean)).toHaveLength(1);
    const next = renewals.find(Boolean)!;
    expect(next.id).not.toBe(first.id);
    expect((await next.execute(w.request(next.id, { turnId: turn.turnId }))).ok).toBe(false);
    expect((await next.execute(w.request(next.id))).ok).toBe(true);
    expect(await revokeRemoteAgentLogin(w.deps, w.owner, next.consentId)).toBe(true);
    expect(await restoreRemoteAgentLogin(w.deps, next.id)).toBeNull();
    expect((await next.execute(w.request(next.id))).ok).toBe(false);
    expect(w.run).toHaveBeenCalledTimes(2);
  });

  it("recovers an expired lost renewal only for the same remembered owner consent", async () => {
    const w = await setup();
    const first = (await w.approve({ ...w.approval, remember: true }))!;
    const spent = w.request(first.id);
    expect((await first.execute(spent)).ok).toBe(true);
    w.advance();
    const lost = (await renewRemoteAgentLogin(w.deps, w.owner, first.id))!;
    expect(lost.id).not.toBe(first.id);
    const recover = (owner = w.owner, consentId = first.consentId) =>
      renewRemoteAgentLogin(w.deps, owner, first.id, consentId);
    // A stale acknowledgement can never reset a live budget.
    expect(await recover()).toBeNull();
    w.advance();
    expect(await recover({ ...w.owner, id: randomUUID() })).toBeNull();
    expect(await recover(w.owner, randomUUID())).toBeNull();
    const attempts = await Promise.all([recover(), recover()]);
    expect(attempts.filter(Boolean)).toHaveLength(1);
    const current = attempts.find(Boolean)!;
    expect(current.consentId).toBe(first.consentId);
    expect((await current.execute(w.request(current.id, { turnId: spent.turnId }))).ok).toBe(false);
    expect(w.run).toHaveBeenCalledTimes(1);
    await current.revoke();
    w.advance();
    expect(await recover()).toBeNull();
  });

  it("finishes an admitted turn when a spent lease rotates, but refuses any new work under the old lease", async () => {
    const w = await setup();
    const first = (await w.approve({ ...w.approval, remember: true }))!;
    for (let i = 0; i < 3; i++) expect((await first.execute(w.request(first.id))).ok).toBe(true);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    w.run.mockImplementationOnce(async () => { await gate; return "completed"; });
    const signed = w.request(first.id);
    const held = first.execute(signed);
    await vi.waitFor(() => expect(w.run).toHaveBeenCalledTimes(4), { timeout: 5000 });
    const next = await renewRemoteAgentLogin(w.deps, w.owner, first.id);
    release();
    expect(next).not.toBeNull();
    expect(await held).toEqual({ ok: true, text: "completed" });
    expect((await first.execute(w.request(first.id))).ok).toBe(false);
    expect((await next!.execute(w.request(next!.id, { turnId: signed.turnId }))).ok).toBe(false);
    expect(w.run).toHaveBeenCalledTimes(4);
  });

  it("suppresses a reply if a different replica withdrew access while it ran", async () => {
    const w = await setup();
    const first = (await w.approve())!;
    const second = (await restoreRemoteAgentLogin(w.deps, first.id))!;
    w.run.mockImplementationOnce(async () => { await first.revoke(); return "late"; });
    expect(await second.execute(w.request(first.id))).toEqual({ ok: false });
    expect(w.run).toHaveBeenCalledTimes(1);
  });

  it.each(["codex", "claude", "cursor"] as const)("uses only the pinned %s login inside the control plane", async provider => {
    const w = await setup(provider);
    const grant = (await w.approve())!;
    const first = w.request(grant.id);
    const replies = await Promise.all([grant.execute(first), grant.execute(first)]);
    expect(replies).toContainEqual({ ok: true, text: "reply" });
    expect(w.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ material: w.material, prompt: "hello", model: first.model }));
    expect(await grant.execute(w.request(grant.id))).toEqual({ ok: true, text: "reply" });
    expect(JSON.stringify([grant, replies])).not.toContain(w.material.apiKey);
    await grant.revoke();
    expect((await grant.execute(w.request(grant.id))).ok).toBe(false);
    expect(w.run).toHaveBeenCalledTimes(2);
  });

  it("accepts the actual host signer, serves a second chat and blocks a stale session", async () => {
    const root = new URL(process.env.CLOUD_API_TEST_CLIENT_ROOT ?? "../../../../", import.meta.url);
    const { devAgentLogin } = await import(new URL("apps/desktop/src/engine/host/dev-agent-login.ts", root).href);
    const { deviceSigner } = await import(new URL("apps/desktop/src/engine/host/device-keys.ts", root).href);
    const w = await setup();
    const grant = (await w.approve())!;
    const events: unknown[] = [];
    const agent = devAgentLogin({
      source: "cloud", scope: { hostId: w.scope.hostId, profileId: w.scope.profileId, controllerId: w.scope.controllerId,
        grantEpoch: 1, repositoryId: w.scope.repositoryId },
      provider: "claude", model: w.scope.model, signer: deviceSigner(w.privateKey),
      grantId: grant.id, expiresAt: grant.expiresAt, execute: grant.execute,
    }, (event: unknown) => events.push(event));
    try {
      const start = () => agent.start({ chatId: randomUUID(), turnId: randomUUID(), prompt: "hello", scope: w.scope, authorize: () => true });
      for (const n of [1, 2]) {
        expect(start()).toBe(true);
        await vi.waitFor(() => expect(events).toHaveLength(n * 2));
        expect(events.at(-2)).toMatchObject({ kind: "text", text: "reply" });
      }
      await grant.revoke();
      expect(start()).toBe(true);
      await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ kind: "done", stopReason: "cancelled" }));
      expect(w.run).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(events)).not.toContain(w.material.apiKey);
    } finally {
      await agent.stop();
    }
  });

  it("keeps the ChatGPT refresh credential in the vault and refuses an expiring selection", async () => {
    const w = await setup("codex");
    for (const remaining of [3600, 10]) {
      const credentialId = randomUUID();
      const nativeCache = syntheticCodexCache({ refresh: randomBytes(24).toString("hex"),
        expiresAt: Math.floor(Date.now() / 1000) + remaining });
      await w.service.importCodex({ ...w.input, operationId: randomUUID(), credentialId, expectedRevision: 0, nativeCache });
      const connectionRevision = remaining === 3600 ? 2 : 3;
      await w.service.setOrganizationConnection(w.owner.id, w.approval.organizationId, "codex", {
        expectedRevision: connectionRevision - 1, credentialId, credentialRevision: 1, models: [w.scope.model],
      });
      const grant = await w.approve({ ...w.approval, credentialId, connectionRevision });
      if (remaining === 10) {
        expect(grant).toBeNull();
        continue;
      }
      expect(await grant!.execute(w.request(grant!.id))).toEqual({ ok: true, text: "reply" });
      expect(w.run).toHaveBeenCalledWith(expect.objectContaining({
        material: expect.objectContaining({ kind: "codex-chatgpt", accessToken: nativeCache.tokens.access_token }),
      }));
      expect(JSON.stringify(w.run.mock.calls)).not.toContain(nativeCache.tokens.refresh_token);
    }
  });

  it("cancels in-flight work and suppresses a late completion after withdrawal", async () => {
    const w = await setup();
    const grant = (await w.approve())!;
    let resolve!: (text: string) => void;
    const held = new Promise<string>(done => { resolve = done; });
    w.run.mockImplementationOnce(() => held);
    const running = grant.execute(w.request(grant.id));
    await vi.waitFor(() => expect(w.run).toHaveBeenCalledTimes(1));
    await grant.revoke();
    expect(w.run).toHaveBeenCalledWith(expect.objectContaining({ signal: expect.objectContaining({ aborted: true }) }));
    resolve("late answer");
    expect(await running).toEqual({ ok: false });
  });

  it("enforces a bounded grant and ignores cancelled requests", async () => {
    const w = await setup();
    const grant = (await w.approve())!;
    expect((await grant.execute(w.request(grant.id), AbortSignal.abort())).ok).toBe(false);
    const replies = await Promise.all(Array.from({ length: 5 }, () => grant.execute(w.request(grant.id))));
    expect(replies.filter(r => r.ok)).toHaveLength(4);
    expect(w.run).toHaveBeenCalledTimes(4);
  });

  it("refuses missing consent, actor substitution, stale selections and unapproved models", async () => {
    const w = await setup();
    for (const patch of [{ consent: undefined }, { ownerUserId: w.owner.id }, { organizationId: randomUUID() },
      { credentialId: randomUUID() }, { connectionRevision: 2 }, { credentialRevision: 2 }, { model: "other" }]) {
      expect(await w.approve({ ...w.approval, ...patch })).toBeNull();
    }
    expect(await w.approve(w.approval, { ...w.owner, id: randomUUID() })).toBeNull();
    expect(await w.approve(w.approval, { ...w.owner, identity: { ...w.owner.identity, subject: randomUUID() } })).toBeNull();
    expect(w.run).not.toHaveBeenCalled();
  });

  it("checks host proof, prompt integrity, epoch and the entire approved destination before spending", async () => {
    const w = await setup();
    const grant = (await w.approve())!;
    const good = w.request(grant.id);
    for (const request of [w.request(grant.id, {}, generateKeyPairSync("ed25519").privateKey),
      { ...good, prompt: "changed" }, { ...good, url: "invalid" }, { ...good, apiKey: "override" },
      ...["hostId", "profileId", "controllerId", "repositoryId", "grantId", "model", "provider", "grantEpoch"]
        .map(k => w.request(grant.id, { [k]: k === "grantEpoch" ? 2 : k === "provider" ? "codex" : randomUUID() }))]) {
      expect((await grant.execute(request)).ok).toBe(false);
    }
    expect(w.run).not.toHaveBeenCalled();
    expect((await grant.execute(good)).ok).toBe(true);
  });

  it.each(["expire", "revoke", "replace", "disconnect", "session", "member", "account"] as const)(
    "rechecks authority before provider work after %s", async change => {
      const w = await setup();
      const grant = (await w.approve())!;
      const { id } = w.owner;
      if (change === "expire") w.advance();
      if (change === "revoke") await w.service.revoke(id, w.approval.credentialId);
      if (change === "replace") await w.service.put({ ...w.input, operationId: randomUUID(), expectedRevision: 1,
        material: { ...w.material, apiKey: randomBytes(24).toString("hex") } });
      if (change === "disconnect") await w.service.setOrganizationConnection(id, w.approval.organizationId, "claude",
        { expectedRevision: 1, credentialId: null });
      if (change === "session") await withSystemTx(pool, tx => tx.query(
        "UPDATE auth_sessions SET status='revoked', revoked_at=now() WHERE user_id=$1", [id]));
      if (change === "member") await withSystemTx(pool, tx => tx.query(
        "UPDATE organization_members SET authorization_revision=authorization_revision+1 WHERE user_id=$1", [id]));
      if (change === "account") await withSystemTx(pool, tx => tx.query("UPDATE users SET auth_revision=auth_revision+1 WHERE id=$1", [id]));
      expect((await grant.execute(w.request(grant.id))).ok).toBe(false);
      expect(w.run).not.toHaveBeenCalled();
    });

  it("refuses encoded copies of the selected credential in otherwise successful replies", async () => {
    const w = await setup();
    const grant = (await w.approve())!;
    const value = w.material.apiKey;
    const standard = Buffer.from(value).toString("base64");
    const forms = [standard, standard.replace(/=+$/, ""), Buffer.from(value).toString("base64url"), encodeURIComponent(value)];
    expect(new Set(forms).size).toBe(4);
    for (const form of forms) {
      w.run.mockResolvedValueOnce("prefix " + form + " suffix");
      expect((await grant.execute(w.request(grant.id))).ok).toBe(false);
    }
    expect(w.run).toHaveBeenCalledTimes(forms.length);
  });

  it("withholds an answer after revocation and never retries or leaks a provider error", async () => {
    const w = await setup();
    const grant = (await w.approve())!;
    const turn = w.request(grant.id);
    w.run.mockRejectedValueOnce(new Error(w.material.apiKey));
    expect(await grant.execute(turn)).toEqual({ ok: false });
    expect((await grant.execute(turn)).ok).toBe(false);
    w.run.mockResolvedValueOnce(w.material.apiKey);
    expect(await grant.execute(w.request(grant.id))).toEqual({ ok: false });
    w.run.mockImplementationOnce(async () => {
      await w.service.revoke(w.owner.id, w.approval.credentialId);
      return "withhold";
    });
    expect(await grant.execute(w.request(grant.id))).toEqual({ ok: false });
    expect(w.run).toHaveBeenCalledTimes(3);
  });
});
