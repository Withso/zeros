// A Dev preview for the live run's rehearsal: three people's device sign-in
// and Relay's account issuer imitated on loopback, and Zeros' own computer
// routes, for real, over a test PostgreSQL.
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import type { AuthedUser } from "../../../../../control-plane/src/auth";
import { runMigrations } from "../../../../../control-plane/src/migrate";
import { directorySigner } from "../../../../../control-plane/src/remote-hosts/directory-signer";
import { ADDING_CHANNEL, RemoteMachineAdding } from "../../../../../control-plane/src/remote-hosts/adding";
import { ADDING_PATHS, createRemoteDirectoryRoute, createRemoteMachineRoutes } from "../../../../../control-plane/src/remote-hosts/machine-routes";
import { RemoteMachineSignals } from "../../../../../control-plane/src/remote-hosts/machine-signals";
import { RemoteMachines } from "../../../../../control-plane/src/remote-hosts/machines";
import type { RelayIssuer } from "../../../../../control-plane/src/remote-hosts/relay-issuer";
import { deviceSignIn } from "./device-sign-in";

const controlPlane = createRequire(new URL("../../../../../control-plane/package.json", import.meta.url));
type Database = Parameters<typeof runMigrations>[0];
type Routes = ReturnType<typeof createRemoteDirectoryRoute>;
const { Pool } = controlPlane("pg") as { Pool: new (options: { connectionString: string; max: number }) => Database };
const { Hono } = controlPlane("hono") as { Hono: new () => Routes };
type Name = "a" | "b" | "c";
/** The server lets only staff connect computers for now. */
const STAFF_ROLE = "developer";

export async function livePreview(issuer: RelayIssuer, lease: string, database: string, github?: { access(signed: string): object; look(asked: string): object }) {
  const pool = new Pool({ connectionString: database, max: 8 }), listening = new Pool({ connectionString: database, max: 2 });
  await pool.query("DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;");
  await runMigrations(pool);
  const signals = new RemoteMachineSignals(listening, [ADDING_CHANNEL]);
  await signals.start();
  const organization = randomUUID();
  const people = Object.fromEntries((["a", "b", "c"] as const).map(name => [name, { id: randomUUID(), subject: "user_" + randomUUID(), email: `${name}@example.invalid` }])) as
    Record<Name, { id: string; subject: string; email: string }>;
  for (const [name, { id, email }] of Object.entries(people)) await pool.query("INSERT INTO users(id, email, display_name, staff_role) VALUES ($1, $2, $3, $4)", [id, email, `Person ${name.toUpperCase()}`, STAFF_ROLE]);
  await pool.query("INSERT INTO organizations(id, slug, name, created_by) VALUES ($1, $2, 'Live run', $3)", [organization, `live-${organization}`, people.a.id]);
  for (const [name, role] of [["a", "owner"], ["b", "member"]] as const) {
    await pool.query("INSERT INTO organization_members(org_id, user_id, role) VALUES ($1, $2, $3)", [organization, people[name].id, role]);
    await pool.query("INSERT INTO github_authorizations(owner_user_id, app_variant, github_login, github_user_id, git_author_name) VALUES ($1, 'github.com', $2, $3, $4)",
      [people[name].id, `tester-${name}`, name === "a" ? "101" : "102", `Tester ${name.toUpperCase()}`]);
  }
  const machines = new RemoteMachines(pool, directorySigner([{ sequence: 1, secret: randomBytes(32) }]), signals);
  const adding = new RemoteMachineAdding(pool, signals), app = new Hono();
  app.route("/", createRemoteDirectoryRoute(machines, undefined, adding));
  app.use("*", async (c, next) => {
    const who = tokens.get(c.req.header("authorization")?.slice(7) ?? "");
    if (!who) return c.json({ error: { code: "unauthorized" } }, 401);
    (c as { set(name: string, value: unknown): void }).set("user", { id: people[who].id } as AuthedUser);
    await next();
  });
  app.route("/", createRemoteMachineRoutes(machines, undefined, adding));

  const signIns = deviceSignIn<Name>(who => people[who]), { tokens } = signIns;
  const owner = issuer.owner(people.a.id), asked: { path: string; body: string }[] = [];
  let ended = 0;
  async function answer(method: string, path: string, bearer: string | undefined, body: string, signal: AbortSignal): Promise<Response> {
    const json = (status: number, value?: unknown) => value === undefined ? new Response(null, { status }) : Response.json(value, { status });
    const signedIn = await signIns.answer(path, body);
    if (signedIn) return signedIn;
    const at = `/preview/p/${lease}`;
    if (!path.startsWith(at + "/v1/")) return json(404);
    const route = path.slice(at.length);
    asked.push({ path: route, body });
    // A preview without GitHub has no such route.
    if (route === "/v1/remote-hosts/github-access") return github ? json(200, github.access(body)) : json(404);
    if (route === "/v1/remote-hosts/pull-request" && github && tokens.has(bearer ?? "")) return json(200, github.look(body));
    if (route.startsWith("/v1/remote-hosts/machines") || [...Object.values(ADDING_PATHS), "/v1/remote-hosts/directory"].includes(route))
      return app.request(route, { method, signal, headers: { "content-type": "application/json", ...(bearer && { authorization: "Bearer " + bearer }) }, ...(body && { body }) });
    const who = tokens.get(bearer ?? "");
    if (!who) return json(401, { error: { code: "unauthorized" } });
    if (route === "/v1/me") return json(200, { user: { id: people[who].id, staffRole: STAFF_ROLE }, capabilities: { createOrganization: false, remoteMachines: true } });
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
    approve: signIns.approve,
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
