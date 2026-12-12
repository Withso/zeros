/** The owner that keys a Local ACP settings read (model inventory). A
 * device-owned workspace (no organization) shows under every organization, so
 * the selected owner the renderer sends keys it; "personal" is what desktops
 * sent for the device entry before the default organization was selected
 * directly, and stays the fallback. A historical organization-owned workspace
 * keeps its organization, and a request for another owner is refused. */
export function acpSettingsOwner(
  workspace: { organizationId?: string | null } | null,
  requestedOwner: unknown,
): string {
  const requested = typeof requestedOwner === "string" ? requestedOwner : undefined;
  if (workspace?.organizationId) {
    if (requestedOwner !== undefined && requestedOwner !== workspace.organizationId) throw new Error("Workspace owner changed");
    return workspace.organizationId;
  }
  return requested ?? "personal";
}
