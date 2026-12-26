// Shared rail and command palette gates; the palette catalog separately omits internal entries.
export interface SettingsSectionAvailability {
  local: boolean;
  cloudEnabled: boolean;
  terminalAgentsEnabled: boolean;
  computerUseSectionActive: boolean;
  simulatorsActive: boolean;
  internalUser: boolean;
  /** This person may use other computers. */
  computers?: boolean;
  /** Local Storage describes this Mac: every owner, macOS app only. */
  localStorageSupported: boolean;
  /** `unified-workspaces`: Personal pages under every owner, organization pages in their own group. */
  unified?: boolean;
  /** Unified only: the organization may hold cloud work here. Absent counts
   * as yes; a default organization's needs its cloud offered and Pro. */
  organizationCloud?: boolean;
  /** Unified only: the organization's members are listed here rather than on
   * the web, because it takes no invitations yet (D58). */
  organizationMembers?: boolean;
  /** Unified only: the organization has General rows of its own. */
  organizationGeneral?: boolean;
  /** Unified only: the control plane keeps GitHub at two levels and the
   * organization has more than one member (one member sees one page). */
  organizationGithub?: boolean;
}

/** Personal pages are the same under every owner. Order is the rail order. */
export const UNIFIED_PERSONAL_SECTIONS = [
  "general",
  "appearance",
  "local-storage",
  "models",
  "providers",
  "git",
  "integrations",
  "environment",
  "computer-use",
  "browser-use",
  "machines",
  "simulators",
  "account",
  "experimental",
  "internal",
] as const;

export const UNIFIED_ORGANIZATION_SECTIONS = [
  "org-general",
  "org-members",
  "org-github",
  "cloud-computer",
] as const;

/** Section IDs that exist only in the unified rail. */
const UNIFIED_ONLY_SECTIONS = new Set<string>(["computer-use", "org-general", "org-members", "org-github"]);

/**
 * Saved selections and deep links keep their IDs whichever rail is showing;
 * this maps an ID to the page that shows it without rewriting what was saved,
 * so turning the flag off and on again restores the same page.
 */
export function settingsSectionForRail(id: string, unified: boolean): string {
  if (unified) return id === "terminal-agents" ? "providers" : id;
  return UNIFIED_ONLY_SECTIONS.has(id) ? "general" : id;
}

function legacySectionAvailable(
  id: string,
  context: SettingsSectionAvailability,
): boolean {
  return (
    !UNIFIED_ONLY_SECTIONS.has(id) &&
    (context.local
      ? id !== "cloud-computer"
      : [
          "general",
          "providers",
          "integrations",
          "cloud-computer",
          "browser-use",
          "simulators",
          "local-storage",
        ].includes(id)) &&
    (context.cloudEnabled || id !== "cloud-computer") &&
    (context.terminalAgentsEnabled || id !== "terminal-agents") &&
    (context.local || context.computerUseSectionActive || id !== "general") &&
    (context.simulatorsActive || id !== "simulators") &&
    (context.internalUser || id !== "internal") &&
    (context.localStorageSupported || id !== "local-storage")
  );
}

export function isSettingsSectionAvailable(
  id: string,
  context: SettingsSectionAvailability,
): boolean {
  if (id === "machines") return context.computers === true;
  if (!context.unified) return legacySectionAvailable(id, context);
  switch (id) {
    case "cloud-computer":
      return !context.local && context.organizationCloud !== false && context.cloudEnabled;
    case "org-general":
      return !context.local && context.organizationGeneral === true;
    case "org-members":
      return !context.local && context.organizationMembers === true;
    case "org-github":
      return !context.local && context.cloudEnabled && context.organizationGithub === true;
    case "simulators":
      return context.simulatorsActive;
    case "internal":
      return context.internalUser;
    case "local-storage":
      return context.localStorageSupported;
    default:
      return (UNIFIED_PERSONAL_SECTIONS as readonly string[]).includes(id);
  }
}
