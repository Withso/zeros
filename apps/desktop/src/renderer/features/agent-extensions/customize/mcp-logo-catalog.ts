// ──────────────────────────────────────────────────────────
// Customize redesign: which logo an MCP server shows (no React)
// ──────────────────────────────────────────────────────────
//
// Lookup order: (1) a small built-in catalog matched by the remote host or
// the stdio package, (2) the icons the server reported when it connected,
// (3) the favicon of the server's own host, (4) a letter tile. The catalog
// maps to the product's canonical domain and name only; it ships no artwork,
// so a catalog match still shows that domain's favicon. It is not a browse
// list. Logos are keyed by this public identity (host or package), never by
// owner, so the same server shows the same logo in every view.

import { safeToolImageSource } from "@zeros/protocol/tool-artwork";

import type { McpServerIconWire } from "../../../platform/bridge/workspace-bridge";
import { asString, transportOf, type RawServer } from "../mcp-server-model";
import { MCP_LOGO_MAX_CANDIDATES } from "./mcp-logo-cache";

export interface McpCatalogEntry {
  id: string;
  /** The product's display name. */
  name: string;
  /** The canonical domain whose favicon is the product's logo. */
  domain: string;
  /** Hosts the product owns: each matches itself and its subdomains. */
  hosts: readonly string[];
  /** npm or PyPI package names and container images, without a version. */
  packages: readonly string[];
}

/** Products whose servers people commonly add. Hosts are only domains the
 * product itself controls, so a suffix match can't be spoofed by a third
 * party's subdomain. */
export const MCP_LOGO_CATALOG: readonly McpCatalogEntry[] = [
  { id: "asana", name: "Asana", domain: "asana.com", hosts: ["asana.com"], packages: [] },
  { id: "atlassian", name: "Atlassian", domain: "atlassian.com", hosts: ["atlassian.com"], packages: [] },
  { id: "canva", name: "Canva", domain: "canva.com", hosts: ["canva.com"], packages: [] },
  { id: "chrome-devtools", name: "Chrome DevTools", domain: "developer.chrome.com", hosts: [], packages: ["chrome-devtools-mcp"] },
  { id: "cloudflare", name: "Cloudflare", domain: "cloudflare.com", hosts: ["cloudflare.com"], packages: [] },
  { id: "context7", name: "Context7", domain: "context7.com", hosts: ["context7.com"], packages: ["@upstash/context7-mcp"] },
  { id: "figma", name: "Figma", domain: "figma.com", hosts: ["figma.com"], packages: [] },
  {
    id: "github", name: "GitHub", domain: "github.com", hosts: ["githubcopilot.com", "github.com"],
    packages: ["@modelcontextprotocol/server-github", "ghcr.io/github/github-mcp-server"],
  },
  { id: "huggingface", name: "Hugging Face", domain: "huggingface.co", hosts: ["huggingface.co"], packages: [] },
  { id: "linear", name: "Linear", domain: "linear.app", hosts: ["linear.app"], packages: [] },
  { id: "neon", name: "Neon", domain: "neon.tech", hosts: ["neon.tech"], packages: ["@neondatabase/mcp-server-neon"] },
  { id: "notion", name: "Notion", domain: "notion.com", hosts: ["notion.com"], packages: ["@notionhq/notion-mcp-server"] },
  { id: "paypal", name: "PayPal", domain: "paypal.com", hosts: ["paypal.com"], packages: [] },
  {
    id: "postgres", name: "Postgres", domain: "postgresql.org", hosts: [],
    packages: ["@modelcontextprotocol/server-postgres", "mcp-postgres", "postgres-mcp", "mcp-server-postgres", "mcp/postgres"],
  },
  { id: "playwright", name: "Playwright", domain: "playwright.dev", hosts: [], packages: ["@playwright/mcp"] },
  { id: "sentry", name: "Sentry", domain: "sentry.io", hosts: ["sentry.dev", "sentry.io"], packages: ["@sentry/mcp-server"] },
  { id: "stripe", name: "Stripe", domain: "stripe.com", hosts: ["stripe.com"], packages: ["@stripe/mcp"] },
  { id: "supabase", name: "Supabase", domain: "supabase.com", hosts: ["supabase.com"], packages: ["@supabase/mcp-server-supabase"] },
  { id: "vercel", name: "Vercel", domain: "vercel.com", hosts: ["vercel.com"], packages: [] },
  { id: "zapier", name: "Zapier", domain: "zapier.com", hosts: ["zapier.com"], packages: [] },
];

const BY_PACKAGE = new Map(MCP_LOGO_CATALOG.flatMap((entry) => entry.packages.map((name) => [name, entry] as const)));

/** The catalog entry for a host: the host itself or a parent domain. */
export function catalogForHost(host: string): McpCatalogEntry | null {
  const value = host.toLowerCase().replace(/\.$/, "");
  return MCP_LOGO_CATALOG.find((entry) => entry.hosts.some((owned) => value === owned || value.endsWith(`.${owned}`))) ?? null;
}

const RUNNERS = new Set(["npx", "bunx", "pnpx", "uvx"]);
const SUBCOMMAND_RUNNERS: Record<string, string> = { pnpm: "dlx", yarn: "dlx", npm: "exec", bun: "x", pipx: "run" };
/** Runner flags that take the next argument as their value. */
const VALUE_FLAGS = new Set(["-p", "--package", "--from", "--with", "--python", "--registry", "--cache"]);

function commandName(command: string): string {
  return (command.split(/[\\/]/).pop() ?? "").toLowerCase().replace(/\.(?:cmd|exe|bat)$/, "");
}

/** A package name without its version (`@scope/name@1.2` → `@scope/name`,
 * `name==1.2` → `name`, `ghcr.io/o/i:tag` → `ghcr.io/o/i`). */
export function packageName(value: string): string {
  let name = value.trim();
  const at = name.indexOf("@", name.startsWith("@") ? 1 : 0);
  if (at > 0) name = name.slice(0, at);
  name = name.replace(/(?:==|>=|<=|~=|!=).*$/, "");
  const lastSlash = name.lastIndexOf("/");
  const colon = name.indexOf(":", lastSlash + 1);
  if (colon > 0) name = name.slice(0, colon);
  return name.toLowerCase();
}

/** The package a stdio command runs, for `npx`, `bunx`, `pnpx`, `uvx`,
 * `pnpm dlx`, `yarn dlx`, `npm exec`, `bun x` and `pipx run`; a container
 * image only when it is a catalog image. */
export function stdioPackage(server: RawServer): string | null {
  const command = asString(server.command).trim();
  const args = Array.isArray(server.args) ? server.args.filter((arg): arg is string => typeof arg === "string") : [];
  const runner = commandName(command);
  if (runner === "docker" || runner === "podman") {
    return args.map(packageName).find((name) => BY_PACKAGE.has(name)) ?? null;
  }
  let rest: string[];
  if (RUNNERS.has(runner)) rest = args;
  else if (SUBCOMMAND_RUNNERS[runner] && args[0] === SUBCOMMAND_RUNNERS[runner]) rest = args.slice(1);
  else return null;
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index]!.trim();
    if (!arg) continue;
    if (arg === "--") continue;
    if (arg.startsWith("--package=")) return packageName(arg.slice("--package=".length)) || null;
    if (VALUE_FLAGS.has(arg)) {
      // `npx -p <pkg> <bin>` names the package explicitly.
      if (arg === "-p" || arg === "--package" || arg === "--from") return rest[index + 1] ? packageName(rest[index + 1]!) || null : null;
      index++;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return packageName(arg) || null;
  }
  return null;
}

export interface McpLogoIdentity {
  /** The cache key, or null when nothing identifies the product. */
  key: string | null;
  catalog: McpCatalogEntry | null;
  /** The remote server's host, lowercased. */
  host: string | null;
  /** The letter-tile character. */
  letter: string;
}

/** What identifies a server's product, from its definition alone. */
export function mcpLogoIdentity(server: RawServer): McpLogoIdentity {
  const letter = (asString(server.name).match(/[\p{L}\p{N}]/u)?.[0] ?? "?").toLocaleUpperCase();
  if (transportOf(server) === "stdio") {
    const name = stdioPackage(server);
    const catalog = name ? BY_PACKAGE.get(name) ?? null : null;
    return { key: catalog ? `catalog:${catalog.id}` : name ? `pkg:${name}` : null, catalog, host: null, letter };
  }
  let host: string | null = null;
  let origin = "";
  let path = "";
  try {
    const url = new URL(asString(server.url).trim());
    host = url.hostname.toLowerCase().replace(/\.$/, "") || null;
    origin = `${url.protocol}//${host}${url.port ? `:${url.port}` : ""}`;
    path = url.pathname;
  } catch { /* no host */ }
  const catalog = host ? catalogForHost(host) : null;
  // One host can serve many unrelated servers (gateways, hosting services,
  // local ports), so an unknown server's logo is keyed by its origin and path,
  // and one server's reported icon never becomes another's. The path is hashed
  // because some servers carry a key in it.
  return { key: catalog ? `catalog:${catalog.id}` : host ? `host:${origin}#${pathKey(path)}` : null, catalog, host, letter };
}

/** The name to show: a known product's own name ("Linear") when the server
 * kept the catalog's id as its name ("linear"); otherwise the name as typed,
 * so a renamed server ("linear-dev") keeps its name. */
export function mcpDisplayName(server: RawServer): string {
  const name = asString(server.name).trim();
  const { catalog } = mcpLogoIdentity(server);
  if (!catalog || !name) return name;
  const typed = name.toLowerCase();
  return typed === catalog.id || typed === catalog.name.toLowerCase() ? catalog.name : name;
}

/** Where a server's logo comes from, in a line under its name
 * (Cust-MCP-Add-flows #2, States #3): a known product's website, the
 * server's own website, or its package; null when nothing identifies it and
 * it keeps its letter. The logo can't be changed by hand yet. */
export function mcpLogoSourceText(server: RawServer): string | null {
  if (transportOf(server) === "stdio") return stdioPackage(server) ? "Logo found from the package." : null;
  const { catalog, host } = mcpLogoIdentity(server);
  const domain = catalog?.domain ?? (host && faviconUrl(host) ? host : null);
  return domain ? `Logo from ${domain}.` : null;
}

/** A short FNV-1a digest of a URL path, so cache keys never hold the path. */
function pathKey(path: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < path.length; index++) {
    hash ^= path.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

/** The favicon address of a public domain, or null for local, private or
 * malformed hosts (the same rule tool artwork uses). */
export function faviconUrl(domain: string): string | null {
  const source = safeToolImageSource(`https://${domain}/favicon.ico`);
  return source?.startsWith("https:") ? source : null;
}

/** Reported icons, best first: one for any theme, then light, then dark. */
function orderedIcons(icons: readonly McpServerIconWire[] | undefined): string[] {
  const rank = (icon: McpServerIconWire) => (icon.theme === undefined ? 0 : icon.theme === "light" ? 1 : 2);
  return [...(icons ?? [])]
    .sort((a, b) => rank(a) - rank(b))
    .flatMap((icon) => { const src = safeToolImageSource(icon.src); return src ? [src] : []; });
}

/** The image sources to try for one server, in lookup order, at most
 * `MCP_LOGO_MAX_CANDIDATES` with any favicon kept. A host's own favicon is
 * fetched only for servers the person has in Zeros (`fetchHost`); a server
 * found in another tool's config contacts only catalog domains. */
export function mcpLogoCandidates(identity: McpLogoIdentity, input: { icons?: readonly McpServerIconWire[]; fetchHost: boolean }): string[] {
  const catalogFavicon = identity.catalog ? faviconUrl(identity.catalog.domain) : null;
  const hostFavicon = !identity.catalog && identity.host && input.fetchHost ? faviconUrl(identity.host) : null;
  const favicons = [catalogFavicon, hostFavicon].filter((src): src is string => src !== null);
  const icons = [...new Set(orderedIcons(input.icons))].filter((src) => !favicons.includes(src)).slice(0, MCP_LOGO_MAX_CANDIDATES - favicons.length);
  return [...(catalogFavicon ? [catalogFavicon] : []), ...icons, ...(hostFavicon ? [hostFavicon] : [])];
}
