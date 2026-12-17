import { z } from "zod";
import { cloudAccountRequest } from "../../platform/cloud-workspaces";
import { readCloudGithubCatalog, readCloudGithubRepositories } from "../../platform/cloud-github";
import { readCloudGithubConnection, readSelectedCloudRepositories } from "../../platform/cloud-github-connection";
import { CONTROL_PLANE_URL } from "../team/control-plane";
import { getOrganizationStoreGeneration, getTeamStoreState } from "../team/team-store";
import { KeyedAsyncCache } from "../../shared/lib/keyed-async-cache";
import type { RawServer } from "./mcp-server-model";
import type { McpSecretChanges } from "./mcp-form-save";
import { joinBasePath } from "../../../../shared/base-url";
import { GithubConnectionRequiredError } from "./github-connection-error";
import { isMcpCustomLogo } from "../../../../shared/mcp-custom-logo";

const uuid = z.string().uuid();
/** A member's turn-off, Used in exclusions and the account each repository uses.
 * `required` (D81): admins require the shared server, so `use` stays true;
 * control planes before migration 0314 don't send it. */
const choicesSchema = z.object({
  use: z.boolean(),
  required: z.boolean().optional(),
  // `included` and `newRepositories` (migration 0328): with New repositories
  // off, the server is used only where `included` names. Older control planes
  // send neither, and the drawer offers no New repositories.
  usedIn: z.object({ excluded: z.array(z.string()).max(10000), included: z.array(z.string()).max(10000).optional(),
    newRepositories: z.boolean().optional() }),
  accountRepositories: z.array(z.object({ repository: z.string(), accountId: uuid })).max(10000),
  /** D57: the person's own copy of this organization server's name is off,
   * which keeps this one off for them. Only while both run is on. */
  offByCopy: z.literal(true).optional(),
});
const toolMode = z.enum(["off", "ask", "allow"]);
/** A member's own stricter tool rules for an organization server (U9), in the control plane's form. */
const memberToolRulesSchema = z.object({
  v: z.literal(1),
  defaults: z.object({ read_only: toolMode.optional(), changes: toolMode.optional() }).strict().optional(),
  tools: z.record(z.string().min(1).max(256), toolMode).optional(),
}).strict();
export type CloudMcpMemberToolRules = z.infer<typeof memberToolRulesSchema>;
const accountSchema = z.object({ id: uuid, label: z.string().nullable(), identity: z.string().nullable(), isDefault: z.boolean(),
  status: z.enum(["connected", "needs-auth"]) });
export type CloudMcpAccount = z.infer<typeof accountSchema>;
/** A person as the control plane names them: you, or a display name (null when they have none). */
const authorSchema = z.object({ you: z.boolean(), name: z.string().max(512).nullable() });
/** A chosen logo as the list reads it: a small PNG data URL (isMcpCustomLogo), else none. */
const logoSchema = z.string().nullable().transform((value) => isMcpCustomLogo(value) ? value : null).catch(null);
const extensionSchema = z.object({
  id: uuid, kind: z.literal("mcp"), owner: z.enum(["organization", "user"]), repository: z.string().nullable(),
  revision: z.number().int().positive(), config: z.record(z.string(), z.unknown()),
  secrets: z.object({ env: z.array(z.string()), headers: z.array(z.string()), oauthClientSecret: z.boolean() }),
  canEdit: z.boolean(), updatedAt: z.string(),
  // `reason` (control planes from migration 0322): why the sign-in can't be used.
  oauth: z.object({ status: z.enum(["connected", "needs-auth"]), reason: z.enum(["expired", "client", "redirect"]).optional().catch(undefined) }).optional(),
  // Control planes before member choices (migration 0312) send none of these.
  accounts: z.array(accountSchema).max(64).optional(),
  ...choicesSchema.partial().shape,
  // The drawer's Source line; control planes before migration 0322 send neither.
  createdAt: z.string().optional(), createdBy: authorSchema.nullable().optional(),
  // The list's status for a server without sign-in (migration 0323). A check
  // this client can't read is no check, not a broken list.
  lastCheck: z.object({
    status: z.enum(["connected", "needs-auth", "failed"]), toolCount: z.number().int().min(0).optional(),
    failedStage: z.enum(["validation", "transport", "initialize", "tools"]).optional(), checkedAt: z.string(),
  }).nullable().optional().catch(null),
  // U9, organization servers on a control plane that keeps them (migration
  // 0327): the caller's own stricter tool rules, null for none. Absent means
  // this control plane keeps none, so the drawer offers none; rules this
  // client can't read count as absent.
  memberToolPermissions: memberToolRulesSchema.nullable().optional().catch(undefined),
  // The logo chosen for it (migration 0329), null for none. Absent: this
  // control plane keeps no logos. One this client can't show reads as none.
  logo: logoSchema.optional(),
});
export type CloudMcpLastCheck = NonNullable<z.infer<typeof extensionSchema>["lastCheck"]>;
export type CloudMcpExtension = z.infer<typeof extensionSchema>;
export type CloudMcpChoices = z.infer<typeof choicesSchema>;
export const cloudMcpCache = new KeyedAsyncCache<CloudMcpExtension[]>(24);
export const cloudMcpKey = (organizationId: string, githubPlacement: "local" | "cloud" = "local") => JSON.stringify([CONTROL_PLANE_URL, getTeamStoreState().me?.user.id, getOrganizationStoreGeneration(), organizationId, githubPlacement]);
const githubPlacement = (key: string) => z.enum(["local", "cloud"]).parse((JSON.parse(key) as unknown[])[4]);
export function assertMcpOwnerKey(key: string): string {
  const parts = JSON.parse(key) as unknown[];
  const organizationId = uuid.parse(parts[3]);
  if (key !== cloudMcpKey(organizationId, githubPlacement(key))) throw new Error("Your account changed. Reopen this organization’s MCP servers.");
  return organizationId;
}
const base = (organizationId: string) => `/v1/organizations/${uuid.parse(organizationId)}/extensions`;
export async function readCloudMcp(key: string): Promise<CloudMcpExtension[]> {
  const organizationId = assertMcpOwnerKey(key);
  const result = await cloudAccountRequest(`${base(organizationId)}?kind=mcp`, z.object({ extensions: z.array(extensionSchema).max(256) }));
  assertMcpOwnerKey(key);
  return result.extensions;
}
function cloudConfig(config: RawServer): RawServer {
  if (config.oauth_client_mode !== "metadata") return config;
  const origin = CONTROL_PLANE_URL ? new URL(CONTROL_PLANE_URL) : null;
  if (origin?.protocol !== "https:") throw new Error("Published identity requires an HTTPS service. Choose Automatic for local development.");
  return { ...config, oauth_client_id: joinBasePath(origin, "/.well-known/mcp-client.json").href };
}
/** Share's Used in (D45), sent with a create: the repositories the new
 * server leaves out, each with the GitHub ID the repository list showed. */
export interface CloudMcpCreateUsedIn { excluded: { repository: string; repositoryId?: string }[] }
/** `usedIn` only with a create of a server for every repository: the control
 * plane saves it in the same transaction. One before that refuses the key
 * as `invalid_mcp_config`. */
export async function saveCloudMcp(key: string, input: { id: string; owner: "organization" | "user"; repository: string | null; expectedRevision: number | null; config: RawServer; secrets?: McpSecretChanges; usedIn?: CloudMcpCreateUsedIn }): Promise<CloudMcpExtension> {
  const organizationId = assertMcpOwnerKey(key);
  const { id, ...body } = input;
  const result = await cloudAccountRequest(`${base(organizationId)}/${uuid.parse(id)}${githubPlacement(key) === "cloud" ? "?githubPlacement=cloud" : ""}`, z.object({ extension: extensionSchema }), {
    method: "PUT", idempotencyKey: crypto.randomUUID(), body: { ...body, kind: "mcp", config: cloudConfig(body.config) },
  });
  assertMcpOwnerKey(key);
  if (result.extension.id !== id) throw new Error("MCP response changed identity.");
  for (const listKey of new Set([key, cloudMcpKey(organizationId, "local"), cloudMcpKey(organizationId, "cloud")])) cloudMcpCache.invalidate(listKey);
  return result.extension;
}
/** `restorable` is true when Zeros keeps the removed server for Undo
 * (`restoreCloudMcp`); a control plane without restore never says so. */
export async function removeCloudMcp(key: string, extension: CloudMcpExtension): Promise<{ restorable: boolean }> {
  const organizationId = assertMcpOwnerKey(key);
  const result = await cloudAccountRequest(`${base(organizationId)}/${uuid.parse(extension.id)}`,
    z.object({ ok: z.literal(true), restorableUntil: z.string().optional() }), {
      method: "DELETE", idempotencyKey: crypto.randomUUID(), body: { expectedRevision: extension.revision },
    });
  assertMcpOwnerKey(key); cloudMcpCache.invalidate(key);
  return { restorable: result.restorableUntil !== undefined };
}
/** Brings back a server `removeCloudMcp` kept: same id, keys and sign-ins. */
export async function restoreCloudMcp(key: string, id: string): Promise<CloudMcpExtension> {
  const organizationId = assertMcpOwnerKey(key);
  const result = await cloudAccountRequest(`${base(organizationId)}/${uuid.parse(id)}/mcp/restore`, z.object({ extension: extensionSchema }), {
    method: "POST", idempotencyKey: crypto.randomUUID(), body: {},
  });
  assertMcpOwnerKey(key);
  if (result.extension.id !== id) throw new Error("MCP response changed identity.");
  for (const listKey of [cloudMcpKey(organizationId, "local"), cloudMcpKey(organizationId, "cloud")]) cloudMcpCache.invalidate(listKey);
  return result.extension;
}
/** Who removed a server the caller could see, and when, while it can still be
 * restored. A control plane before migration 0322 answers 404. */
export async function readCloudMcpRemoval(key: string, id: string): Promise<{ removedAt: string; removedBy: z.infer<typeof authorSchema> | null }> {
  const organizationId = assertMcpOwnerKey(key);
  const result = await cloudAccountRequest(`${base(organizationId)}/${uuid.parse(id)}/mcp/removal`,
    z.object({ removedAt: z.string(), removedBy: authorSchema.nullable() }));
  assertMcpOwnerKey(key);
  return result;
}
/** A member's and an owner's choices about one server (control plane
 * `PUT …/:id/mcp/use|required|used-in|account-repositories`). `key` carries the GitHub
 * placement a repository is admitted against; the list read keeps its own key,
 * whose cached row takes the saved choices. */
async function saveCloudMcpChoice(key: string, id: string, route: "use" | "required" | "used-in" | "account-repositories", body: object): Promise<CloudMcpChoices> {
  const organizationId = assertMcpOwnerKey(key);
  const placement = route !== "use" && route !== "required" && githubPlacement(key) === "cloud" ? "?githubPlacement=cloud" : "";
  const choices = await cloudAccountRequest(`${base(organizationId)}/${uuid.parse(id)}/mcp/${route}${placement}`, choicesSchema, {
    method: "PUT", idempotencyKey: crypto.randomUUID(), body,
  });
  assertMcpOwnerKey(key);
  listSavedChoices(organizationId, id, choices);
  return choices;
}
/** Both cached lists of the organization take a saved choice, or read again without the server. */
function listSavedChoices(organizationId: string, id: string, choices: Partial<CloudMcpExtension>) {
  for (const listKey of [cloudMcpKey(organizationId, "local"), cloudMcpKey(organizationId, "cloud")]) {
    const listed = cloudMcpCache.getSnapshot(listKey).data;
    if (listed?.some((extension) => extension.id === id))
      cloudMcpCache.setData(listKey, listed.map((extension) => extension.id === id ? { ...extension, ...choices } : extension));
    else cloudMcpCache.invalidate(listKey);
  }
}
/** U9: the caller's own tool rules for an organization server, which can only
 * make it stricter for them; null clears them. Answers with the rules kept. */
export async function setCloudMcpMemberToolRules(key: string, id: string, rules: CloudMcpMemberToolRules | null): Promise<CloudMcpMemberToolRules | null> {
  const organizationId = assertMcpOwnerKey(key);
  const { memberToolPermissions } = await cloudAccountRequest(`${base(organizationId)}/${uuid.parse(id)}/mcp/tool-rules`,
    z.object({ memberToolPermissions: memberToolRulesSchema.nullable() }), { method: "PUT", idempotencyKey: crypto.randomUUID(), body: { toolPermissions: rules } });
  assertMcpOwnerKey(key);
  listSavedChoices(organizationId, id, { memberToolPermissions });
  return memberToolPermissions;
}
/** The logo a server shows (Cust-MCP-Add-flows #2): a small PNG data URL, or
 * null to show the one Customize finds again (Reset). Whoever can edit the
 * server may: its owner, or an admin for an organization server. A control
 * plane before migration 0329 answers 404. Answers with the logo kept. */
export async function setCloudMcpLogo(key: string, id: string, logo: string | null): Promise<string | null> {
  if (logo !== null && !isMcpCustomLogo(logo)) throw new Error("Use a PNG logo up to 256 pixels square.");
  const organizationId = assertMcpOwnerKey(key);
  const result = await cloudAccountRequest(`${base(organizationId)}/${uuid.parse(id)}/mcp/logo`,
    z.object({ logo: z.string().nullable() }), { method: "PUT", idempotencyKey: crypto.randomUUID(), body: { logo } });
  assertMcpOwnerKey(key);
  const kept = isMcpCustomLogo(result.logo) ? result.logo : null;
  listSavedChoices(organizationId, id, { logo: kept });
  return kept;
}
/** Turns an organization server off, or back on, for the caller alone. */
export const setCloudMcpUse = (key: string, id: string, use: boolean) => saveCloudMcpChoice(key, id, "use", { use });
/** An admin requires an organization server, so members can't turn it off (D81), or lets them again. */
export const setCloudMcpRequired = (key: string, id: string, required: boolean) => saveCloudMcpChoice(key, id, "required", { required });
/** Includes a server in, or excludes it from, one repository for everyone it reaches. */
export const setCloudMcpUsedIn = (key: string, id: string, repository: string, used: boolean) =>
  saveCloudMcpChoice(key, id, "used-in", { repository, used });
/** Used in's New repositories: off keeps the server in `repositories` (those
 * the list shows as used) and out of any added later; on uses it in every
 * repository but the excluded ones again. */
export const setCloudMcpNewRepositories = (key: string, id: string, used: boolean, repositories: readonly string[]) =>
  saveCloudMcpChoice(key, id, "used-in", used ? { newRepositories: true } : { newRepositories: false, repositories: [...repositories] });
/** The caller's account for one repository; null returns it to the Default. */
export const setCloudMcpAccountRepository = (key: string, id: string, repository: string, accountId: string | null) =>
  saveCloudMcpChoice(key, id, "account-repositories", { repository, accountId });
/** The cached rows of this server take the caller's accounts a write answered;
 * repositories that used a removed account go back to the Default. */
function cacheCloudMcpAccounts(organizationId: string, id: string, accounts: CloudMcpAccount[]) {
  const kept = new Set(accounts.map((account) => account.id));
  for (const listKey of [cloudMcpKey(organizationId, "local"), cloudMcpKey(organizationId, "cloud")]) {
    const listed = cloudMcpCache.getSnapshot(listKey).data;
    if (!listed?.some((extension) => extension.id === id)) { cloudMcpCache.invalidate(listKey); continue; }
    cloudMcpCache.setData(listKey, listed.map((extension) => extension.id !== id ? extension : {
      ...extension, accounts,
      ...(extension.accountRepositories ? { accountRepositories: extension.accountRepositories.filter((row) => kept.has(row.accountId)) } : {}),
      // The server's sign-in status is its Default account's.
      ...(extension.oauth ? { oauth: { status: accounts.find((account) => account.isDefault)?.status ?? "needs-auth" } } : {}),
    }));
  }
}
const accountsSchema = z.object({ accounts: z.array(accountSchema).max(64) });
const accountPath = (organizationId: string, id: string, accountId: string) =>
  `${base(organizationId)}/${uuid.parse(id)}/mcp/accounts/${uuid.parse(accountId)}`;
/** Adds an account of the caller's on a sign-in server; it needs sign-in. A
 * control plane before several accounts refuses a second one (`mcp_account_limit`). */
export async function addCloudMcpAccount(key: string, id: string, label?: string): Promise<CloudMcpAccount> {
  const organizationId = assertMcpOwnerKey(key);
  const result = await cloudAccountRequest(`${base(organizationId)}/${uuid.parse(id)}/mcp/accounts`, z.object({ account: accountSchema }), {
    method: "POST", idempotencyKey: crypto.randomUUID(), body: label ? { label } : {},
  });
  assertMcpOwnerKey(key);
  const row = [cloudMcpKey(organizationId, "local"), cloudMcpKey(organizationId, "cloud")]
    .map((listKey) => cloudMcpCache.getSnapshot(listKey).data?.find((extension) => extension.id === id)).find((found) => !!found);
  cacheCloudMcpAccounts(organizationId, id, [...(row?.accounts ?? []).filter((account) => account.id !== result.account.id), result.account]);
  return result.account;
}
/** Renames an account (`label: null` clears it) or makes it the Default. */
export async function updateCloudMcpAccount(key: string, id: string, accountId: string, patch: { label?: string | null; isDefault?: true }): Promise<CloudMcpAccount[]> {
  const organizationId = assertMcpOwnerKey(key);
  const result = await cloudAccountRequest(accountPath(organizationId, id, accountId), accountsSchema, { method: "PATCH", idempotencyKey: crypto.randomUUID(), body: patch });
  assertMcpOwnerKey(key); cacheCloudMcpAccounts(organizationId, id, result.accounts);
  return result.accounts;
}
/** Removes an account with its sign-in. The only account is refused with
 * `mcp_account_only`: sign out of it instead (`signOutCloudMcpAccount`). */
export async function removeCloudMcpAccount(key: string, id: string, accountId: string): Promise<CloudMcpAccount[]> {
  const organizationId = assertMcpOwnerKey(key);
  const result = await cloudAccountRequest(accountPath(organizationId, id, accountId), accountsSchema, { method: "DELETE", idempotencyKey: crypto.randomUUID(), body: {} });
  assertMcpOwnerKey(key); cacheCloudMcpAccounts(organizationId, id, result.accounts);
  return result.accounts;
}
/** Signs an account out; it stays, needing sign-in. */
export async function signOutCloudMcpAccount(key: string, id: string, accountId: string): Promise<CloudMcpAccount[]> {
  const organizationId = assertMcpOwnerKey(key);
  const result = await cloudAccountRequest(`${accountPath(organizationId, id, accountId)}/sign-in`, accountsSchema, { method: "DELETE", idempotencyKey: crypto.randomUUID(), body: {} });
  assertMcpOwnerKey(key); cacheCloudMcpAccounts(organizationId, id, result.accounts);
  return result.accounts;
}
const probeSchema = z.object({ status: z.enum(["connected", "needs-auth", "failed"]), stages: z.array(z.object({ stage: z.enum(["validation", "transport", "initialize", "tools"]), status: z.enum(["passed", "failed", "needs-auth"]) })), toolCount: z.number().optional(), tools: z.array(z.string()).max(1024).optional(), readOnlyTools: z.array(z.string()).max(1024).optional(), message: z.string().optional() });
export async function probeCloudMcp(key: string, config: RawServer, secrets: McpSecretChanges, initial: CloudMcpExtension | null, signal: AbortSignal) {
  const organizationId = assertMcpOwnerKey(key);
  const result = await cloudAccountRequest(`${base(organizationId)}/mcp/probe`, probeSchema, { body: {
    config: cloudConfig(config), secrets, ...(initial ? { extensionId: initial.id, expectedRevision: initial.revision } : {}),
  }, idempotencyKey: crypto.randomUUID() }, { signal });
  assertMcpOwnerKey(key);
  return result;
}
/** `accountId`: one of the caller's accounts on this server to sign in; none is the Default. */
export async function startCloudMcpAuth(key: string, initial: CloudMcpExtension, signal: AbortSignal, accountId?: string) {
  const organizationId = assertMcpOwnerKey(key);
  const result = await cloudAccountRequest(`${base(organizationId)}/mcp/oauth/start`, z.object({ attemptId: uuid, authorizationUrl: z.string().url(), expiresAt: z.number().int().positive() }), {
    body: { config: initial.config, extensionId: initial.id, expectedRevision: initial.revision, ...(accountId ? { accountId: uuid.parse(accountId) } : {}) },
    idempotencyKey: crypto.randomUUID(),
  }, { signal });
  assertMcpOwnerKey(key);
  return result;
}
export async function cloudMcpAuthStatus(key: string, attemptId: string, signal: AbortSignal) {
  const result = await cloudAccountRequest(`${base(assertMcpOwnerKey(key))}/mcp/oauth/${uuid.parse(attemptId)}`, z.object({ status: z.enum(["pending", "connected", "failed"]), message: z.string().optional(),
    reason: z.enum(["client", "redirect"]).optional().catch(undefined) }), undefined, { signal });
  assertMcpOwnerKey(key);
  return result;
}
export async function cancelCloudMcpAuth(key: string, attemptId: string) {
  await cloudAccountRequest(`${base(assertMcpOwnerKey(key))}/mcp/oauth/${uuid.parse(attemptId)}`, z.object({ ok: z.literal(true) }), { method: "DELETE", body: {}, idempotencyKey: crypto.randomUUID() });
}

/** Sign out of a Zeros server: forgets only the caller's own sign-in; the
 * server stays and needs sign-in again (Cust-MCP-Accounts #2). */
export async function signOutCloudMcp(key: string, id: string) {
  await cloudAccountRequest(`${base(assertMcpOwnerKey(key))}/${uuid.parse(id)}/mcp/authorization`, z.object({ ok: z.literal(true) }),
    { method: "DELETE", body: {}, idempotencyKey: crypto.randomUUID() });
}

/** A repository Used in can choose; `id` is its GitHub ID, where known. */
export interface CloudMcpRepositoryOption { value: string; label: string; id?: string }
export async function readCloudMcpRepositories(key: string): Promise<CloudMcpRepositoryOption[]> {
  const organizationId = assertMcpOwnerKey(key);
  if (githubPlacement(key) === "cloud") {
    const userId = (JSON.parse(key) as string[])[1]!;
    const connection = await readCloudGithubConnection(userId, organizationId);
    assertMcpOwnerKey(key);
    if (connection.fixtureOnly)
      throw new Error("Dev fixture GitHub provides repository metadata only. Cloud MCP configuration requires a full GitHub connection.");
    if (!connection.selectedMethod || connection.methods[connection.selectedMethod].health !== "connected")
      throw new GithubConnectionRequiredError("Connect cloud GitHub in this organization's settings to choose repositories.");
    const repositories = new Map<string, CloudMcpRepositoryOption>();
    for (let page = 1; page <= 100;) {
      const result = await readSelectedCloudRepositories(userId, organizationId, connection.generation, page);
      assertMcpOwnerKey(key);
      for (const row of result.repositories) {
        const repository = `${row.owner}/${row.name}`;
        repositories.set(repository.toLowerCase(), { value: repository, label: repository, id: row.id });
      }
      if (result.nextPage === null && result.complete) return [...repositories.values()].sort((a, b) => a.label.localeCompare(b.label));
      if (result.nextPage === null || result.nextPage <= page) break;
      page = result.nextPage;
    }
    throw new Error("The cloud repository catalog could not be loaded completely. Refresh and try again.");
  }
  // The API only lists recent, actor-bound repository admission. Refresh it
  // through the native human/App intersection; a Cloud Computer or an App's
  // installation-wide token cannot establish the person's repository access.
  const catalog = await readCloudGithubCatalog(organizationId);
  assertMcpOwnerKey(key);
  const catalogError = () => new Error("The repository catalog could not be loaded completely. Check the connected GitHub installations in Settings and try again.");
  if (!catalog.complete) throw catalogError();
  let pagesRemaining = 100;
  for (const installation of catalog.installations) {
    if (!installation.connected || installation.suspendedAt) continue;
    let page: number | null = 1;
    while (page !== null) {
      if (pagesRemaining-- <= 0) throw catalogError();
      const result = await readCloudGithubRepositories(organizationId, installation.id, page);
      assertMcpOwnerKey(key);
      if (result.nextPage !== null && result.nextPage <= page) throw catalogError();
      page = result.nextPage;
    }
  }
  // `repositoryId`: the GitHub ID admission recorded, null once that proof expired.
  const result = await cloudAccountRequest(`${base(organizationId)}/mcp/repositories`, z.object({ repositories: z.array(z.object({ repository: z.string(),
    defaultBranch: z.string().optional(), repositoryId: z.string().regex(/^[1-9][0-9]{0,15}$/).nullable().optional().catch(undefined) })).max(10000) }));
  assertMcpOwnerKey(key);
  return result.repositories.map(row => ({ value: row.repository, label: row.repository, ...(row.repositoryId ? { id: row.repositoryId } : {}) }))
    .sort((a, b) => a.label.localeCompare(b.label));
}
