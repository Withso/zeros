import type { Tx } from "../db.js";

/** A member's and an owner scope's choices about a server, as the list shows them. */
export interface McpChoices {
  /** False when the caller turned this organization-shared server off for
   * themselves (D5); a personal server is always true. */
  use: boolean;
  /** Repositories this server is not used in, for everyone it reaches (D45). */
  usedIn: { excluded: string[] };
  /** The caller's account for a repository; any other repository uses the Default account (D21, D22). */
  accountRepositories: { repository: string; accountId: string }[];
}

/** Why resolve left out a server that would otherwise run. */
export type McpOmission = "turned_off" | "excluded";

/** An exclusion row applies to the repository `$name`, or to `$id` when known.
 * A name or an ID alone excludes: a server that should not run stays out
 * after a rename, and a reused name errs toward not running. */
export const mcpExcluded = (row: string, name: string, id: string) =>
  `(${row}.repository=${name} OR (${row}.repository_id IS NOT NULL AND ${row}.repository_id=${id}::bigint))`;

/** An account row applies to the same repository: by ID when both sides know
 * one, so a different repository that took the name does not inherit it;
 * otherwise by name. */
export const mcpAccountRepository = (row: string, name: string, id: string) =>
  `(CASE WHEN ${row}.repository_id IS NOT NULL AND ${id}::bigint IS NOT NULL THEN ${row}.repository_id=${id}::bigint ELSE ${row}.repository=${name} END)`;

export async function mcpChoices(tx: Tx, userId: string, extensionIds: readonly string[]): Promise<Map<string, McpChoices>> {
  const result = new Map<string, McpChoices>(extensionIds.map(id => [id, { use: true, usedIn: { excluded: [] }, accountRepositories: [] }]));
  if (!extensionIds.length) return result;
  const rows = (await tx.query<{ kind: "off" | "excluded" | "account"; extension_id: string; repository: string | null; account_id: string | null }>(
    // A turn-off applies only while the server is organization-shared, as in
    // resolve: a server saved as personal since then lists as used.
    `SELECT 'off' AS kind,o.extension_id,NULL AS repository,NULL::uuid AS account_id FROM organization_mcp_member_off o
       JOIN organization_extensions e ON e.id=o.extension_id AND e.owner_user_id IS NULL WHERE o.user_id=$1 AND o.extension_id=ANY($2::uuid[])
     UNION ALL SELECT 'excluded',extension_id,repository,NULL FROM organization_mcp_repository_exclusions WHERE extension_id=ANY($2::uuid[])
     UNION ALL SELECT 'account',extension_id,repository,account_id FROM organization_mcp_account_repositories WHERE owner_user_id=$1 AND extension_id=ANY($2::uuid[])
     ORDER BY 2,1,3`, [userId, extensionIds])).rows;
  for (const row of rows) {
    const choices = result.get(row.extension_id);
    if (!choices) continue;
    if (row.kind === "off") choices.use = false;
    else if (row.kind === "excluded") choices.usedIn.excluded.push(row.repository!);
    else choices.accountRepositories.push({ repository: row.repository!, accountId: row.account_id! });
  }
  return result;
}
