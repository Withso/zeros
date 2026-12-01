import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import pg from "pg";
import { expect, it } from "vitest";
import { createApp } from "./app.js";
import type { Config } from "./config.js";
import {
  PREVIEW_API_ORIGIN,
  PREVIEW_APP_ORIGIN,
  PREVIEW_LEASE_HEADER,
} from "./development-environment.js";
import { resetMigratedTestDatabase } from "./test-database.js";
import { grantTestPro } from "./test-pro.js";

const databaseUrl = process.env.TEST_DATABASE_URL;

async function connectDisposableDatabase(connectionString: string) {
  const refused = new Error(
    "Use a disposable loopback TEST_DATABASE_URL named postgres, test, test_* or *_test",
  );
  const target = URL.parse(connectionString);
  if (
    !target ||
    !["postgres:", "postgresql:"].includes(target.protocol) ||
    target.search ||
    target.hash ||
    !/^\/(?:postgres|test|test_[a-z0-9_]+|[a-z0-9_]+_test)$/i.test(
      target.pathname,
    )
  )
    throw refused;
  // Use the same connection parsing as Vitest's global setup.
  const { database, host, password, port, ssl, user } = new pg.Client({
    connectionString,
  });
  if (database !== target.pathname.slice(1)) throw refused;
  const hosts =
    host === "localhost"
      ? (await lookup("localhost", { all: true })).map(({ address }) => address)
      : [host === "[::1]" ? "::1" : host];
  if (
    !hosts.length ||
    hosts.some((host) => host !== "127.0.0.1" && host !== "::1")
  )
    throw refused;

  // Pin the actual connection to an approved address. A local server may
  // listen on only one of the addresses returned for localhost.
  for (const [index, address] of hosts.entries()) {
    const connection = {
      database,
      host: address,
      password,
      port,
      ssl,
      user,
      connectionTimeoutMillis: 2_000,
    };
    const ownerDb = new pg.Pool({ ...connection, max: 1 });
    try {
      (await ownerDb.connect()).release();
      return { connection, ownerDb };
    } catch (error) {
      await ownerDb.end();
      if (
        (error as NodeJS.ErrnoException).code !== "ECONNREFUSED" ||
        index + 1 === hosts.length
      )
        throw error;
    }
  }
  throw refused;
}

it.skipIf(!databaseUrl)(
  "requires Pro before fixture A creates its already cloud-enabled organization",
  async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwk = {
      ...(await exportJWK(publicKey)),
      kid: "local-dev-fixture",
      alg: "RS256",
    };
    const connectionString = databaseUrl!;
    const { connection, ownerDb } =
      await connectDisposableDatabase(connectionString);
    const runtime = new pg.Pool({
      ...connection,
      options: "-c role=zeros_app",
      max: 3,
    });
    const unexpectedProviderRequests: string[] = [];
    const jwks = createServer((request, response) => {
      if (request.method !== "GET" || request.url !== "/jwks") {
        unexpectedProviderRequests.push(request.url ?? "");
        response.writeHead(404).end();
        return;
      }
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ keys: [jwk] }));
    });
    try {
      jwks.listen(0, "127.0.0.1");
      await once(jwks, "listening");
      await resetMigratedTestDatabase(ownerDb);
      const address = jwks.address();
      if (!address || typeof address === "string")
        throw Error("Missing loopback JWKS address");
      const identityOrigin = `http://127.0.0.1:${address.port}`;
      const preview = {
        kind: "preview",
        id: "a1234567",
        slot: "zd-1",
        lease: "123456789abc",
        commit: "a".repeat(40),
      } as const;
      const config: Config = {
        databaseUrl: connectionString,
        auth: {
          provider: "workos",
          issuer: `${identityOrigin}/user_management/client_web`,
          audience: PREVIEW_API_ORIGIN,
          webClientId: "client_web",
          desktopClientId: "client_desktop",
          jwksUrl: `${identityOrigin}/jwks`,
        },
        workos: {
          appOrigin: PREVIEW_APP_ORIGIN,
          opsOrigin: null,
          apiKey: "fixture-api-key",
          cookiePassword: "fixture-cookie-password".repeat(2),
          webhookSecret: "fixture-webhook-secret",
        },
        inviteLinkBase: `${PREVIEW_APP_ORIGIN}/invite`,
        port: 0,
        development: preview,
        deploymentChannel: "development",
        isProduction: false,
        feedback: null,
        github: null,
      };
      const app = createApp(config, runtime, { apiKey: null, from: null });

      const subject = "user_preview_fixture_a";
      const email = "zd-test-101@zeros.build";
      const signInHeaders = async (sub: string, email: string) => {
        const token = await new SignJWT({
          sid: `session_${sub}`,
          client_id: config.auth.desktopClientId,
          "https://zeros.build/email": email,
          "https://zeros.build/email_verified": true,
        })
          .setProtectedHeader({ alg: "RS256", kid: jwk.kid })
          .setIssuer(config.auth.issuer)
          .setAudience(config.auth.audience)
          .setSubject(sub)
          .setJti(`token_${sub}`)
          .setIssuedAt()
          .setExpirationTime("10m")
          .sign(privateKey);
        return {
          authorization: `Bearer ${token}`,
          [PREVIEW_LEASE_HEADER]: preview.lease,
        };
      };
      const headers = await signInHeaders(subject, email);
      const staleLease = await app.request("/v1/me", {
        headers: { ...headers, [PREVIEW_LEASE_HEADER]: "abcdef123456" },
      });
      expect(staleLease.status).toBe(410);
      expect(await staleLease.json()).toEqual({ error: "preview_lease_ended" });
      const createOrganization = () =>
        app.request("/v1/organizations", {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ name: "Fixture A Desktop Organization" }),
        });

      const before = await app.request("/v1/me", { headers });
      expect(before.status).toBe(200);
      const me = await before.json();
      expect(me).toMatchObject({
        user: { email, staffRole: null },
        capabilities: { pro: false, createOrganization: false },
        organizations: [
          {
            isPersonal: true,
            workspaceCapabilities: { local: true, cloud: false },
          },
        ],
      });
      const userId = me.user.id;
      const identity = await ownerDb.query(
        "SELECT provider_sub, status, email_verified_at FROM user_identities WHERE user_id=$1 AND provider='workos'",
        [userId],
      );
      expect(identity.rows).toEqual([
        {
          provider_sub: subject,
          status: "active",
          email_verified_at: expect.any(Date),
        },
      ]);
      const denied = await createOrganization();
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({
        error: { code: "pro_required" },
      });
      expect(
        (
          await ownerDb.query(
            "SELECT id FROM organizations WHERE created_by=$1 AND NOT is_personal",
            [userId],
          )
        ).rows,
      ).toEqual([]);

      await grantTestPro(ownerDb, userId);
      const created = await createOrganization();
      expect(created.status).toBe(201);
      const { organization } = await created.json();
      expect(organization).toMatchObject({
        isPersonal: false,
        role: "owner",
        workspaceCapabilities: { local: false, cloud: true },
        seat: "pro",
      });
      const id = organization.id;
      const ownership = await ownerDb.query(
        `SELECT o.id, o.created_by, o.is_personal, o.lifecycle_status, o.deleted_at,
              o.cloud_workspaces_allowed, cloud_organization_enabled(o) AS cloud_enabled, m.role
       FROM organizations o JOIN organization_members m ON m.org_id=o.id AND m.user_id=$2
       WHERE o.id=$1`,
        [id, userId],
      );
      expect(ownership.rows).toEqual([
        {
          id,
          created_by: userId,
          is_personal: false,
          lifecycle_status: "active",
          deleted_at: null,
          cloud_workspaces_allowed: true,
          cloud_enabled: true,
          role: "owner",
        },
      ]);
      expect(
        (
          await ownerDb.query(
            "SELECT actor_id FROM audit_log WHERE org_id=$1 AND action='organization.created'",
            [id],
          )
        ).rows,
      ).toEqual([{ actor_id: userId }]);
      expect(
        (
          await ownerDb.query(
            "SELECT external_id, state, workos_organization_id FROM workos_organization_links WHERE organization_id=$1",
            [id],
          )
        ).rows,
      ).toEqual([
        {
          external_id: id,
          state: "provisioning",
          workos_organization_id: null,
        },
      ]);
      expect(
        (
          await ownerDb.query(
            "SELECT payload FROM workos_command_outbox WHERE organization_id=$1 AND operation='organization.create'",
            [id],
          )
        ).rows,
      ).toEqual([
        { payload: { externalId: id, name: "Fixture A Desktop Organization" } },
      ]);

      const after = await app.request("/v1/me", { headers });
      expect(after.status).toBe(200);
      expect(await after.json()).toMatchObject({
        capabilities: { pro: true, createOrganization: true },
        organizations: [
          {
            isPersonal: true,
            workspaceCapabilities: { local: true, cloud: false },
          },
          organization,
        ],
      });
      const organizationPath = `/v1/organizations/${id}`;
      const detail = await app.request(organizationPath, { headers });
      expect(detail.status).toBe(200);
      expect(await detail.json()).toMatchObject({
        organization: {
          id,
          role: "owner",
          workspaceCapabilities: { local: false, cloud: true },
        },
      });
      const otherHeaders = await signInHeaders(
        "user_preview_fixture_b",
        "zd-test-102@zeros.build",
      );
      const other = await app.request(organizationPath, {
        headers: otherHeaders,
      });
      expect(other.status).toBe(404);
      expect(
        (
          await ownerDb.query(
            "SELECT org_id FROM organization_entitlements WHERE org_id=$1",
            [id],
          )
        ).rows,
      ).toEqual([]);
      expect(
        (
          await ownerDb.query(
            "SELECT org_id FROM cloud_workspace_entitlement_changes WHERE org_id=$1",
            [id],
          )
        ).rows,
      ).toEqual([]);
      expect(unexpectedProviderRequests).toEqual([]);
    } finally {
      await Promise.all([
        runtime.end(),
        ownerDb.end(),
        new Promise<void>((resolve) => jwks.close(() => resolve())),
      ]);
    }
  },
);
