import type { SessionToolInventoryEntry } from "@zeros/protocol/agent-extensions";

/** A cloud chat's server row id: `<name>_<Zeros id without dashes>` (cloud worker driverMcpKey). */
const CLOUD_ROW_ID = /_([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/;

/** Both your server and your organization's of the same name reach a cloud
 * chat (D2, D21): name the organization's by the organization, "Linear · Acme",
 * so you and the agent can tell them apart. Returns names by row id, only for
 * rows that need one. */
export function mcpOwnerNames(
  entries: readonly Pick<SessionToolInventoryEntry, "id" | "name">[],
  extensions: readonly { id: string; owner: "user" | "organization" }[],
  organizationName: string | null,
): Map<string, string> {
  const names = new Map<string, string>();
  if (!organizationName) return names;
  const counts = new Map<string, number>();
  for (const entry of entries) counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1);
  const owners = new Map(extensions.map((extension) => [extension.id, extension.owner]));
  for (const entry of entries) {
    if ((counts.get(entry.name) ?? 0) < 2) continue;
    const match = CLOUD_ROW_ID.exec(entry.id);
    if (match && owners.get(match.slice(1).join("-")) === "organization") names.set(entry.id, `${entry.name} · ${organizationName}`);
  }
  return names;
}
