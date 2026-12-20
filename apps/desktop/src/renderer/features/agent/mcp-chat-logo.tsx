// The logo beside an MCP server in the agent chat (Cust-MCP-Chat #1, #3, #4):
// the chat knows a server by its name, and a cloud chat also by its URL.

import { useMemo, useSyncExternalStore } from "react";

import type { RawServer } from "../agent-extensions/mcp-server-model";
import { McpLogo } from "../agent-extensions/customize/mcp-logo";
import { MCP_LOGO_CATALOG } from "../agent-extensions/customize/mcp-logo-catalog";
import { mcpCustomLogos } from "../agent-extensions/customize/mcp-custom-logos";

/** A server as the logo cache knows it. Without a URL, a name a known product
 * keeps ("linear", "Linear") finds that product's logo once Customize has
 * cached it; any other server keeps its letter tile. */
export function mcpChatLogoServer(name: string, url?: string | null): RawServer {
  // Remote, so the logo cache keys it by its host; without a transport it
  // would read as a command server and never find a logo.
  if (url) return { name, transport: "http", url };
  const typed = name.trim().toLowerCase();
  const catalog = MCP_LOGO_CATALOG.find((entry) => entry.id === typed || entry.name.toLowerCase() === typed);
  return catalog ? { name, transport: "http", url: `https://${catalog.domain}/` } : { name };
}

/** `custom`: the logo the row's own server was given, when the chat knows it
 * (a cloud chat's row). Otherwise the logo chosen for a server of this name,
 * as Customize last listed it, in `places` (every place when omitted). */
export function McpChatLogo({ name, url, custom, places }: { name: string; url?: string | null; custom?: string | null; places?: readonly string[] }) {
  const server = useMemo(() => mcpChatLogoServer(name, url), [name, url]);
  const version = useSyncExternalStore(mcpCustomLogos.subscribe, mcpCustomLogos.snapshot, mcpCustomLogos.snapshot);
  const placesKey = places?.join("\n");
  // eslint-disable-next-line react-hooks/exhaustive-deps -- placesKey stands for places; version re-reads the store.
  const remembered = useMemo(() => mcpCustomLogos.forName(name, places), [name, placesKey, version]);
  return <McpLogo server={server} size="header" custom={custom ?? remembered} />;
}
