import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";
import { generateKeyPair, SignJWT } from "jose";
import pg from "pg";
import { expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { WorkerTokenVerifier } from "../../cloud-worker/src/worker-auth.js";
import { resolveAuthenticatedUser, type AuthedUser } from "./auth.js";
import { HttpError } from "./authz.js";
import { executionFixture } from "./cloud/execution/test-fixture.js";
import { CLOUD_V2_BRIDGE_PROTOCOL, CloudV2Relay } from "./cloud/relay.js";
import { hashCloudV2Token } from "./cloud/tokens.js";
import { CloudV2WorkerSigner } from "./cloud/worker-auth.js";
import { bearerToken } from "./workos-desktop-revocation.js";

const directory = process.env.PROTECTED_RELAY_INTERNAL_DIR;
const adminUrl = process.env.PROTECTED_RELAY_ADMIN_URL;
const productUrl = process.env.TEST_DATABASE_URL;
const proofHex = () => randomBytes(32).toString("hex");
const fixtureA = { subject: "user_ProtectedA", email: "zd-test-991@zeros.build" };
const fixtureB = { subject: "user_ProtectedB", email: "zd-test-992@zeros.build" };
const sessions = { outgoing: "session_Output", incoming: "session_Input", rollover: "session_Rollover",
  all: "session_AlsoAll", b: "session_Second", fresh: "session_Fresh" };
const internalRevision = "c56c80d551c61fd8c90e7d7da354c4af3e754ca6";
const preview = "protect1", branch = "physical_branch_1";
const rolloverProtocol = "zeros.cloud.v2.client-token-rollover-v1";

function localUrl(value: string, database: RegExp) {
  const url = new URL(value);
  if (url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1" || !database.test(url.pathname) || url.search || url.hash)
    throw Error("Use disposable loopback rehearsal databases");
  return url;
}

it.skipIf(!directory || !adminUrl || !productUrl)(
  "gates protected ticket issuance, upgrade, rollover and live relay frames against Internal v3 denial",
  async () => {
    const realFetch = globalThis.fetch;
    const postgres = new pg.Client({ connectionString: localUrl(adminUrl!, /^\/postgres$/).href });
    const product = new pg.Pool({ connectionString: localUrl(productUrl!, /^\/zeros_protected_product_[0-9]+_test$/).href, statement_timeout: 4000 });
    const suffix = randomBytes(6).toString("hex"), database = "zeros_protected_internal_" + suffix;
    const roles = { writer: "protected_writer_" + suffix, reader: "protected_reader_" + suffix, preview: "ordinary_preview_" + suffix };
    const pools = [product], httpServers: Server[] = [], clients: WebSocket[] = [];
    let created = false, bindingsCreated = false, workerServer: WebSocketServer | undefined, relay: CloudV2Relay | undefined;
    let execution: Awaited<ReturnType<typeof executionFixture>> | undefined;
    const listen = async (server: Server) => {
      httpServers.push(server);
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    };
    try {
      expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: directory!, encoding: "utf8" }).trim()).toBe(internalRevision);
      const fromInternal = (file: string) => import(/* @vite-ignore */ pathToFileURL(join(directory!, "dist", file + ".js")).href);
      const [{ migrate }, { devWorkos }, { workosDevVariables: vars }, { expectedDevAudience: audience },
        { deriveDevWorkOSProof }, { devWorkOSIdentityRoute, verifyDevWorkOSIdentity },
        { devWorkOSRevocationRoute, devWorkOSSessionDenied }, { internalOpsServer, policySchema }, { postgresStore }] =
        await Promise.all(["migrate", "dev-workos", "dev-connection-checks", "dev-workos-claims",
          "dev-router-proof", "dev-workos-identity", "dev-workos-revocation", "server", "store"].map(fromInternal));
      await postgres.connect();
      await postgres.query("CREATE DATABASE " + database);
      created = true;
      const internalUrl = new URL(adminUrl!);
      internalUrl.pathname = "/" + database;
      const internal = new pg.Pool({ connectionString: internalUrl.href, statement_timeout: 4000 });
      pools.push(internal);
      const schema = await internal.connect();
      const passwords = Object.values(roles).map(() => proofHex());
      try {
        await migrate(schema, undefined, () => {});
        await schema.query(await readFile(join(directory!, "test-support/dev-workos-revocation.sql"), "utf8"));
        for (const [index, role] of Object.values(roles).entries())
          await schema.query(`CREATE ROLE ${role} LOGIN PASSWORD '${passwords[index]}'`);
        await schema.query(`
          GRANT USAGE ON SCHEMA internal TO ${roles.writer};
          GRANT SELECT ON internal.dev_previews, internal.dev_workos_fixtures, internal.dev_resources TO ${roles.writer};
          GRANT UPDATE (updated_at) ON internal.dev_previews TO ${roles.writer};
          GRANT UPDATE (email) ON internal.dev_workos_fixtures TO ${roles.writer};
          GRANT UPDATE (state) ON internal.dev_resources TO ${roles.writer};
          GRANT SELECT, INSERT, UPDATE ON internal.dev_workos_revocations TO ${roles.writer};
          GRANT USAGE ON SCHEMA dev_authority TO ${roles.reader};
          GRANT EXECUTE ON FUNCTION dev_authority.session_denied(text,uuid,text,text,text,text) TO ${roles.reader};
        `);
      } finally { schema.release(); }
      const login = (role: keyof typeof roles, url = internalUrl) => {
        const address = new URL(url);
        address.username = roles[role];
        address.password = passwords[Object.keys(roles).indexOf(role)]!;
        const pool = new pg.Pool({ connectionString: address.href, statement_timeout: 4000, connectionTimeoutMillis: 2000 });
        pools.push(pool);
        return pool;
      };
      const writer = login("writer"), ordinary = login("preview"), ordinaryProduct = login("preview", new URL(productUrl!));
      let reader = login("reader");
      const denialSQL = "SELECT dev_authority.session_denied($1,$2,$3,$4,$5,$6) AS denied";
      const owner = randomUUID(), generation = randomUUID(), slot = "zd-" + preview;
      const serviceKey = proofHex(), ingressKey = proofHex(), routerKey = proofHex();
      const previewProof = deriveDevWorkOSProof(routerKey, preview, generation);
      const connector = randomUUID(), providerKey = proofHex();
      await internal.query("INSERT INTO internal.principals(id,role_id) VALUES($1,'owner')", [owner]);
      await internal.query(`INSERT INTO internal.dev_previews(id,branch,commit_sha,mode,status,owner_principal_id,expires_at,max_expires_at,railway_slot,lease_generation)
        VALUES($1,'synthetic',repeat('a',40),'standard','ready',$2,clock_timestamp()+interval '1 hour',clock_timestamp()+interval '2 hours',$3,$4)`,
      [preview, owner, slot, generation]);
      await internal.query("INSERT INTO internal.dev_workos_fixtures(preview_id,email,second_email) VALUES($1,$2,$3)", [preview, fixtureA.email, fixtureB.email]);
      await internal.query("INSERT INTO internal.dev_resources(preview_id,provider,kind,name,provider_id,state) VALUES($1,'planetscale','branch',$2,$3,'created')",
        [preview, slot, branch]);
      await expect(ordinary.query(denialSQL, [preview, generation, branch, fixtureA.email, fixtureA.subject, sessions.outgoing]))
        .rejects.toMatchObject({ code: "42501" });
      await expect(reader.query("UPDATE internal.dev_workos_revocations SET denied=true")).rejects.toMatchObject({ code: "42501" });

      const key = await generateKeyPair("RS256");
      const verify = verifyDevWorkOSIdentity(async () => key.publicKey) as
        (token: string) => Promise<{ subject: string; email: string; sessionId: string; expiresAt: number }>;
      const sign = (fixture: typeof fixtureA, session: string, lifetime = "5m") => new SignJWT({
        sid: session, client_id: vars.AUTH_DESKTOP_CLIENT_ID,
        "https://zeros.build/email": fixture.email, "https://zeros.build/email_verified": true,
      }).setProtectedHeader({ alg: "RS256" }).setIssuer(vars.AUTH_ISSUER).setAudience(audience)
        .setSubject(fixture.subject).setJti(randomUUID()).setIssuedAt().setExpirationTime(lifetime).sign(key.privateKey);
      const active = new Map([[sessions.outgoing, fixtureA.subject], [sessions.incoming, fixtureA.subject],
        [sessions.rollover, fixtureA.subject], [sessions.all, fixtureA.subject], [sessions.b, fixtureB.subject]]);
      const providerWrites: string[] = [];
      let lose = "";
      const provider: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        if (url.origin !== "https://api.workos.com" || new Headers(init?.headers).get("authorization") !== "Bearer " + providerKey)
          throw Error("Unexpected simulated provider request");
        for (const { subject, email } of [fixtureA, fixtureB]) {
          const external_id = "zeros-dev-" + preview + "-" + email.split("@")[0];
          if (url.pathname === "/user_management/users/external_id/" + external_id && init?.method === "GET")
            return Response.json({ id: subject, email, external_id, email_verified: true, created_at: "2026-01-01T00:00:00Z" });
          if (url.pathname === "/user_management/users/" + subject + "/sessions" && init?.method === "GET")
            return Response.json({ data: [...active].filter(([, owner]) => owner === subject)
              .map(([id, user_id]) => ({ object: "session", id, user_id, status: "active" })), list_metadata: { after: null } });
        }
        if (url.pathname === "/user_management/sessions/revoke" && init?.method === "POST") {
          const { session_id } = JSON.parse(String(init.body));
          providerWrites.push(session_id);
          active.delete(session_id);
          if (session_id === lose) throw Error("Simulated lost provider reply");
          return new Response(null, { status: 204 });
        }
        throw Error("Unexpected simulated WorkOS operation");
      };
      const workos = devWorkos(internal, { resolveDev: async () => ({
        generation: connector, open: () => ({ WORKOS_DEV_API_KEY: providerKey }),
      }) }, provider);
      const gateway = internalOpsServer(
        policySchema.parse({ origin: "https://internal.zeros.build", issuer: "https://fixture.cloudflareaccess.com", audience: "a".repeat(64) }),
        { alpha: {}, production: {} }, postgresStore(internal), {
          originCheck: { secret: ingressKey, enforce: true },
          devWorkOSIdentity: devWorkOSIdentityRoute(internal, async () => routerKey, workos, verify, devWorkOSSessionDenied),
          devWorkOSRevocation: devWorkOSRevocationRoute(writer, async () => routerKey, workos, serviceKey, verify),
        },
      );
      const internalOrigin = await listen(createServer(getRequestListener(gateway.fetch)));
      const internalRequest = (path: string, token: string, body?: object, service = serviceKey) =>
        realFetch(internalOrigin + "/dev-workos/v1/" + path, {
          headers: { authorization: "Bearer " + token, "x-zeros-origin": ingressKey, "x-zeros-preview-id": preview,
            "x-zeros-preview-workos-proof": previewProof, ...(body && { "x-zeros-revocation-service": service, "content-type": "application/json" }) },
          ...(body && { method: "POST", body: JSON.stringify(body) }),
        });

      const f = execution = await executionFixture(product);
      for (const [user, fixture] of [[f.creator, fixtureA], [f.viewer, fixtureB]] as const) {
        await product.query("UPDATE users SET email=$2 WHERE id=$1", [user.id, fixture.email]);
        await product.query("UPDATE user_identities SET provider_sub=$2,email_at_link=$3,email_verified_at=clock_timestamp() WHERE user_id=$1 AND provider='workos'",
          [user.id, fixture.subject, fixture.email]);
      }
      await f.activate();
      expect((await f.hello()).status).toBe(200);
      const workspace = f.workspace.id, store = f.cp.store;
      await product.query("UPDATE cloud_v2_workspaces SET state='running' WHERE id=$1", [workspace]);
      // This database is held by the protected composition. Preview code has its own login.
      await product.query(`CREATE SCHEMA protected_relay;
        REVOKE ALL ON SCHEMA protected_relay FROM PUBLIC;
        CREATE TABLE protected_relay.bindings (
          workspace uuid NOT NULL, sid text NOT NULL, preview text NOT NULL, generation uuid NOT NULL,
          branch text NOT NULL, email text NOT NULL, subject text NOT NULL, PRIMARY KEY(workspace,sid)
        )`);
      bindingsCreated = true;
      await expect(ordinaryProduct.query("SELECT * FROM protected_relay.bindings")).rejects.toMatchObject({ code: "42501" });
      await expect(ordinaryProduct.query("SELECT * FROM public.cloud_v2_tokens")).rejects.toMatchObject({ code: "42501" });
      const decide = async (values: string[]) => (await reader.query<{ denied: boolean | null }>(denialSQL, values)).rows[0]?.denied === false;
      const protectedDesktopSessions = async (workspaceId: string, ids: readonly string[]) => {
        const { rows } = await product.query<{ sid: string; email: string; subject: string }>(
          `SELECT sid,email,subject FROM protected_relay.bindings
           WHERE workspace=$1 AND sid=ANY($2::text[]) AND preview=$3 AND generation=$4 AND branch=$5`,
          [workspaceId, ids, preview, generation, branch]);
        if (!rows.length) return [];
        const allowed = await reader.query<{ sid: string }>(
          `SELECT sid FROM unnest($4::text[], $5::text[], $6::text[]) AS binding(sid,email,subject)
           WHERE dev_authority.session_denied($1,$2,$3,email,subject,sid) IS FALSE`,
          [preview, generation, branch, rows.map(row => row.sid), rows.map(row => row.email), rows.map(row => row.subject)]);
        return allowed.rows.map(row => row.sid);
      };
      const ticketService = new Hono();
      ticketService.onError((error, c) => c.body(null, error instanceof HttpError ? error.status : 503));
      ticketService.post("/v1/cloud-v2/workspaces/:id/connect", async c => {
        const token = bearerToken(c.req.raw);
        const instance = c.req.header("x-zeros-client-instance");
        if (!token || c.req.param("id") !== workspace || !instance) return c.body(null, 403);
        const identity = await verify(token).catch(() => null);
        if (!identity) return c.body(null, 403);
        const values = [preview, generation, branch, identity.email, identity.subject, identity.sessionId];
        if (!await decide(values) || (await internalRequest("identity", token)).status !== 204) return c.body(null, 403);
        const user: AuthedUser = await resolveAuthenticatedUser(product, {
          provider: "workos", providerSubject: identity.subject, email: identity.email, displayName: null, avatarUrl: null,
          session: { id: identity.sessionId, clientKind: "desktop", authTime: null, tokenExpiresAt: identity.expiresAt },
        });
        const immutable = await product.query(`INSERT INTO protected_relay.bindings(workspace,sid,preview,generation,branch,email,subject)
          VALUES($1,$7,$2,$3,$4,$5,$6)
          ON CONFLICT (workspace,sid) DO UPDATE SET sid=EXCLUDED.sid
          WHERE (bindings.preview,bindings.generation,bindings.branch,bindings.email,bindings.subject)=
            (EXCLUDED.preview,EXCLUDED.generation,EXCLUDED.branch,EXCLUDED.email,EXCLUDED.subject)`,
        [workspace, ...values]);
        if (!immutable.rowCount) return c.body(null, 403);
        const ticket = await f.cp.execution.clients.ticket(workspace, user, false, instance);
        if (!await decide(values)) return c.body(null, 403);
        return c.json(ticket);
      });

      const portToken = proofHex(), workerKey = generateKeyPairSync("ed25519").privateKey;
      const signer = new CloudV2WorkerSigner(workerKey.export({ type: "pkcs8", format: "der" }).toString("base64"));
      const workerVerifier = new WorkerTokenVerifier({ workspaceId: workspace, bootId: f.boot, publicKeys: signer.publicKeys });
      const loopbackWorker = workerServer = new WebSocketServer({ port: 0, host: "127.0.0.1",
        verifyClient: ({ req }) => req.headers.cookie === "_port_auth=" + portToken && workerVerifier.accept(req.headers["x-zeros-worker-auth"]),
        handleProtocols: () => "zeros.cloud.v2.worker" });
      loopbackWorker.on("headers", headers => headers.push("X-Zeros-Worker-Features: " + f.features));
      await once(loopbackWorker, "listening");
      const workerAddress = "http://127.0.0.1:" + (loopbackWorker.address() as AddressInfo).port;
      let carrier: WebSocket | undefined;
      const workerFrames: Array<{ t: string; clientId?: string; frame?: { id: string } }> = [];
      loopbackWorker.on("connection", ws => { carrier = ws; ws.on("message", raw => workerFrames.push(JSON.parse(String(raw)))); });
      const startRelay = () => new CloudV2Relay({
        protectedDesktopSessions, store, execution: f.cp.execution,
        config: async workspace => ({ t: "config", loginRevision: "0", actingUser: 1, agents: {},
          workspace: { id: workspace.id, organizationId: workspace.organizationId, checkoutPath: "/home/user/example/project",
            repository: workspace.repository, branch: workspace.branch, baseBranch: workspace.baseBranch } }),
        workerRoute: async id => {
          const route = await store.workerRoute(id);
          return route ? { ...route, url: workerAddress, token: portToken, bootId: f.boot } : null;
        },
        mintWorkerToken: (workspaceId, bootId) => signer.mint(workspaceId, bootId),
        wake: async () => {}, answerOffline: async () => null,
        logger: console,
      });
      relay = startRelay();
      const edge = createServer(getRequestListener(ticketService.fetch));
      edge.on("upgrade", (req, socket, head) => { if (!relay?.handleUpgrade(req, socket, head)) socket.destroy(); });
      const edgeOrigin = await listen(edge);
      const issueRequest = (token: string, instance = randomUUID()) => realFetch(edgeOrigin + "/v1/cloud-v2/workspaces/" + workspace + "/connect", {
        method: "POST", headers: { authorization: "Bearer " + token, "x-zeros-client-instance": instance },
      });
      const issue = async (token: string, instance?: string) => {
        const response = await issueRequest(token, instance);
        expect(response.status).toBe(200);
        return (await response.json()).token as string;
      };
      const dial = (ticket: string) => {
        const ws = new WebSocket(edgeOrigin.replace("http:", "ws:") + "/v2/cloud/workspaces/" + workspace + "/bridge",
          [CLOUD_V2_BRIDGE_PROTOCOL, "ticket." + ticket, rolloverProtocol]);
        const messages: Array<{ type: string; id?: string; requestId?: string; expiresAt?: number }> = [];
        clients.push(ws); ws.on("error", () => {});
        ws.on("message", raw => messages.push(JSON.parse(String(raw))));
        return { ws, messages };
      };
      const connect = async (ticket: string) => {
        const openCount = workerFrames.filter(frame => frame.t === "open").length;
        const client = dial(ticket);
        await once(client.ws, "open");
        await expect.poll(() => workerFrames.filter(frame => frame.t === "open").length).toBe(openCount + 1);
        return client;
      };
      const rejected = async (ticket: string) => {
        const { ws } = dial(ticket);
        const [code] = await once(ws, "unexpected-response").then(([, response]) => {
          response.resume();
          return [response.statusCode];
        });
        expect(code).toBe(401);
      };
      const send = (ws: WebSocket, id: string) => ws.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id, op: "git.status" }));
      const output = (id: string) => carrier!.send(JSON.stringify({ t: "frame", clientId: "*", frame: { type: "ENGINE_READY", id } }));
      const signOut = (token: string, scope: "current" | "all", phase: "prepare" | "complete", plan_id?: string, service?: string) =>
        internalRequest("desktop-revoke", token, { version: 3, scope, phase, ...(plan_id && { plan_id }) }, service);

      const outToken = await sign(fixtureA, sessions.outgoing), inToken = await sign(fixtureA, sessions.incoming);
      const renewToken = await sign(fixtureA, sessions.rollover), bToken = await sign(fixtureB, sessions.b);
      expect((await issueRequest(previewProof)).status).toBe(403);
      const workerWithoutProof = new WebSocket(workerAddress.replace("http:", "ws:") + "/v2/worker/bridge", "zeros.cloud.v2.worker");
      clients.push(workerWithoutProof);
      workerWithoutProof.on("error", () => {});
      const [, refusedWorker] = await once(workerWithoutProof, "unexpected-response");
      refusedWorker.resume();
      expect(refusedWorker.statusCode).toBe(401);
      const stale = await issue(outToken);
      const outgoing = await connect(await issue(outToken)), incoming = await connect(await issue(inToken));
      const instance = randomUUID(), rollover = await connect(await issue(renewToken, instance));
      const siblingTicket = await issue(bToken);
      const sibling = await connect(siblingTicket);
      await rejected(siblingTicket);
      const renewedToken = await sign(fixtureA, sessions.rollover, "8m");
      const renewal = await issue(renewedToken, instance), renewalId = randomUUID();
      rollover.ws.send(JSON.stringify({ type: "CLOUD_CONNECTION_RENEW", id: renewalId, ticket: renewal }));
      await expect.poll(() => rollover.messages.find(message => message.requestId === renewalId))
        .toMatchObject({ type: "CLOUD_CONNECTION_RENEWED", expiresAt: (await verify(renewedToken)).expiresAt * 1000 });
      const blockedRenewal = await issue(await sign(fixtureA, sessions.rollover, "11m"), instance);
      send(incoming.ws, "allowed-in");
      await expect.poll(() => workerFrames.some(frame => frame.frame?.id === "allowed-in")).toBe(true);
      output("allowed-out");
      await expect.poll(() => outgoing.messages.some(frame => frame.id === "allowed-out")).toBe(true);

      expect((await signOut(outToken, "current", "prepare", undefined, previewProof)).status).toBe(403);
      const prepared = await signOut(outToken, "current", "prepare");
      expect(prepared.status).toBe(200);
      const currentPlan = (await prepared.json()).plan_id;
      lose = sessions.outgoing;
      expect((await signOut(outToken, "current", "complete", currentPlan)).status).toBe(503);
      const outgoingClosed = once(outgoing.ws, "close");
      output("denied-out");
      expect((await outgoingClosed)[0]).toBe(4001);
      await expect.poll(() => sibling.messages.some(frame => frame.id === "denied-out")).toBe(true);
      expect(outgoing.messages.some(frame => frame.id === "denied-out")).toBe(false);
      expect(incoming.ws.readyState).toBe(WebSocket.OPEN);
      await rejected(stale);
      expect((await issueRequest(outToken)).status).toBe(403);
      expect(await (await signOut(outToken, "current", "complete", currentPlan)).json()).toEqual({ revoked: 1 });

      const second = await signOut(inToken, "current", "prepare");
      expect(second.status).toBe(200);
      expect(await (await signOut(inToken, "current", "complete", (await second.json()).plan_id)).json()).toEqual({ revoked: 1 });
      const incomingClosed = once(incoming.ws, "close");
      send(incoming.ws, "denied-in");
      expect((await incomingClosed)[0]).toBe(4001);
      expect(workerFrames.some(frame => frame.frame?.id === "denied-in")).toBe(false);
      expect(rollover.ws.readyState).toBe(WebSocket.OPEN);

      const all = await signOut(renewToken, "all", "prepare");
      expect(all.status).toBe(200);
      const allPlan = (await all.json()).plan_id;
      const staleAll = await issue(await sign(fixtureA, sessions.all));
      active.set(sessions.fresh, fixtureA.subject);
      expect((await signOut(renewToken, "all", "complete", allPlan)).status).toBe(503);
      const rolloverClosed = once(rollover.ws, "close"), blockedRenewalId = randomUUID();
      rollover.ws.send(JSON.stringify({ type: "CLOUD_CONNECTION_RENEW", id: blockedRenewalId, ticket: blockedRenewal }));
      expect((await rolloverClosed)[0]).toBe(4001);
      expect(rollover.messages.some(frame => frame.requestId === blockedRenewalId)).toBe(false);
      expect((await product.query("SELECT used_at FROM cloud_v2_tokens WHERE token_hash=$1",
        [hashCloudV2Token(blockedRenewal)])).rows).toEqual([{ used_at: null }]);
      expect(sibling.ws.readyState).toBe(WebSocket.OPEN);
      expect((await signOut(renewToken, "all", "complete", allPlan)).status).toBe(503);
      expect(providerWrites.toSorted()).toEqual([sessions.outgoing, sessions.incoming, sessions.rollover, sessions.all].toSorted());
      expect((await product.query("SELECT status FROM auth_sessions WHERE provider_session_id=ANY($1::text[]) ORDER BY provider_session_id",
        [[sessions.outgoing, sessions.incoming, sessions.rollover, sessions.all]])).rows).toEqual(
        Array.from({ length: 4 }, () => ({ status: "active" })),
      );

      await internal.query("UPDATE internal.dev_resources SET provider_id='replaced' WHERE preview_id=$1", [preview]);
      expect((await issueRequest(bToken)).status).toBe(403);
      await internal.query("UPDATE internal.dev_resources SET provider_id=$2 WHERE preview_id=$1", [preview, branch]);
      const siblingClosed = once(sibling.ws, "close");
      await reader.end(); pools.splice(pools.indexOf(reader), 1);
      expect((await issueRequest(bToken)).status).toBe(503);
      output("unavailable-out");
      expect((await siblingClosed)[0]).toBe(1013);
      expect(sibling.messages.some(frame => frame.id === "unavailable-out")).toBe(false);
      relay.close();
      reader = login("reader");
      relay = startRelay();
      await rejected(staleAll);
      const again = await connect(await issue(bToken));
      const fresh = await connect(await issue(await sign(fixtureA, sessions.fresh)));
      output("after-restart");
      await expect.poll(() => [again, fresh].every(client => client.messages.some(frame => frame.id === "after-restart"))).toBe(true);

      const freshClosed = once(fresh.ws, "close");
      await reader.end(); pools.splice(pools.indexOf(reader), 1);
      send(fresh.ws, "unavailable-in");
      expect((await freshClosed)[0]).toBe(1013);
      expect(workerFrames.some(frame => frame.frame?.id === "unavailable-in")).toBe(false);
    } finally {
      for (const ws of clients) ws.terminate();
      relay?.close();
      for (const ws of workerServer?.clients ?? []) ws.terminate();
      if (workerServer) await new Promise<void>(resolve => workerServer!.close(() => resolve()));
      await execution?.close();
      await Promise.all(httpServers.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
      if (bindingsCreated) await product.query("DROP SCHEMA protected_relay CASCADE");
      await Promise.all(pools.map(pool => pool.end()));
      if (created) {
        await postgres.query("DROP DATABASE " + database + " WITH (FORCE)");
        for (const role of Object.values(roles)) await postgres.query("DROP ROLE IF EXISTS " + role);
      }
      await postgres.end();
      vi.unstubAllGlobals();
    }
  },
  60_000,
);
