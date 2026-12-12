// Only the local bridge can supply this in-memory layer; team environment values still pass the spawn hazard filter.

import type { RawSettingsDoc } from "./schema";

type TeamContext = {
  teamId: string | null;
  doc: RawSettingsDoc | null;
};

/** The owner a resolve is for: an organization id, or null for Personal. */
export type SettingsOwner = { organizationId?: string | null };

type SettingsOwnerLookup = (workspacePath: string) => SettingsOwner | null;

let context: TeamContext = { teamId: null, doc: null };
let ownerLookup: SettingsOwnerLookup | null = null;

export function setTeamContext(next: {
  teamId?: string | null;
  doc?: RawSettingsDoc | null;
}): void {
  context = {
    teamId: next.teamId ?? null,
    doc: next.doc ?? null,
  };
}

export function clearTeamContext(): void {
  context = { teamId: null, doc: null };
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

/** The loaded document is the open organization's (D88): a workspace this Mac owns (no organization) shows under
 * every organization and takes it, so switching organization changes what its next resolve gets. A workspace an
 * organization owns only ever takes that organization's document. A resolve with no workspace, or a path outside
 * every registered workspace, stays Personal. */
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
  return organizationId === null || organizationId === teamId ? doc : null;
}
