// ──────────────────────────────────────────────────────────
// Customize redesign: the view model (no React, unit-tested)
// ──────────────────────────────────────────────────────────
//
// "Install MCPs for [This computer | Myself | <Org> | Repositories ›]". Each
// view is one storage owner:
//   local          This computer: the user settings layer on this Mac.
//   user           Myself: control-plane servers owned by me in the org.
//   org            <Org>: control-plane servers owned by the organization.
//   repo:<id>      A repository on this computer (its personal local layer).
//   gh:<owner/n>   An organization repository from the GitHub catalog.
// The last view is remembered per organization and validated like
// decodeCustomizeScope: a removed repository falls back to This computer.

import { githubRemoteRepository } from "../../../../engine/settings/remote-identity-key";
import { asString, transportOf, type RawServer } from "../mcp-server-model";
import { isDeviceOrganizationEntry } from "../../team/personal-organization";

export type CustomizeViewId = "local" | "user" | "org" | `repo:${string}` | `gh:${string}`;

export const CUSTOMIZE_VIEW_KEY_PREFIX = "customize:view:";
/** The owners that have a remembered view, oldest first (bounded). */
export const CUSTOMIZE_VIEW_OWNERS_KEY = "customize:view-owners";
export const CUSTOMIZE_VIEW_OWNERS_MAX = 16;
/** The device entry's owner; organizations, a default one included, use their id. */
export const LOCAL_VIEW_OWNER = "local";

export function customizeViewOwner(organization: { id: string } | null | undefined): string {
  return !organization || isDeviceOrganizationEntry(organization) ? LOCAL_VIEW_OWNER : organization.id;
}

export function customizeViewKey(owner: string): string {
  return `${CUSTOMIZE_VIEW_KEY_PREFIX}${owner}`;
}

/** Where an organization's repository servers run, as the legacy page's
 * "Repository connection" chooses: the Mac's GitHub connection or the
 * organization's Cloud GitHub. It selects the repository catalog and the
 * admission a repository write is checked against. */
export type GithubPlacement = "local" | "cloud";
export const CUSTOMIZE_PLACEMENT_KEY_PREFIX = "customize:github-placement:";

export function customizePlacementKey(owner: string): string {
  return `${CUSTOMIZE_PLACEMENT_KEY_PREFIX}${owner}`;
}

export function decodeGithubPlacement(raw: unknown): GithubPlacement {
  return raw === "cloud" ? "cloud" : "local";
}

/** Myself servers moved here from This computer that still ask for one sign-in
 * for cloud chats (Cust-MCP-RunsIn #4), by row key (`cloud:<id>`), oldest
 * first. Ids are unique across organizations, so one list serves every owner. */
export const MOVED_TO_MYSELF_KEY = "customize:moved-to-myself";
export const MOVED_TO_MYSELF_MAX = 64;
const MOVED_ROW_KEY = /^cloud:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function decodeMovedToMyself(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((key): key is string => typeof key === "string" && MOVED_ROW_KEY.test(key)))].slice(-MOVED_TO_MYSELF_MAX);
}

export function rememberMovedToMyself(keys: readonly string[], key: string): string[] {
  return [...keys.filter((other) => other !== key), key].slice(-MOVED_TO_MYSELF_MAX);
}

/** The moved servers that no longer ask: signed in, or not a sign-in server
 * any more. Rows of other owners aren't listed here, so they stay. */
export function settledMovedToMyself(keys: readonly string[], rows: readonly { key: string; server: RawServer; cloud?: { oauth?: { status: string } } }[]): string[] {
  const listed = new Map(rows.map((row) => [row.key, row]));
  return keys.filter((key) => {
    const row = listed.get(key);
    return !!row && (row.server.auth !== "oauth" || row.cloud?.oauth?.status === "connected");
  });
}

/** Every setting remembered for one owner, removed together on eviction. */
export function customizeOwnerSettingKeys(owner: string): string[] {
  return [customizeViewKey(owner), customizePlacementKey(owner)];
}

export function isCloudView(view: CustomizeViewId): boolean {
  return view === "user" || view === "org" || view.startsWith("gh:");
}

export function localRepoOfView(view: CustomizeViewId): string | null {
  return view.startsWith("repo:") ? view.slice("repo:".length) : null;
}

export function githubRepoOfView(view: CustomizeViewId): string | null {
  return view.startsWith("gh:") ? view.slice("gh:".length) : null;
}

// ── D84: a checkout on this Mac as its GitHub repository ──

/** The GitHub repository (`owner/name`, lowercased) a remote URL names, as
 * the engine resolves a checkout's organization servers (a `github.com-<account>`
 * SSH alias included, D93); null for another host or a local-path remote. */
export function githubRepositoryOfRemote(url: string | null | undefined): string | null {
  const repository = url ? githubRemoteRepository(url) : null;
  return repository ? `${repository.owner}/${repository.repo}`.toLowerCase() : null;
}

/** The checkout whose own skills a view lists, read-only: a checkout view's,
 * or for a GitHub repository view the first checkout of it on this Mac.
 * Skills stay on this computer (D14), so without a checkout there are none. */
export function skillsRepoRoot(view: CustomizeViewId, projects: readonly { id: string; repoRoot: string; originUrl?: string | null }[]): string | undefined {
  const checkout = localRepoOfView(view);
  if (checkout) return projects.find((project) => project.id === checkout)?.repoRoot;
  const repository = githubRepoOfView(view)?.toLowerCase();
  return repository ? projects.find((project) => githubRepositoryOfRemote(project.originUrl) === repository)?.repoRoot : undefined;
}

/** The organization repository a local checkout is (D84): its origin remote,
 * the remote the organization runtime resolves a checkout by, matched
 * against the repositories the organization knows. Returns the known
 * spelling, or null to keep the view to This computer. */
export function checkoutRepository(originUrl: string | null | undefined, known: Iterable<string>): string | null {
  const repository = githubRepositoryOfRemote(originUrl);
  if (!repository) return null;
  for (const name of known) if (name.toLowerCase() === repository) return name;
  return null;
}

export interface CustomizeViewContext {
  /** Live project ids on this computer. */
  localRepoIds: ReadonlySet<string>;
  /** False while the project list may still be hydrating (empty at boot). */
  localReposConfirmed: boolean;
  /** Organization repositories (lowercased `owner/name`), or null until the
   * catalog has been read for this organization. */
  githubRepos: ReadonlySet<string> | null;
  /** Repositories the organization keeps servers for (lowercased), or null
   * until its servers are read. One no longer in the catalog stays open: the
   * view says access was lost and keeps its servers (Cust-MCP-Repo-view #5). */
  serverRepos?: ReadonlySet<string> | null;
  /** The signed-in account's organization has no cloud (a personal one
   * without Pro): Zeros keeps no Myself or organization servers for it, so
   * only This computer and its repositories open (D90). */
  noCloud?: boolean;
}

/** The view a stored value restores to, and whether the stored value is
 * stale and should be written back. Unknown repositories stay selected while
 * their list is unconfirmed so a slow catalog never snaps the page away. */
export function resolveCustomizeView(raw: unknown, context: CustomizeViewContext): { view: CustomizeViewId; prune: boolean } {
  // The stored view stays, for when the organization gets cloud.
  if (context.noCloud && (raw === "user" || raw === "org" || (typeof raw === "string" && raw.startsWith("gh:")))) return { view: "local", prune: false };
  if (raw === "local" || raw === "user" || raw === "org") return { view: raw, prune: false };
  if (typeof raw === "string" && raw.startsWith("repo:") && raw.length > "repo:".length) {
    const id = raw.slice("repo:".length);
    if (context.localRepoIds.has(id)) return { view: raw as CustomizeViewId, prune: false };
    return context.localReposConfirmed ? { view: "local", prune: true } : { view: raw as CustomizeViewId, prune: false };
  }
  if (typeof raw === "string" && /^gh:[^/\s]+\/[^/\s]+$/.test(raw)) {
    const repository = raw.slice(3).toLowerCase();
    if (!context.githubRepos || context.githubRepos.has(repository)) return { view: raw as CustomizeViewId, prune: false };
    if (context.serverRepos === null) return { view: raw as CustomizeViewId, prune: false };
    return context.serverRepos?.has(repository)
      ? { view: raw as CustomizeViewId, prune: false }
      : { view: "local", prune: true };
  }
  return { view: "local", prune: raw !== null && raw !== undefined };
}

function ownerList(raw: unknown): string[] {
  return Array.isArray(raw) ? [...new Set(raw.filter((value): value is string => typeof value === "string" && value.length > 0))] : [];
}

/** Records an owner as most recent. Owners past the bound are evicted; their
 * stored view is removed by the caller. */
export function rememberViewOwner(raw: unknown, owner: string, max = CUSTOMIZE_VIEW_OWNERS_MAX): { owners: string[]; evicted: string[] } {
  const owners = [...ownerList(raw).filter((value) => value !== owner), owner];
  const evicted = owners.length > max ? owners.splice(0, owners.length - max) : [];
  return { owners, evicted };
}

/** Drops owners that are no longer organizations of this account. The device
 * owner is always live. Null `live` (not yet confirmed) prunes nothing. */
export function pruneViewOwners(raw: unknown, live: ReadonlySet<string> | null): { owners: string[]; evicted: string[] } {
  const owners = ownerList(raw);
  if (!live) return { owners, evicted: [] };
  const kept = owners.filter((owner) => owner === LOCAL_VIEW_OWNER || live.has(owner));
  return { owners: kept, evicted: owners.filter((owner) => !kept.includes(owner)) };
}

// ── Rows and attention ───────────────────────────────────

export type McpRowTone = "neutral" | "success" | "warning" | "error";

/** One amber dot for anything that needs the person: an enabled server that
 * needs sign-in or failed (D32). A switched-off server needs nothing. */
export function rowNeedsAttention(row: { server: RawServer; tone: McpRowTone }): boolean {
  return row.server.enabled !== false && (row.tone === "warning" || row.tone === "error");
}

/** The views with something needing attention, for the picker's dots. */
export function viewsNeedingAttention(rows: readonly { views: readonly CustomizeViewId[]; server: RawServer; tone: McpRowTone }[]): Set<CustomizeViewId> {
  const views = new Set<CustomizeViewId>();
  for (const row of rows) if (rowNeedsAttention(row)) for (const view of row.views) views.add(view);
  return views;
}

// ── D37: the same address in another view ────────────────

/** A comparable address: a URL without case, default port or trailing slash,
 * or a command with its arguments. Empty when there is nothing to compare. */
export function mcpAddress(server: RawServer): string {
  if (transportOf(server) !== "stdio") {
    const raw = asString(server.url).trim();
    if (!raw) return "";
    try {
      const url = new URL(raw);
      const path = url.pathname.replace(/\/+$/, "");
      return `url:${url.protocol}//${url.host.toLowerCase()}${path}${url.search}`;
    } catch {
      return `url:${raw.toLowerCase()}`;
    }
  }
  const command = asString(server.command).trim();
  if (!command) return "";
  const args = Array.isArray(server.args) ? server.args.filter((arg): arg is string => typeof arg === "string") : [];
  return `cmd:${[command, ...args].map((part) => part.trim()).filter(Boolean).join(" ")}`;
}

export interface McpAddressEntry {
  view: CustomizeViewId;
  /** The view's label, as the warning names it. */
  viewLabel: string;
  server: RawServer;
}

/** The first server in another view with the same address, if any (D37). */
export function findDuplicateAddress(candidate: RawServer, entries: readonly McpAddressEntry[], target: CustomizeViewId): McpAddressEntry | null {
  const address = mcpAddress(candidate);
  if (!address) return null;
  return entries.find((entry) => entry.view !== target && mcpAddress(entry.server) === address) ?? null;
}

// ── Labels ───────────────────────────────────────────────

export interface McpAvailability {
  storage: "local" | "repo-local" | "inherited" | "found" | "cloud";
  owner?: "organization" | "user";
  repository?: string | null;
  /** A local repository's display name. */
  repositoryName?: string;
}

/** Metadata › Available to: who and where a server runs. */
export function availableToLabel(row: McpAvailability, organizationName: string | null): string {
  const org = organizationName ?? "your organization";
  if (row.storage === "repo-local") return `This computer · ${row.repositoryName ?? "this repository"}`;
  if (row.storage !== "cloud") return "This computer";
  const where = row.repository ? ` · ${row.repository}` : "";
  // Cust-MCP-Roles: an organization server reaches every member's chats.
  return row.owner === "organization" ? `Everyone in ${org}${where || " · local and cloud chats"}` : `You · Myself in ${org}${where}`;
}

export function viewLabel(view: CustomizeViewId, names: { organization: string | null; repository?: string }): string {
  if (view === "local") return "This computer";
  if (view === "user") return "Myself";
  if (view === "org") return names.organization ?? "Organization";
  return names.repository ?? (githubRepoOfView(view) ?? "Repository");
}
