// Only the local bridge can supply this in-memory layer; team environment values still pass the spawn hazard filter.

import type { RawSettingsDoc } from "./schema";

type TeamContext = {
  teamId: string | null;
  doc: RawSettingsDoc | null;
  /** The selected organization's cloud, when it has one: Local chats in
   * workspaces this Mac owns get its Myself and organization MCP servers. */
  mcpOrganizationId: string | null;
};

/** The owner a resolve is for: an organization id, or null for Personal. */
export type SettingsOwner = { organizationId?: string | null };

type SettingsOwnerLookup = (workspacePath: string) => SettingsOwner | null;

let context: TeamContext = { teamId: null, doc: null, mcpOrganizationId: null };
let ownerLookup: SettingsOwnerLookup | null = null;

export function setTeamContext(next: {
  teamId?: string | null;
  doc?: RawSettingsDoc | null;
  mcpOrganizationId?: string | null;
}): void {
  const teamId = next.teamId ?? null;
  context = {
    teamId,
    doc: next.doc ?? null,
    // Only the selected organization's own cloud; never another owner's.
    mcpOrganizationId: teamId !== null && next.mcpOrganizationId === teamId ? teamId : null,
  };
}

export function clearTeamContext(): void {
  context = { teamId: null, doc: null, mcpOrganizationId: null };
}

/** The organization whose Myself and organization MCP servers Local chats in a
 * workspace this Mac owns get, or null (no selection, the device entry, or a
 * selection without a cloud). */
export function getLocalChatMcpOrganizationId(): string | null {
  return context.mcpOrganizationId;
}

export function getTeamDoc(): RawSettingsDoc | null {
  return context.doc;
}

export function getTeamContextMeta(): { teamId: string | null } {
  return { teamId: context.teamId };
}

/** The engine registers its workspace registry here; without it every workspace path resolves as Personal. */
export function configureSettingsOwnerLookup(
  lookup: SettingsOwnerLookup | null,
): void {
  ownerLookup = lookup;
}

/** Settings that run a command in the checkout, or decide whether one runs: setup, run and archive scripts, Design
 * style builds, submodule fetches and MCP server commands. In a workspace this Mac owns, the open organization's
 * document never supplies them (D88); they come only from the person's own layers. An organization-owned workspace
 * keeps its organization's. */
export const DEVICE_WORKSPACE_PERSONAL_ONLY_KEYS = [
  "scripts.setup",
  "scripts.run",
  "scripts.run_actions",
  "scripts.archive",
  "scripts.archive_required",
  "scripts.auto_run_after_setup",
  "design.style_builds",
  "design.repository_style_builds",
  "git.fetch_submodules",
  "mcp",
] as const;

function withoutKeys(doc: RawSettingsDoc, keys: readonly string[]): RawSettingsDoc {
  const out: RawSettingsDoc = { ...doc };
  for (const key of keys) {
    const [table, name] = key.split(".") as [string, string | undefined];
    if (name === undefined) { delete out[table]; continue; }
    const value = out[table];
    if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, name)) continue;
    const rest: RawSettingsDoc = { ...(value as RawSettingsDoc) };
    delete rest[name];
    if (Object.keys(rest).length) out[table] = rest;
    else delete out[table];
  }
  return out;
}

/** The loaded document is the open organization's (D88): a workspace this Mac owns (no organization) shows under
 * every organization and takes it, so switching organization changes what its next resolve gets, except the keys
 * that run commands (`DEVICE_WORKSPACE_PERSONAL_ONLY_KEYS`). A workspace an organization owns only ever takes that
 * organization's whole document. A resolve with no workspace, or a path outside every registered workspace, stays
 * Personal. */
export function teamDocFor(
  workspacePath: string | undefined,
  owner?: SettingsOwner,
): RawSettingsDoc | null {
  const { teamId, doc } = context;
  if (!doc || teamId === null) return null;
  if (!owner && !workspacePath) return null;
  let resolvedOwner = owner ?? null;
  if (!owner && workspacePath) {
    try {
      resolvedOwner = ownerLookup?.(workspacePath) ?? null;
    } catch {
      return null;
    }
  }
  if (!resolvedOwner) return null;
  const organizationId = resolvedOwner.organizationId?.trim() || null;
  if (organizationId === null) return withoutKeys(doc, DEVICE_WORKSPACE_PERSONAL_ONLY_KEYS);
  return organizationId === teamId ? doc : null;
}
