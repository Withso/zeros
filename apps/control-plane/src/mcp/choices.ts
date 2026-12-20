import type { Tx } from "../db.js";

/** A member's and an owner scope's choices about a server, as the list shows them. */
export interface McpChoices {
  /** False when the caller turned this organization-shared server off for
   * themselves (D5); a personal server is always true, and so is a required
   * one while it stays required (D81). */
  use: boolean;
  /** An organization admin requires this shared server: members cannot turn
   * it off for themselves (D81). Always false for a personal server. */
  required: boolean;
  /** Repositories this server is not used in, for everyone it reaches (D45).
   * `newRepositories` (migration 0328): false when it is used only in the
   * repositories `included` names, so a repository added later starts
   * without it; an exclusion still wins. `included` is empty while true.
   * Clients in the field parse `usedIn` loosely and ignore both. */
  usedIn: { excluded: string[]; included: string[]; newRepositories: boolean };
  /** The caller's account for a repository; any other repository uses the Default account (D21, D22). */
  accountRepositories: { repository: string; accountId: string }[];
  /** D57, sent only while MCP_BOTH_RUN is on: the caller's own copy of this
   * organization server's name is switched off, which keeps this one off for
   * them too. Absent otherwise. */
  offByCopy?: true;
}

/** A required server's turn-off and D57 off-by-copy are ignored (D81). `$id` is the server's ID. */
export const mcpRequired = (id: string) => `EXISTS(SELECT 1 FROM organization_mcp_required r WHERE r.extension_id=${id})`;

/** Why resolve left out a server that would otherwise run. */
export type McpOmission = "turned_off" | "excluded";

/** A choice row (an exclusion or an account) applies to the repository
 * `$name` with GitHub ID `$id`: by ID when both sides know one, so a renamed
 * repository keeps its choices and a different repository that took the name
 * does not inherit them; otherwise by name. */
export const mcpRepositoryChoice = (row: string, name: string, id: string) =>
  `(CASE WHEN ${row}.repository_id IS NOT NULL AND ${id}::bigint IS NOT NULL THEN ${row}.repository_id=${id}::bigint ELSE ${row}.repository=${name} END)`;

/** The rows a new choice about the repository `$name` replaces. With its
 * GitHub ID `$id`: rows with that ID under any name, and rows under `$name`
 * that recorded no ID. A row a different repository saved under this name
 * keeps its own ID and stays. Without an ID (clearing a repository that can no
 * longer be admitted): rows under `$name`, and rows with an ID `$recorded`
 * that saved MCP rows recorded for that name. */
export const mcpRepositoryChoiceTarget = (row: string, name: string, id: string, recorded: string) =>
  `(CASE WHEN ${id}::bigint IS NOT NULL THEN ${row}.repository_id=${id}::bigint OR (${row}.repository_id IS NULL AND ${row}.repository=${name})
    ELSE ${row}.repository=${name} OR ${row}.repository_id=ANY(${recorded}::bigint[]) END)`;

/** The choices of a server nobody has made any about. */
export const noMcpChoices = (): McpChoices => ({ use: true, required: false, usedIn: { excluded: [], included: [], newRepositories: true }, accountRepositories: [] });

/** Whether a server is left out of the repository `$name` with GitHub ID `$id`
 * by Used in: excluded there, or new repositories are off (0328) and no
 * inclusion names it. `$server` is the server's ID. */
export const mcpExcludedIn = (server: string, name: string, id: string) =>
  `(EXISTS(SELECT 1 FROM organization_mcp_repository_exclusions x WHERE x.extension_id=${server} AND ${mcpRepositoryChoice("x", name, id)})
    OR (EXISTS(SELECT 1 FROM organization_mcp_new_repositories_off n WHERE n.extension_id=${server})
      AND NOT EXISTS(SELECT 1 FROM organization_mcp_repository_inclusions i WHERE i.extension_id=${server} AND ${mcpRepositoryChoice("i", name, id)})))`;

export async function mcpChoices(tx: Tx, userId: string, extensionIds: readonly string[]): Promise<Map<string, McpChoices>> {
  const result = new Map<string, McpChoices>(extensionIds.map(id => [id, noMcpChoices()]));
  if (!extensionIds.length) return result;
  const rows = (await tx.query<{ kind: "off" | "required" | "excluded" | "included" | "new_off" | "account"; extension_id: string; repository: string | null; account_id: string | null }>(
    // A turn-off applies only while the server is organization-shared and not
    // required, as in resolve: a server saved as personal since then, or
    // required, lists as used. The turn-off itself is kept.
    `SELECT 'off' AS kind,o.extension_id,NULL AS repository,NULL::uuid AS account_id FROM organization_mcp_member_off o
       JOIN organization_extensions e ON e.id=o.extension_id AND e.owner_user_id IS NULL WHERE o.user_id=$1 AND o.extension_id=ANY($2::uuid[])
       AND NOT EXISTS(SELECT 1 FROM organization_mcp_required r WHERE r.extension_id=o.extension_id)
     UNION ALL SELECT 'required',r.extension_id,NULL,NULL FROM organization_mcp_required r
       JOIN organization_extensions e ON e.id=r.extension_id AND e.owner_user_id IS NULL WHERE r.extension_id=ANY($2::uuid[])
     UNION ALL SELECT 'excluded',extension_id,repository,NULL FROM organization_mcp_repository_exclusions WHERE extension_id=ANY($2::uuid[])
     UNION ALL SELECT 'included',extension_id,repository,NULL FROM organization_mcp_repository_inclusions WHERE extension_id=ANY($2::uuid[])
     UNION ALL SELECT 'new_off',extension_id,NULL,NULL FROM organization_mcp_new_repositories_off WHERE extension_id=ANY($2::uuid[])
     UNION ALL SELECT 'account',extension_id,repository,account_id FROM organization_mcp_account_repositories WHERE owner_user_id=$1 AND extension_id=ANY($2::uuid[])
     ORDER BY 2,1,3`, [userId, extensionIds])).rows;
  for (const row of rows) {
    const choices = result.get(row.extension_id);
    if (!choices) continue;
    if (row.kind === "off") choices.use = false;
    else if (row.kind === "required") choices.required = true;
    // Two repositories that held one name each keep their own row; the list names it once.
    else if (row.kind === "excluded") { if (!choices.usedIn.excluded.includes(row.repository!)) choices.usedIn.excluded.push(row.repository!); }
    else if (row.kind === "included") { if (!choices.usedIn.included.includes(row.repository!)) choices.usedIn.included.push(row.repository!); }
    else if (row.kind === "new_off") choices.usedIn.newRepositories = false;
    else choices.accountRepositories.push({ repository: row.repository!, accountId: row.account_id! });
  }
  return result;
}
