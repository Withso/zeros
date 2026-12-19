import type { SessionToolInventoryEntry } from "@zeros/protocol/agent-extensions";

import { isMcpCustomLogo } from "../../../../shared/mcp-custom-logo";

/** A cloud chat's server row id: `<name>_<Zeros id without dashes>` (cloud worker driverMcpKey). */
const CLOUD_ROW_ID = /_([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/;

/** Both your server and your organization's of the same name reach a cloud
 * chat (D2, D21): name the organization's by the organization, "Linear · Acme",
 * so you and the agent can tell them apart. With both run the control plane
 * delivers that copy under a generated name (`Linear-acme`); it shows by the
 * name it is configured with. Returns names by row id, only for rows that
 * need one. */
export function mcpOwnerNames(
  entries: readonly Pick<SessionToolInventoryEntry, "id" | "name">[],
  extensions: readonly { id: string; owner: "user" | "organization"; config?: { name?: unknown } }[],
  organizationName: string | null,
): Map<string, string> {
  const names = new Map<string, string>();
  if (!organizationName) return names;
  const counts = new Map<string, number>();
  for (const entry of entries) counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1);
  const byId = new Map(extensions.map((extension) => [extension.id, extension]));
  for (const entry of entries) {
    const match = CLOUD_ROW_ID.exec(entry.id);
    const extension = match ? byId.get(match.slice(1).join("-")) : undefined;
    if (extension?.owner !== "organization") continue;
    const configured = typeof extension.config?.name === "string" && extension.config.name.trim() ? extension.config.name.trim() : null;
    if ((counts.get(entry.name) ?? 0) >= 2) names.set(entry.id, `${configured ?? entry.name} · ${organizationName}`);
    else if (configured && configured !== entry.name) names.set(entry.id, `${configured} · ${organizationName}`);
  }
  return names;
}

/** A cloud chat's server URLs by row id, for each row's logo. */
export function mcpRowUrls(
  entries: readonly Pick<SessionToolInventoryEntry, "id">[],
  extensions: readonly { id: string; config?: { url?: unknown } }[],
): Map<string, string> {
  const urls = new Map<string, string>();
  const byId = new Map(extensions.map((extension) => [extension.id, extension]));
  for (const entry of entries) {
    const match = CLOUD_ROW_ID.exec(entry.id);
    const url = match ? byId.get(match.slice(1).join("-"))?.config?.url : undefined;
    if (typeof url === "string" && url.trim()) urls.set(entry.id, url.trim());
  }
  return urls;
}

/** A cloud chat's chosen server logos by row id (Cust-MCP-Add-flows #2). */
export function mcpRowLogos(
  entries: readonly Pick<SessionToolInventoryEntry, "id">[],
  extensions: readonly { id: string; logo?: string | null | undefined }[],
): Map<string, string> {
  const logos = new Map<string, string>();
  const byId = new Map(extensions.map((extension) => [extension.id, extension]));
  for (const entry of entries) {
    const match = CLOUD_ROW_ID.exec(entry.id);
    const logo = match ? byId.get(match.slice(1).join("-"))?.logo : undefined;
    if (isMcpCustomLogo(logo)) logos.set(entry.id, logo);
  }
  return logos;
}

/** A cloud chat's rows by their server's place in the list Customize reads
 * (Cust-MCP-Chat #3), so the composer lists them in Customize's order. */
export function mcpCustomizeOrder(
  entries: readonly Pick<SessionToolInventoryEntry, "id">[],
  extensions: readonly { id: string }[],
): Map<string, number> {
  const places = new Map(extensions.map((extension, index) => [extension.id, index]));
  const order = new Map<string, number>();
  for (const entry of entries) {
    const match = CLOUD_ROW_ID.exec(entry.id);
    const place = match ? places.get(match.slice(1).join("-")) : undefined;
    if (place !== undefined) order.set(entry.id, place);
  }
  return order;
}

/** The owner word before a server's status when two of one name reach the
 * chat (Cust-MCP-Edit-flows #4): yours, and the organization's "shared"
 * ("Linear · Acme"); a This computer copy keeps its label alone. */
export function mcpOwnerWords(rows: readonly { id: string; shown: string }[]): Map<string, string> {
  const SEPARATOR = " · ";
  const base = (shown: string) => shown.split(SEPARATOR)[0]!;
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(base(row.shown), (counts.get(base(row.shown)) ?? 0) + 1);
  const words = new Map<string, string>();
  for (const row of rows) {
    if ((counts.get(base(row.shown)) ?? 0) < 2) continue;
    const suffix = row.shown.includes(SEPARATOR) ? row.shown.slice(row.shown.indexOf(SEPARATOR) + SEPARATOR.length) : null;
    if (suffix === null) words.set(row.id, "yours");
    else if (suffix !== "This computer") words.set(row.id, "shared");
  }
  return words;
}
