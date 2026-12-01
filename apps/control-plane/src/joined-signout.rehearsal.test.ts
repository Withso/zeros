import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import pg from "pg";
import { expect, it, vi } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { createApp } from "./app.js";
import { resolveAuthenticatedUser } from "./auth.js";
import { CLOUD_V2_BRIDGE_PROTOCOL, CloudV2Relay } from "./cloud/relay.js";
import { CloudV2Store } from "./cloud/store.js";
import { loadConfig } from "./config.js";
import { grantTestPro } from "./test-pro.js";

const internalDir = process.env.JOINED_INTERNAL_DIR;
const databaseUrl = process.env.TEST_DATABASE_URL;
const adminUrl = process.env.JOINED_INTERNAL_ADMIN_URL;
function localDatabase(value: string, pathname: RegExp) {
  const url = new URL(value);
  if (url.hostname !== "127.0.0.1" || !pathname.test(url.pathname) || url.search)
    throw Error("Use disposable loopback databases");
  return url;
}

it.skipIf(!internalDir || !databaseUrl || !adminUrl)(
  "joins Product sign-out and strict relay with Internal identity and provider confirmation",
  async () => {
    const productPoolConfig = {
      connectionString: localDatabase(databaseUrl!, /^\/zeros_joined_product_[0-9]+$/).href,
      statement_timeout: 5_000,
    };
    const productPool = new pg.Pool(productPoolConfig);
    const admin = new pg.Client({ connectionString: localDatabase(adminUrl!, /^\/postgres$/).href });
    const internalDatabase = "zeros_joined_internal_" + process.pid;
    const internalUrl = new URL(adminUrl!);
    internalUrl.pathname = "/" + internalDatabase;
    const internalPoolConfig = { connectionString: internalUrl.href, statement_timeout: 5_000 };
    const internalPool = new pg.Pool(internalPoolConfig);
    const pools = [productPool, internalPool];
    let internalCreated = false;
    const servers: Server[] = [];
    const sockets: WebSocket[] = [];
    let workerServer: WebSocketServer | undefined;
    let relay: CloudV2Relay | undefined;
    const realFetch = globalThis.fetch;
    try {
      const fromInternal = (name: string) => import(/* @vite-ignore */ pathToFileURL(join(internalDir!, "dist", name + ".js")).href);
      const [
        { migrate }, { connections }, { masterKeys }, { workosDevVariables: vars }, { expectedDevAudience: audience },
        { deriveDevWorkOSProof }, { devWorkos }, { devWorkOSIdentityRoute, verifyDevWorkOSIdentity },
        { devWorkOSRevocationRoute, devWorkOSSessionDenied }, { internalOpsServer, policySchema }, { postgresStore },
      ] = await Promise.all([
        "migrate", "connections", "connection-crypto", "dev-connection-checks", "dev-workos-claims",
        "dev-router-proof", "dev-workos", "dev-workos-identity", "dev-workos-revocation", "server", "store",
      ].map(fromInternal));
      await admin.connect();
      await admin.query("CREATE DATABASE " + internalDatabase);
      internalCreated = true;
      const schemaClient = await internalPool.connect();
      try {
        await migrate(schemaClient, undefined, () => {});
        await schemaClient.query(await readFile(join(internalDir!, "test-support/dev-workos-revocation.sql"), "utf8"));
      } finally { schemaClient.release(); }
      const preview = "fixture1", slot = "zd-" + preview, generation = randomUUID(), operator = randomUUID();
      const lease = generation.replaceAll("-", "").slice(0, 12);
      const routerSecret = randomBytes(32).toString("hex"), origin = randomBytes(32).toString("hex");
      const proof = deriveDevWorkOSProof(routerSecret, preview, generation);
      const a = { id: "user_FixtureA", email: "zd-test-101@zeros.build" };
      const b = { id: "user_FixtureB", email: "zd-test-102@zeros.build" };
      const [current, next, other, untouched, concurrent, fresh] =
        ["session_Current", "session_Next", "session_Other", "session_Untouched", "session_Concurrent", "session_Fresh"] as const;
      await internalPool.query("INSERT INTO internal.principals(id,role_id) VALUES($1,'owner')", [operator]);
      await internalPool.query(
        `INSERT INTO internal.dev_previews(id,branch,commit_sha,mode,status,owner_principal_id,expires_at,max_expires_at,railway_slot,lease_generation)
         VALUES($1,'synthetic',repeat('a',40),'standard','ready',$2,now()+interval '1 hour',now()+interval '2 hours',$3,$4)`,
        [preview, operator, slot, generation],
      );
      await internalPool.query("INSERT INTO internal.dev_workos_fixtures(preview_id,email,second_email) VALUES($1,$2,$3)", [preview, a.email, b.email]);
      const master = randomBytes(32).toString("hex");
      const providerKey = randomBytes(32).toString("hex");
      const ring = masterKeys(master);
      const sealed = ring.seal("workos_dev", { WORKOS_DEV_API_KEY: providerKey }, ring.version, "dev");
      await internalPool.query(
        `INSERT INTO internal.connections(connector,environment,name,state,ciphertext,nonce,auth_tag,key_version,fingerprint,check_result)
         VALUES('workos_dev','dev','synthetic','active',$1,$2,$3,$4,$5,'ok')`,
        [sealed.ciphertext, sealed.nonce, sealed.auth_tag, sealed.key_version, sealed.fingerprint],
      );
      const keys = await generateKeyPair("RS256");
      const jwk = { ...await exportJWK(keys.publicKey), kid: "joined-test", alg: "RS256" };
      async function listen(server: Server) {
        servers.push(server);
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        return (server.address() as AddressInfo).port;
      }
      const jwksPort = await listen(createServer((_req, res) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ keys: [jwk] }));
      }));
      const sign = (user: typeof a, sid: string) => new SignJWT({
        sid, client_id: vars.AUTH_DESKTOP_CLIENT_ID,
        "https://zeros.build/email": user.email, "https://zeros.build/email_verified": true,
      }).setProtectedHeader({ alg: "RS256", kid: jwk.kid }).setIssuer(vars.AUTH_ISSUER).setAudience(audience)
        .setSubject(user.id).setJti(randomUUID()).setIssuedAt().setExpirationTime("5m").sign(keys.privateKey);
      const signIns = [[a, current], [a, next], [a, other], [b, untouched], [a, concurrent], [a, fresh]] as const;
      const tokens = new Map<string, string>(await Promise.all(signIns.map(async ([user, sid]) => [sid, await sign(user, sid)] as const)));
      const active = new Map([[current, a.id], [next, a.id], [other, a.id], [untouched, b.id]]);
      const writes: string[] = [];
      let exerciseRotation = true;
      let rotationResult: string | undefined;
      let forcedPartial = true;
      let productDeniedAtDispatch = false;
      const provider: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        if (url.origin !== "https://api.workos.com" ||
            new Headers(init?.headers).get("authorization") !== "Bearer " + providerKey)
          throw Error("Unexpected mock provider request");
        for (const user of [a, b]) {
          const external = "zeros-dev-" + preview + "-" + user.email.split("@")[0];
          if (url.pathname === "/user_management/users/external_id/" + external && init?.method === "GET") {
            return Response.json({ ...user, external_id: external, created_at: "2026-01-01T00:00:00Z", email_verified: true });
          }
          if (url.pathname === "/user_management/users/" + user.id + "/sessions" && init?.method === "GET") {
            const data = [...active].filter(([, sub]) => sub === user.id)
              .map(([id, user_id]) => ({ object: "session", id, user_id, status: "active" }));
            return Response.json({ data, list_metadata: { after: null } });
          }
        }
        if (url.pathname === "/user_management/sessions/revoke" && init?.method === "POST") {
          const { session_id: sid } = JSON.parse(String(init.body));
          writes.push(sid);
          if (exerciseRotation) {
            exerciseRotation = false;
            const rotation = await internalPool.connect();
            try {
              await rotation.query("BEGIN");
              await rotation.query("SET LOCAL lock_timeout = '150ms'");
              await rotation.query("UPDATE internal.connections SET generation=gen_random_uuid() WHERE connector='workos_dev' AND environment='dev'");
              rotationResult = "rotation_was_allowed";
            } catch (error) {
              rotationResult = (error as { code?: string }).code;
            } finally {
              await rotation.query("ROLLBACK");
              rotation.release();
            }
            productDeniedAtDispatch = (await productPool.query(
              "SELECT 1 FROM auth_sessions WHERE provider_session_id=$1 AND status='revoked'", [sid],
            )).rowCount === 1;
          }
          if (sid === other && forcedPartial) {
            forcedPartial = false;
            throw Error("Synthetic provider temporary rejection");
          }
          active.delete(sid);
          if (sid === next) throw Error("Synthetic reply lost after provider mutation");
          return new Response(null, { status: 204 });
        }
        throw Error("Unexpected mock provider request");
      };
      const verify = verifyDevWorkOSIdentity(async () => keys.publicKey);
      const startGateway = (db: pg.Pool) => {
        const registry = connections(db, { OPS_MASTER_KEY: master }, "https://internal.zeros.build", provider);
        const workos = devWorkos(db, registry, provider);
        return internalOpsServer(
          policySchema.parse({ origin: "https://internal.zeros.build", issuer: "https://fixture.cloudflareaccess.com", audience: "a".repeat(64) }),
          { alpha: {}, production: {} }, postgresStore(db), {
            originCheck: { secret: origin, enforce: true },
            devWorkOSIdentity: devWorkOSIdentityRoute(db, async () => routerSecret, workos, verify, devWorkOSSessionDenied),
            devWorkOSRevocation: devWorkOSRevocationRoute(db, async () => routerSecret, workos, verify),
          },
        );
      };
      let gateway = startGateway(internalPool);
      let drop: "prepare-response" | "complete-request" | "complete-response" | undefined;
      // Model the trusted ingress hop in-process and prohibit all external I/O.
      const ingress: typeof fetch = async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (url.origin === "http://127.0.0.1:" + jwksPort) return realFetch(request);
        if (url.origin !== "https://internal.zeros.build") throw Error("External network is disabled");
        request.headers.set("x-zeros-origin", origin);
        const phase = request.method === "POST" ? (await request.clone().json()).phase : undefined;
        if (drop === "complete-request" && phase === "complete") throw Error("Synthetic complete request loss");
        const response: Response = await gateway.request(request);
        if (drop === phase + "-response") throw Error("Synthetic " + phase + " response loss");
        return response;
      };
      vi.stubGlobal("fetch", ingress);
      const config = loadConfig({
        NODE_ENV: "production", HOST: "0.0.0.0", PORT: "8080",
        DATABASE_URL: "postgresql://pscale_api_runtime.zdjoin9876:synthetic@aws-eu-central-1-1.pg.psdb.cloud:5432/postgres?sslmode=verify-full",
        DATABASE_MIGRATIONS_ON_BOOT: "false",
        RAILWAY_PROJECT_ID: "eb9b82dc-f117-48f1-8806-e63e9d2984c6", RAILWAY_ENVIRONMENT_NAME: slot,
        ZEROS_DEV_ENVIRONMENT: "preview", ZEROS_PREVIEW_ID: preview, ZEROS_PREVIEW_LEASE: lease,
        ZEROS_PREVIEW_COMMIT: "a".repeat(40), ZEROS_PREVIEW_ROUTER_PROOF: "b".repeat(64),
        ZEROS_PREVIEW_WORKOS_PROOF: proof, AUTH_PROVIDER: "workos", AUTH_ISSUER: vars.AUTH_ISSUER,
        AUTH_JWKS_URL: vars.AUTH_JWKS_URL, AUTH_AUDIENCE: audience,
        AUTH_WEB_CLIENT_ID: vars.AUTH_WEB_CLIENT_ID, AUTH_DESKTOP_CLIENT_ID: vars.AUTH_DESKTOP_CLIENT_ID,
        APP_ORIGIN: "https://dev-app.zeros.build", INVITE_LINK_BASE: "https://dev-app.zeros.build/invite",
      }, { error() {}, warn() {} });
      config.auth.jwksUrl = "http://127.0.0.1:" + jwksPort + "/jwks";
      config.databaseUrl = databaseUrl!;
      const startProduct = (db: pg.Pool) =>
        createApp(config, db, { from: null, token: null, apiUrl: "", inviteLinkBase: config.inviteLinkBase },
          { previewWorkOSRevocation: ingress });
      let app = startProduct(productPool);
      const product = (path: string, sid: string, body?: object) => app.request(path, {
        headers: { authorization: "Bearer " + tokens.get(sid), "content-type": "application/json", "x-zeros-preview-lease": lease },
        ...(body && { method: "POST", body: JSON.stringify(body) }),
      });
      const internalIdentity = (sid: string) => ingress("https://internal.zeros.build/dev-workos/v1/identity", {
        headers: { authorization: "Bearer " + tokens.get(sid), "x-zeros-preview-id": preview, "x-zeros-preview-workos-proof": proof },
      });
      const durableSignIn = (user: typeof a, sid: string) => resolveAuthenticatedUser(productPool, {
        provider: "workos", providerSubject: user.id, email: user.email, displayName: null, avatarUrl: null,
        session: { id: sid, clientKind: "desktop", authTime: null, tokenExpiresAt: Math.floor(Date.now() / 1000) + 300 },
      });
      for (const sid of [current, next, other, untouched]) {
        expect((await internalIdentity(sid)).status).toBe(204);
        expect((await product("/v1/me", sid)).status).toBe(200);
      }
      const store = new CloudV2Store(productPool);
      async function makeWorkspace(user: typeof a, sid: string) {
        const auth = await durableSignIn(user, sid);
        await grantTestPro(productPool, auth.id);
        const org = randomUUID();
        await productPool.query(
          "INSERT INTO organizations(id,slug,name,created_by,is_personal,cloud_workspaces_allowed) VALUES($1,$2,'Sign-out',$3,false,true)",
          [org, "joined-" + org, auth.id],
        );
        await productPool.query("INSERT INTO organization_members(org_id,user_id,role) VALUES($1,$2,'owner')", [org, auth.id]);
        const workspace = await store.createWorkspace({ id: randomUUID(), organizationId: org, creatorUserId: auth.id,
          repository: "fixture/project", branch: "topic", baseBranch: "main", name: "Sign-out", computerBuildId: null });
        await productPool.query("UPDATE cloud_v2_workspaces SET state='running',boat_sandbox_id=$2 WHERE id=$1",
          [workspace.id, "bx_" + workspace.id]);
        return workspace.id;
      }
      const aWorkspace = await makeWorkspace(a, current), bWorkspace = await makeWorkspace(b, untouched);
      const issue = async (user: typeof a, sid: string, workspaceId: string) => {
        const authority = await durableSignIn(user, sid);
        return (await store.issueToken({ workspaceId, kind: "connect", userId: authority.id, authority, ttlMs: 60_000 })).token;
      };
      workerServer = new WebSocketServer({ host: "127.0.0.1", port: 0, handleProtocols: () => "zeros.cloud.v2.worker" });
      await new Promise<void>(resolve => workerServer!.once("listening", resolve));
      const workerUrl = "http://127.0.0.1:" + (workerServer.address() as AddressInfo).port;
      const workers = new Map<string, WebSocket>();
      const workerFrames: Array<{ t: string; frame?: { id: string } }> = [];
      workerServer.on("connection", worker => worker.on("message", data => {
        const frame = JSON.parse(String(data));
        if (frame.t === "config") workers.set(frame.workspace.id, worker);
        workerFrames.push(frame);
      }));
      // Withhold security notifications so only the strict relay's real SQL authority can cut off the sockets.
      const startRelay = (store: CloudV2Store) => new CloudV2Relay({
        strictDesktopSessionAuthority: true, store, now: () => 1_000,
        config: async workspace => ({ t: "config", loginRevision: "0", agents: {}, workspace: {
          id: workspace.id, organizationId: workspace.organizationId, checkoutPath: "/home/user/fixture/project",
          repository: workspace.repository, branch: workspace.branch, baseBranch: workspace.baseBranch,
        } }),
        workerRoute: async id => {
          const route = await store.workerRoute(id);
          return route ? { workspace: route.workspace, accessEpoch: route.accessEpoch, url: workerUrl, token: "synthetic-worker-route", bootId: id } : null;
        },
        mintWorkerToken: () => "synthetic", wake: async () => {}, answerOffline: async () => null,
      });
      relay = startRelay(store);
      const server = createServer();
      server.on("upgrade", (request, socket, head) => { if (!relay!.handleUpgrade(request, socket, head)) socket.destroy(); });
      const relayPort = await listen(server);
      async function connect(token: string, workspaceId: string) {
        const ws = new WebSocket("ws://127.0.0.1:" + relayPort + "/v2/cloud/workspaces/" + workspaceId + "/bridge",
          [CLOUD_V2_BRIDGE_PROTOCOL, "ticket." + token]);
        sockets.push(ws);
        const received: string[] = [];
        let closed: number | undefined;
        ws.on("message", raw => received.push(JSON.parse(String(raw)).id));
        ws.on("close", code => { closed = code; });
        await new Promise<void>((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
        return { ws, received, closed: () => closed };
      }
      const open = async (user: typeof a, sid: string, workspaceId: string) => connect(await issue(user, sid, workspaceId), workspaceId);
      const socketA = await open(a, current, aWorkspace);
      const socketNext = await open(a, next, aWorkspace);
      const socketB = await open(b, untouched, bWorkspace);
      expect((await store.workerRoute(aWorkspace))?.workspace.state).toBe("running");
      expect((await store.appAccessSnapshot(aWorkspace, [current, next]))?.activeSessionIds.sort()).toEqual([current, next].sort());
      await vi.waitFor(() => expect(workerFrames.filter(frame => frame.t === "open")).toHaveLength(3));
      const send = (workspaceId: string, id: string) => workers.get(workspaceId)!.send(JSON.stringify({
        t: "frame", clientId: "*", frame: { type: "BOOTSTRAP", id },
      }));
      send(aWorkspace, "warm-a");
      send(bWorkspace, "warm-b");
      await vi.waitFor(() => {
        expect(socketA.received).toContain("warm-a");
        expect(socketNext.received).toContain("warm-a");
        expect(socketB.received).toContain("warm-b");
      });

      const staleCurrent = await issue(a, current, aWorkspace);
      drop = "prepare-response";
      expect((await product("/auth/desktop-revoke", current, { scope: "current" })).status).toBe(503);
      expect((await internalIdentity(current)).status).toBe(204);
      expect(writes).toHaveLength(0);
      drop = undefined;
      await productPool.query(`
        CREATE FUNCTION joined_fail_tombstone() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.status='revoked' THEN RAISE EXCEPTION 'synthetic Product tombstone failure'; END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER joined_fail_tombstone BEFORE INSERT OR UPDATE ON auth_sessions
        FOR EACH ROW EXECUTE FUNCTION joined_fail_tombstone();
      `);
      try {
        expect((await product("/auth/desktop-revoke", current, { scope: "current" })).status).toBe(503);
      } finally {
        await productPool.query("DROP TRIGGER joined_fail_tombstone ON auth_sessions; DROP FUNCTION joined_fail_tombstone()");
      }
      expect(writes).toHaveLength(0);
      expect((await internalIdentity(current)).status).toBe(204);
      expect((await product("/v1/me", current)).status).toBe(200);
      expect(await store.consumeConnectTicket(await issue(a, current, aWorkspace), aWorkspace)).not.toBeNull();
      send(aWorkspace, "after-failed-write");
      await vi.waitFor(() => expect(socketA.received).toContain("after-failed-write"));

      drop = "complete-request";
      expect((await product("/auth/desktop-revoke", current, { scope: "current" })).status).toBe(503);
      expect((await internalIdentity(current)).status).toBe(204);
      expect(writes).toHaveLength(0);
      await expect(durableSignIn(a, current)).rejects.toMatchObject({ code: "session_revoked" });
      expect(await store.consumeConnectTicket(staleCurrent, aWorkspace)).toBeNull();
      send(aWorkspace, "after-lost-complete");
      await vi.waitFor(() => {
        expect(socketA.closed()).toBe(4001);
        expect(socketNext.received).toContain("after-lost-complete");
      });
      expect(socketA.received).not.toContain("after-lost-complete");

      drop = "complete-response";
      expect((await product("/auth/desktop-revoke", current, { scope: "current" })).status).toBe(503);
      expect((await internalIdentity(current)).status).toBe(403);
      drop = undefined;
      const currentResult = await product("/auth/desktop-revoke", current, { scope: "current" });
      expect(currentResult.status).toBe(200);
      expect(await currentResult.json()).toEqual({ revoked: 1 });
      expect(rotationResult).toBe("55P03");
      expect(productDeniedAtDispatch).toBe(true);
      expect([...active.keys()]).toEqual([next, other, untouched]);
      expect((await internalIdentity(current)).status).toBe(403);
      expect((await product("/v1/me", current)).status).toBe(403);
      await expect(durableSignIn(a, current)).rejects.toMatchObject({ code: "session_revoked" });
      expect(await store.consumeConnectTicket(staleCurrent, aWorkspace)).toBeNull();
      send(aWorkspace, "after-current");
      await vi.waitFor(() => {
        expect(socketA.closed()).toBe(4001);
        expect(socketNext.received).toContain("after-current");
      });
      expect(socketA.received).not.toContain("after-current");

      const staleAll = await issue(a, next, aWorkspace);
      const restartTicket = await issue(a, other, aWorkspace);
      const incomplete = await product("/auth/desktop-revoke", next, { scope: "all" });
      expect(incomplete.status).toBe(503);
      expect(await incomplete.json()).toEqual({ error: "unavailable" });
      expect([...active.keys()]).toEqual([other, untouched]);
      for (const sid of [next, other]) {
        expect((await internalIdentity(sid)).status).toBe(403);
        expect((await product("/v1/me", sid)).status).toBe(403);
        await expect(durableSignIn(a, sid)).rejects.toMatchObject({ code: "session_revoked" });
      }
      expect(await store.consumeConnectTicket(staleAll, aWorkspace)).toBeNull();
      socketNext.ws.send(JSON.stringify({ type: "WORKSPACE_REQUEST", id: "after-all", op: "file.read" }));
      await vi.waitFor(() => expect(socketNext.closed()).toBe(4001));
      expect(workerFrames.some(frame => frame.frame?.id === "after-all")).toBe(false);
      send(bWorkspace, "during-failed-all");
      await vi.waitFor(() => expect(socketB.received).toContain("during-failed-all"));
      expect(socketB.ws.readyState).toBe(WebSocket.OPEN);

      // Recreate both apps and the relay on fresh connections with no in-memory authority carried over.
      const restartedProduct = new pg.Pool(productPoolConfig), restartedInternal = new pg.Pool(internalPoolConfig);
      pools.push(restartedProduct, restartedInternal);
      app = startProduct(restartedProduct);
      gateway = startGateway(restartedInternal);
      expect((await internalIdentity(next)).status).toBe(403);
      expect((await product("/v1/me", next)).status).toBe(403);
      const restartedStore = new CloudV2Store(restartedProduct);
      relay.close();
      relay = startRelay(restartedStore);
      // Simulate a subsequent Product denial write failing while recovering the exact frozen operation.
      await restartedProduct.query(`
        CREATE FUNCTION joined_fail_denial_check() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION 'synthetic retry write failure';
        END $$;
        CREATE TRIGGER joined_fail_denial_check BEFORE INSERT ON auth_sessions
        FOR EACH ROW EXECUTE FUNCTION joined_fail_denial_check();
      `);
      try {
        expect((await product("/auth/desktop-revoke", next, { scope: "all" })).status).toBe(503);
        expect((await internalIdentity(other)).status).toBe(403);
        await expect(connect(restartTicket, aWorkspace)).rejects.toThrow();
        expect(writes).toEqual([current, next, other]);
      } finally {
        await restartedProduct.query("DROP TRIGGER joined_fail_denial_check ON auth_sessions; DROP FUNCTION joined_fail_denial_check()");
      }
      active.set(concurrent, a.id);
      expect((await internalIdentity(concurrent)).status).toBe(204);
      expect((await product("/v1/me", concurrent)).status).toBe(200);
      // The fresh session stays outside the old plan and prevents an all-scope green result.
      expect((await product("/auth/desktop-revoke", next, { scope: "all" })).status).toBe(503);
      expect(writes).toEqual([current, next, other, other]);
      expect([...active.keys()]).toEqual([untouched, concurrent]);
      active.delete(concurrent); // Simulate provider expiry before confirmation.
      const confirmed = await product("/auth/desktop-revoke", next, { scope: "all" });
      expect(confirmed.status).toBe(200);
      expect(await confirmed.json()).toEqual({ revoked: 2 });
      expect(writes).toEqual([current, next, other, other]);
      expect([...active.keys()]).toEqual([untouched]);
      expect((await internalIdentity(untouched)).status).toBe(204);
      expect((await product("/v1/me", untouched)).status).toBe(200);
      const reopenedB = await open(b, untouched, bWorkspace);
      active.set(fresh, a.id);
      expect((await internalIdentity(fresh)).status).toBe(204);
      expect((await product("/v1/me", fresh)).status).toBe(200);
      const socketFresh = await open(a, fresh, aWorkspace);
      await vi.waitFor(() => expect(workerFrames.filter(frame => frame.t === "open")).toHaveLength(5));
      send(aWorkspace, "after-fresh");
      send(bWorkspace, "after-all-b");
      await vi.waitFor(() => {
        expect(socketFresh.received).toContain("after-fresh");
        expect(reopenedB.received).toContain("after-all-b");
      });
      const released = await internalPool.query(
        "UPDATE internal.connections SET generation=gen_random_uuid() WHERE connector='workos_dev' AND environment='dev'",
      );
      expect(released.rowCount).toBe(1);

    } finally {
      vi.unstubAllGlobals();
      sockets.forEach(socket => socket.terminate());
      relay?.close();
      if (workerServer) {
        workerServer.clients.forEach(socket => socket.terminate());
        await new Promise<void>(resolve => workerServer!.close(() => resolve()));
      }
      await Promise.all(servers.map(server => new Promise<void>(resolve => server.close(() => resolve()))));
      await Promise.all(pools.map(pool => pool.end()));
      if (internalCreated) await admin.query("DROP DATABASE " + internalDatabase);
      await admin.end();
    }
  }, 25_000,
);
