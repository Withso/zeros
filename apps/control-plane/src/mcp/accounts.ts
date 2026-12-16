import { randomUUID } from "node:crypto";
import type { Tx } from "../db.js";
import type { McpBinding } from "./envelope.js";

/** Display-only. `identity` comes from the provider (for example an address);
 * it is never a token, and status never reveals grant material. */
export interface McpAccount { id: string; label: string | null; identity: string | null; isDefault: boolean; status: "connected" | "needs-auth" }

/** A grant is connected while its access token is valid or renewable. */
export const mcpGrantConnected = (alias: "g" | "n") =>
  `${alias}.refresh_claim IS NULL AND (${alias}.access_expires_at IS NULL OR ${alias}.access_expires_at>clock_timestamp() OR ${alias}.refreshable)`;
export const MCP_GRANT_CONNECTED = mcpGrantConnected("g");
/** Most accounts one member keeps on one server. */
export const MCP_ACCOUNT_LIMIT = 16;

/** Where an account's grant lives (0324): `legacy` is organization_mcp_oauth,
 * the one grant per member and server that released replicas read and write;
 * `account` is organization_mcp_account_grants, keyed by account. Each
 * account's grant lives in exactly one of them. */
export type McpGrantSource = "legacy" | "account";
export const mcpGrantTable = (source: McpGrantSource) => source === "legacy" ? "organization_mcp_oauth" : "organization_mcp_account_grants";

/** Display text for an account from the provider's OpenID id_token: an
 * address, a user name or a name. Never verified and never used to authorize;
 * it only labels the account in Customize. */
export function mcpAccountIdentity(tokens: { id_token?: string | undefined } | undefined): string | null {
  const payload = tokens?.id_token?.split(".")[1];
  if (!payload || payload.length > 16_384) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Record<string, unknown>;
    for (const key of ["email", "preferred_username", "name"]) {
      const value = claims[key];
      if (typeof value !== "string") continue;
      const text = [...value].filter(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127).join("").trim();
      if (text) return [...text].slice(0, 512).join("");
    }
  } catch { /* Not a JWT: the account keeps its label. */ }
  return null;
}

/** Grants sealed to their account (envelope_binding 2): every grant in
 * organization_mcp_account_grants. A grant in organization_mcp_oauth keeps
 * binding 1 (sealed to the extension), which released replicas open. */
export function mcpAccountBinding(organizationId: string, ownerUserId: string, accountId: string, revision: number): McpBinding {
  return { organizationId, ownerUserId, id: accountId, revision, purpose: "oauth-account" };
}

/** Returns the member's Default account for a server, creating it when absent,
 * and adopts a grant an older replica wrote without an account. Writing only
 * account_id never fires the sign-in triggers (UPDATE OF sign_in_revision). */
export async function defaultMcpAccount(tx: Tx, extensionId: string, organizationId: string, userId: string): Promise<string> {
  await tx.query(`INSERT INTO organization_mcp_accounts(id,extension_id,org_id,owner_user_id,is_default) VALUES($1,$2,$3,$4,true)
    ON CONFLICT (extension_id,owner_user_id) WHERE is_default DO NOTHING`, [randomUUID(), extensionId, organizationId, userId]);
  const id = (await tx.query<{ id: string }>("SELECT id FROM organization_mcp_accounts WHERE extension_id=$1 AND owner_user_id=$2 AND is_default",
    [extensionId, userId])).rows[0]!.id;
  await tx.query("UPDATE organization_mcp_oauth SET account_id=$3 WHERE extension_id=$1 AND owner_user_id=$2 AND account_id IS NULL", [extensionId, userId, id]);
  return id;
}

/** The caller's accounts per server, Default first. */
export async function mcpAccounts(tx: Tx, userId: string, extensionIds: readonly string[]): Promise<Map<string, McpAccount[]>> {
  const result = new Map<string, McpAccount[]>(extensionIds.map(id => [id, []]));
  if (!extensionIds.length) return result;
  const rows = (await tx.query<{ extension_id: string; id: string; label: string | null; identity: string | null; is_default: boolean; connected: boolean }>(
    `SELECT a.extension_id,a.id,a.label,a.identity,a.is_default,(EXISTS(SELECT 1 FROM organization_mcp_oauth g
       WHERE g.account_id=a.id AND g.binding=e.oauth_binding AND ${MCP_GRANT_CONNECTED}) OR EXISTS(SELECT 1 FROM organization_mcp_account_grants n
       WHERE n.account_id=a.id AND n.binding=e.oauth_binding AND ${mcpGrantConnected("n")})) AS connected
     FROM organization_mcp_accounts a JOIN organization_extensions e ON e.id=a.extension_id
     WHERE a.owner_user_id=$1 AND a.extension_id=ANY($2::uuid[]) ORDER BY a.is_default DESC,a.created_at,a.id`, [userId, extensionIds])).rows;
  for (const row of rows) result.get(row.extension_id)?.push({ id: row.id, label: row.label, identity: row.identity,
    isDefault: row.is_default, status: row.connected ? "connected" : "needs-auth" });
  return result;
}
