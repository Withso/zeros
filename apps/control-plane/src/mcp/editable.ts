import type { Tx } from "../db.js";

/** Of `ids`, the organization's MCP servers whose tool rules `userId` may
 * change, as McpStore.allowTool decides it: their own (Myself), and the
 * organization's while they are an admin or owner. A cloud turn's Ask card
 * offers Always allow only for these (mcp-always-allow-v1); allowTool checks
 * again when it saves. Sorted. */
export async function mcpEditableServers(tx: Tx, organizationId: string, userId: string, ids: readonly string[]): Promise<string[]> {
  if (!ids.length) return [];
  return (await tx.query<{ id: string }>(`SELECT e.id::text AS id FROM organization_extensions e
      JOIN organization_members m ON m.org_id=e.org_id AND m.user_id=$2
      WHERE e.org_id=$1 AND e.kind='mcp' AND e.id=ANY($3::uuid[])
        AND (e.owner_user_id=$2 OR (e.owner_user_id IS NULL AND m.role IN ('admin','owner')))
      ORDER BY e.id`, [organizationId, userId, [...new Set(ids)]])).rows.map(row => row.id);
}
