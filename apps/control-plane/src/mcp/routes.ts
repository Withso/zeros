import { Hono, type Context } from "hono";
import { isIP } from "node:net";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { HttpError } from "../authz.js";
import { McpUuidSchema } from "../cloud/contract.js";
import { rateLimit } from "../ratelimit.js";
import { foldMemberToolPermissions, legacyRuntimeMcpServers, McpRepositorySchema } from "./model.js";
import { McpOAuth } from "./oauth.js";
import { MCP_CALLBACK_PATH, MCP_CLIENT_PATH, clientMetadataDocument } from "./oauth-provider.js";
import { probeMcp } from "./probe.js";
import { MCP_SIGN_IN_PAGE_CSP, mcpSignInPage } from "./sign-in-page.js";
import { McpStore } from "./store.js";

const runtime = z.object({ kind: z.literal("local"), id: McpUuidSchema, admitted: z.literal(true) }).strict();
/** Desktops in the field parse the resolve answer strictly, so its new fields
 * go only to a client that names them in this header (a comma-separated list;
 * unknown names are ignored). `member-choices-v1`: `omitted` lists the servers
 * the caller's turn-off and Used in choices left out for the repository.
 * `both-run-v1`, on resolve and authorization alike, while MCP_BOTH_RUN is on:
 * the caller's own server and an organization server of the same name both
 * run (McpRuntimeDelivery.bothRun); without it the own server hides the
 * organization's, as released desktops expect. `both-run-local-v1`: the
 * answer says `bothRun: true` when both run applied, so the Mac also runs
 * its This computer server beside a Zeros server of the same name (D49).
 * `mcp-labels-v1`: `labels` names, by ID, each server delivered under a
 * generated name, "Linear · Acme", for the chat's Tools list (D21).
 * `mcp-owners-v1`: `mine` lists, by ID, the delivered servers the caller owns
 * (Myself), so a Local workspace the Mac owns starts only those commands.
 * `mcp-editable-v1`: `editable` lists, by ID, the delivered servers whose tool
 * rules the caller may change (McpResolution.editable), so a chat's Ask card
 * offers Always allow (`POST …/:id/mcp/always-allow`) only for those.
 * `mcp-tool-account-v1`: each server's `account` names the caller's account
 * it signs in with, by its address or label, for the chat's Ask card
 * ("· as ada@acme.example"), as cloud leases do. Display only. */
export const MCP_RESOLVE_FEATURES_HEADER = "x-zeros-mcp-features";
/** `tool-permissions-v1`, on resolve: the desktop asks before a tool set to
 * Ask runs, so it gets `tool_permissions` and Ask is left out of
 * `disabled_tools`. Without it Ask arrives as Off, and a server with a
 * default other than Allow or stdio tool rules is left out. */
export const MCP_TOOL_PERMISSIONS_FEATURE = "tool-permissions-v1";
/** `member-tool-rules-v1`, on resolve, with tool-permissions-v1 (U9): the
 * desktop applies the caller's own stricter rules beside the admin's, so it
 * gets `member_tool_permissions`. Without it they are folded into
 * `tool_permissions` and `disabled_tools`, never looser (foldMemberToolPermissions). */
export const MCP_MEMBER_TOOL_RULES_FEATURE = "member-tool-rules-v1";
/** `mcp-tool-account-v1`, on resolve: see MCP_RESOLVE_FEATURES_HEADER. */
export const MCP_TOOL_ACCOUNT_FEATURE = "mcp-tool-account-v1";
const resolveFeatures = (c: Context) => new Set((c.req.header(MCP_RESOLVE_FEATURES_HEADER) ?? "").split(",").map(value => value.trim()).filter(Boolean));
const githubPlacement = (c: Context) => {
  const placement = z.enum(["local", "cloud"]).default("local").safeParse(c.req.query("githubPlacement"));
  if (!placement.success) throw new HttpError(422, "invalid_mcp_request", "Choose a GitHub connection.");
  return placement.data;
};
async function body<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
  const result = schema.safeParse(await c.req.json().catch(() => null));
  if (!result.success) throw new HttpError(422, "invalid_mcp_request", "Invalid MCP request");
  return result.data;
}
export function createMcpRoutes(store: McpStore, oauth: McpOAuth): Hono {
  const app = new Hono(), base = "/v1/organizations/:organization/extensions";
  for (const path of [base, `${base}/*`]) {
    app.use(path, bodyLimit({ maxSize: 256 * 1024 }));
    app.use(path, rateLimit("organization-mcp", 90, 60_000));
    app.use(path, async (c, next) => { c.header("Cache-Control", "no-store"); await next(); });
  }
  app.get(base, async c => {
    if (c.req.query("kind") && c.req.query("kind") !== "mcp") throw new HttpError(422, "invalid_extension_kind", "Unknown extension kind");
    return c.json({ extensions: await store.list(c.req.param("organization"), c.get("user").id) });
  });
  app.get(`${base}/mcp/repositories`, async c => c.json({ repositories: await store.listRepositories(c.req.param("organization"), c.get("user").id) }));
  app.post(`${base}/mcp/resolve`, async c => {
    const input = await body(c, z.object({ repository: McpRepositorySchema, runtime }).strict());
    const features = resolveFeatures(c);
    const toolPermissions = features.has(MCP_TOOL_PERMISSIONS_FEATURE);
    const resolution = await store.resolution(c.req.param("organization"), c.get("user").id, input.repository, undefined, undefined,
      { bothRun: features.has("both-run-v1"), toolPermissions, accountNames: features.has(MCP_TOOL_ACCOUNT_FEATURE) });
    const servers = toolPermissions && features.has(MCP_MEMBER_TOOL_RULES_FEATURE) ? resolution.servers
      : foldMemberToolPermissions(resolution.servers, { prompts: toolPermissions });
    return c.json({ servers: toolPermissions ? servers : legacyRuntimeMcpServers(servers),
      ...(features.has("member-choices-v1") ? { omitted: resolution.omitted } : {}),
      ...(features.has("both-run-local-v1") && store.bothRun && features.has("both-run-v1") ? { bothRun: true } : {}),
      ...(features.has("mcp-labels-v1") && resolution.labels.size ? { labels: Object.fromEntries(resolution.labels) } : {}),
      ...(features.has("mcp-owners-v1") ? { mine: [...resolution.mine] } : {}),
      ...(features.has("mcp-editable-v1") ? { editable: [...resolution.editable] } : {}) });
  });
  app.post(`${base}/mcp/probe`, rateLimit("mcp-probe", 10, 60_000), async c =>
    c.json(await probeMcp(store, oauth, c.req.param("organization"), c.get("user").id, await c.req.json().catch(() => null), c.req.raw.signal)));
  app.post(`${base}/mcp/oauth/start`, rateLimit("mcp-oauth-start", 10, 60_000), async c =>
    c.json(await oauth.start(c.req.param("organization"), c.get("user").id, await c.req.json().catch(() => null), c.req.raw.signal)));
  app.get(`${base}/mcp/oauth/:attemptId`, async c => c.json(await oauth.status(c.req.param("organization"), c.get("user").id, c.req.param("attemptId"))));
  app.delete(`${base}/mcp/oauth/:attemptId`, async c => { await oauth.cancel(c.req.param("organization"), c.get("user").id, c.req.param("attemptId")); return c.json({ ok: true }); });
  app.post(`${base}/:id/mcp/authorization`, async c => {
    const input = await body(c, z.object({ runtime, repository: McpRepositorySchema, force: z.boolean().optional() }).strict());
    const org = c.req.param("organization"), user = c.get("user").id, id = c.req.param("id");
    return c.json(await oauth.authorizationForRepository(org, user, input.repository, id, input.force, undefined,
      { bothRun: resolveFeatures(c).has("both-run-v1") }));
  });
  // Sign out: only the caller's own sign-in to this server.
  app.delete(`${base}/:id/mcp/authorization`, async c => {
    await store.signOut(c.req.param("organization"), c.get("user").id, c.req.param("id"));
    return c.json({ ok: true });
  });
  app.post(`${base}/:id/mcp/accounts`, async c =>
    c.json({ account: await store.addAccount(c.req.param("organization"), c.get("user").id, c.req.param("id"), await c.req.json().catch(() => null)) }, 201));
  // Each answers with the caller's accounts on the server, Default first.
  app.patch(`${base}/:id/mcp/accounts/:accountId`, async c => c.json({ accounts: await store.updateAccount(c.req.param("organization"),
    c.get("user").id, c.req.param("id"), c.req.param("accountId"), await c.req.json().catch(() => null)) }));
  app.delete(`${base}/:id/mcp/accounts/:accountId`, async c => c.json({ accounts: await store.removeAccount(c.req.param("organization"),
    c.get("user").id, c.req.param("id"), c.req.param("accountId")) }));
  app.delete(`${base}/:id/mcp/accounts/:accountId/sign-in`, async c => c.json({ accounts: await store.signOutAccount(c.req.param("organization"),
    c.get("user").id, c.req.param("id"), c.req.param("accountId")) }));
  app.put(`${base}/:id/mcp/use`, async c =>
    c.json(await store.setUse(c.req.param("organization"), c.get("user").id, c.req.param("id"), await c.req.json().catch(() => null))));
  app.put(`${base}/:id/mcp/tool-rules`, async c =>
    c.json(await store.setMemberToolRules(c.req.param("organization"), c.get("user").id, c.req.param("id"), await c.req.json().catch(() => null))));
  // Always allow from a chat's Ask card: one tool to Allow, for whoever may change the server's rules.
  app.post(`${base}/:id/mcp/always-allow`, async c =>
    c.json(await store.allowTool(c.req.param("organization"), c.get("user").id, c.req.param("id"), await c.req.json().catch(() => null))));
  app.put(`${base}/:id/mcp/logo`, async c =>
    c.json(await store.setLogo(c.req.param("organization"), c.get("user").id, c.req.param("id"), await c.req.json().catch(() => null))));
  app.put(`${base}/:id/mcp/required`, async c =>
    c.json(await store.setRequired(c.req.param("organization"), c.get("user").id, c.req.param("id"), await c.req.json().catch(() => null))));
  app.put(`${base}/:id/mcp/used-in`, async c => {
    const placement = githubPlacement(c);
    return c.json(await store.setUsedIn(c.req.param("organization"), c.get("user").id, c.req.param("id"), await c.req.json().catch(() => null), placement));
  });
  app.put(`${base}/:id/mcp/account-repositories`, async c => {
    const placement = githubPlacement(c);
    return c.json(await store.setAccountRepository(c.req.param("organization"), c.get("user").id, c.req.param("id"), await c.req.json().catch(() => null), placement));
  });
  app.put(`${base}/:id`, async c => {
    const placement = githubPlacement(c);
    return c.json({ extension: await store.put(c.req.param("organization"), c.get("user").id, c.req.param("id"), await c.req.json().catch(() => null), placement) });
  });
  app.delete(`${base}/:id`, async c => {
    const input = await body(c, z.object({ expectedRevision: z.number().int().positive().safe() }).strict());
    // `restorableUntil` is the restore route's capability: released clients
    // parse this answer loosely and ignore it; one without it offers no Undo.
    const removed = await store.remove(c.req.param("organization"), c.get("user").id, c.req.param("id"), input.expectedRevision);
    return c.json({ ok: true, restorableUntil: removed.restorableUntil });
  });
  app.get(`${base}/:id/mcp/removal`, async c => c.json(await store.removal(c.req.param("organization"), c.get("user").id, c.req.param("id"))));
  app.post(`${base}/:id/mcp/restore`, async c => {
    await body(c, z.object({}).strict());
    return c.json({ extension: await store.restore(c.req.param("organization"), c.get("user").id, c.req.param("id")) });
  });
  return app;
}

/** Callback is intentionally before bearer middleware. Random one-use state
 * selects a durable, actor-bound attempt; the browser never receives a token. */
export function createMcpPublicRoutes(oauth: McpOAuth): Hono {
  const app = new Hono();
  app.get(MCP_CLIENT_PATH, c => {
    try {
      if (new URL(c.req.url).searchParams.size > (c.req.query("redirect_uri") === undefined ? 0 : 1)) throw new Error("Invalid metadata parameters");
      const document = clientMetadataDocument(oauth.origin, c.req.query("redirect_uri"));
      c.header("Cache-Control", "public, max-age=3600");
      return c.json(document);
    } catch { return c.json({ error: "invalid_redirect" }, 422); }
  });
  app.get(MCP_CALLBACK_PATH, rateLimit("mcp-oauth-callback", 60, 60_000, c => {
    const ip = c.req.header("x-real-ip"); return ip && isIP(ip) ? ip : "unknown";
  }), async c => {
    c.header("Cache-Control", "no-store"); c.header("Referrer-Policy", "no-referrer");
    c.header("Content-Security-Policy", MCP_SIGN_IN_PAGE_CSP); c.header("X-Content-Type-Options", "nosniff");
    c.header("Content-Type", "text/html; charset=utf-8");
    // A static page naming the server; Zeros updates by itself (D35).
    try {
      const { name } = await oauth.callback(c.req.query("state") ?? "", c.req.query("code") ?? "", c.req.query("iss"), c.req.query("error"));
      return c.body(mcpSignInPage({ ok: true, name }));
    } catch (error) {
      const name = error && typeof error === "object" && "serverName" in error && typeof error.serverName === "string" ? error.serverName : undefined;
      return c.body(mcpSignInPage({ ok: false, ...(name ? { name } : {}) }), 400);
    }
  });
  return app;
}
