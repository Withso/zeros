// A Dev preview for the live run's rehearsal: three people's device sign-in
// and Relay's account issuer imitated on loopback, and Zeros' own computer
// routes, for real, over a test PostgreSQL.
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { exportJWK, SignJWT } from "jose";
import type { AuthedUser } from "../../../../../control-plane/src/auth";
import { runMigrations } from "../../../../../control-plane/src/migrate";
import { directorySigner } from "../../../../../control-plane/src/remote-hosts/directory-signer";
import { createRemoteDirectoryRoute, createRemoteMachineRoutes } from "../../../../../control-plane/src/remote-hosts/machine-routes";
import { RemoteMachineSignals } from "../../../../../control-plane/src/remote-hosts/machine-signals";
import { RemoteMachines } from "../../../../../control-plane/src/remote-hosts/machines";
import type { RelayIssuer } from "../../../../../control-plane/src/remote-hosts/relay-issuer";
import { PREVIEW_DESKTOP_CLIENT_ID, PREVIEW_WEB_CLIENT_ID } from "../../../dev-workos-auth-policy";

const controlPlane = createRequire(new URL("../../../../../control-plane/package.json", import.meta.url));
type Database = Parameters<typeof runMigrations>[0];
type Routes = ReturnType<typeof createRemoteDirectoryRoute>;
const { Pool } = controlPlane("pg") as { Pool: new (options: { connectionString: string; max: number }) => Database };
const { Hono } = controlPlane("hono") as { Hono: new () => Routes };
const CLAIMS = "https://zeros.build/";
type Name = "a" | "b" | "c";

export async function livePreview(issuer: RelayIssuer, lease: string, database: string) {
  const pool = new Pool({ connectionString: database, max: 8 }), listening = new Pool({ connectionString: database, max: 2 });
  await pool.query("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
  await runMigrations(pool);
  const signals = new RemoteMachineSignals(listening);
  await signals.start();
  const organization = randomUUID();
  const people = Object.fromEntries((["a", "b", "c"] as const).map(name => [name, { id: randomUUID(), subject: "user_" + randomUUID(), email: `${name}@example.invalid` }])) as
    Record<Name, { id: string; subject: string; email: string }>;
  for (const [name, { id, email }] of Object.entries(people)) await pool.query("INSERT INTO users(id, email, display_name) VALUES ($1, $2, $3)", [id, email, `Person ${name.toUpperCase()}`]);
  await pool.query("INSERT INTO organizations(id, slug, name, created_by) VALUES ($1, $2, 'Live run', $3)", [organization, `live-${organization}`, people.a.id]);
  for (const [name, role] of [["a", "owner"], ["b", "member"]] as const) {
    await pool.query("INSERT INTO organization_members(org_id, user_id, role) VALUES ($1, $2, $3)", [organization, people[name].id, role]);
    await pool.query("INSERT INTO github_authorizations(owner_user_id, app_variant, github_login, github_user_id, git_author_name) VALUES ($1, 'github.com', $2, $3, $4)",
      [people[name].id, `tester-${name}`, name === "a" ? "101" : "102", `Tester ${name.toUpperCase()}`]);
  }
  const machines = new RemoteMachines(pool, directorySigner([{ sequence: 1, secret: randomBytes(32) }]), signals);
  const app = new Hono();
  app.route("/", createRemoteDirectoryRoute(machines));
  app.use("*", async (c, next) => {
    const who = tokens.get(c.req.header("authorization")?.slice(7) ?? "");
    if (!who) return c.json({ error: { code: "unauthorized" } }, 401);
    (c as { set(name: string, value: unknown): void }).set("user", { id: people[who].id } as AuthedUser);
    await next();
  });
  app.route("/", createRemoteMachineRoutes(machines));

  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...await exportJWK(publicKey), kid: "live", alg: "RS256", use: "sig" };
  const devices = new Map<string, { code: string; who?: Name }>(), tokens = new Map<string, Name>();
  const owner = issuer.owner(people.a.id), asked: { path: string; body: string }[] = [];
  let ended = 0;
  const letters = (length: number) => Array.from(randomBytes(length), byte => "BCDFGHJKLMNPQRSTVWXZ"[byte % 20]).join("");
  async function answer(method: string, path: string, bearer: string | undefined, body: string, signal: AbortSignal): Promise<Response> {
    const json = (status: number, value?: unknown) => value === undefined ? new Response(null, { status }) : Response.json(value, { status });
    if (path === `/workos/sso/jwks/${PREVIEW_WEB_CLIENT_ID}`) return json(200, { keys: [jwk] });
    if (path === "/workos/user_management/authorize/device") {
      const device = randomBytes(24).toString("base64url"), code = `${letters(4)}-${letters(4)}`;
      devices.set(device, { code });
      return json(200, { device_code: device, user_code: code, verification_uri: "https://live.authkit.app/device", expires_in: 600, interval: 1 });
    }
    if (path === "/workos/user_management/authenticate") {
      const who = devices.get(new URLSearchParams(body).get("device_code") ?? "")?.who;
      if (!who) return json(400, { error: "authorization_pending" });
      const { subject, email } = people[who];
      const token = await new SignJWT({ sid: "session_" + randomUUID(), client_id: PREVIEW_DESKTOP_CLIENT_ID, [CLAIMS + "email"]: email, [CLAIMS + "email_verified"]: true })
        .setProtectedHeader({ alg: "RS256", kid: jwk.kid }).setSubject(subject).setJti(randomUUID()).setIssuer(`https://api.workos.com/user_management/${PREVIEW_WEB_CLIENT_ID}`)
        .setAudience("https://dev-api.zeros.build").setIssuedAt().setExpirationTime("30m").sign(privateKey);
      tokens.set(token, who);
      return json(200, { access_token: token, refresh_token: randomBytes(32).toString("base64url"), user: { id: subject, email, email_verified: true } });
    }
    const at = `/preview/p/${lease}`;
    if (!path.startsWith(at + "/v1/")) return json(404);
    const route = path.slice(at.length);
    asked.push({ path: route, body });
    // A preview has no GitHub App, so it has no such route.
    if (route === "/v1/remote-hosts/github-access") return json(404);
    if (route.startsWith("/v1/remote-hosts/machines") || route === "/v1/remote-hosts/directory")
      return app.request(route, { method, signal, headers: { "content-type": "application/json", ...(bearer && { authorization: "Bearer " + bearer }) }, ...(body && { body }) });
    const who = tokens.get(bearer ?? "");
    if (!who) return json(401, { error: { code: "unauthorized" } });
    if (route === "/v1/me") return json(200, { user: { id: people[who].id, staffRole: who === "a" ? "developer" : null } });
    if (route === "/v1/auth/sessions/end-current") { tokens.delete(bearer!); ended++; return json(204); }
    if (who !== "a") return json(403, { error: { code: "forbidden" } });
    const input = JSON.parse(body || "{}") as { roomId: string; roomKey: string; slot: string; issuedAt: number };
    if (route === "/v1/remote-hosts/relay/reserve") return json(200, { request: issuer.request("reserve", owner, input.roomId, input.roomKey) });
    if (route === "/v1/remote-hosts/relay/ticket") return json(200, { ticket: issuer.ticket(owner, input as never), expiresAt: input.issuedAt + 600_000 });
    if (route === "/v1/remote-hosts/relay/remove") return json(200, { request: issuer.request("remove", owner, input.roomId, input.slot) });
    return json(404);
  }
  const server = createServer((request, response) => {
    const gone = new AbortController();
    response.once("close", () => gone.abort());
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      const reply = await answer(request.method!, request.url!, request.headers.authorization?.slice(7), Buffer.concat(chunks).toString(), gone.signal);
      response.writeHead(reply.status, { "content-type": "application/json" }).end(await reply.text() || undefined);
    })().catch(() => { if (!response.headersSent) response.writeHead(500).end(); });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, organization, people, asked,
    /** This person enters the code on the sign-in page. */
    approve(code: string, who: Name) { for (const device of devices.values()) if (device.code === code) device.who = who; },
    signedOut: () => ended,
    /** Every row Zeros holds, as text. */
    async rows() {
      const tables = (await pool.query<{ name: string }>("SELECT quote_ident(tablename) AS name FROM pg_tables WHERE schemaname = 'public'")).rows;
      return (await Promise.all(tables.map(async ({ name }) => (await pool.query<{ row: string }>(`SELECT t::text AS row FROM ${name} t`)).rows.map(line => line.row)))).flat();
    },
    async close() {
      server.close();
      server.closeAllConnections();
      await signals.stop();
      await listening.end();
      await pool.end();
    },
  };
}
