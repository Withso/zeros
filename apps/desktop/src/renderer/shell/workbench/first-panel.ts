// The side-area panel a new workspace opens on: Files, or a terminal when a
// terminal is what the person last chose. Remembered per owner (Local, or an
// organization by id) in local renderer storage, so a terminal habit in one
// organization does not change another owner's new workspaces.

import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { getKnownPersonalOrganizationIds } from "../../features/team/organization-membership-history";
import { PERSONAL_ORGANIZATION_ID } from "../../features/team/personal-organization";
import type { WorkbenchTab } from "./tab-model";

export type FirstWorkbenchPanel = "files" | "terminal";

const STORAGE_KEY = "zeros:workbench-first-panel:v1";
const MAX_OWNERS = 32;
/** Matches the fresh-workspace window: a landing request older than this
 *  belongs to a workspace whose side area never mounted. */
const LANDING_REQUEST_TTL_MS = 30_000;
export const LOCAL_FIRST_PANEL_OWNER = "local";

let preferences: Map<string, FirstWorkbenchPanel> | null = null;

function isFirstPanel(value: unknown): value is FirstWorkbenchPanel {
  return value === "files" || value === "terminal";
}

function load(): Map<string, FirstWorkbenchPanel> {
  if (preferences) return preferences;
  preferences = new Map();
  if (typeof localStorage === "undefined") return preferences;
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [owner, kind] of Object.entries(parsed).slice(-MAX_OWNERS)) {
        if (owner && isFirstPanel(kind)) preferences.set(owner, kind);
      }
    }
  } catch {
    /* Unreadable storage keeps the Files default. */
  }
  return preferences;
}

/** Personal Local rows (null owner, the device entry or a known personal
 *  organization) share Local. A cloud row and an organization's historical
 *  Local row use the organization id. */
export function firstPanelOwner(
  workspace:
    | {
        organizationId?: string | null;
        placement?: "local" | "cloud" | "remote";
        path?: string;
      }
    | null
    | undefined,
): string {
  const id = workspace?.organizationId;
  if (!id) return LOCAL_FIRST_PANEL_OWNER;
  if (workspace?.placement === "cloud" || isCloudWorkspace(workspace?.path ?? ""))
    return id;
  return id === PERSONAL_ORGANIZATION_ID || getKnownPersonalOrganizationIds().includes(id)
    ? LOCAL_FIRST_PANEL_OWNER
    : id;
}

/** The panel kind a tab counts as. Only Files and main-strip terminals (plain,
 *  Run or Setup) are remembered; other tabs leave the choice unchanged. */
export function firstPanelKindOf(
  tab: Pick<WorkbenchTab, "type" | "terminalPlacement"> | null | undefined,
): FirstWorkbenchPanel | null {
  if (tab?.type === "files") return "files";
  if (tab?.type === "terminal" && tab.terminalPlacement !== "panel") return "terminal";
  return null;
}

/** The kind a person chose when the active tab changed within one workspace.
 *  A workspace switch or restore shows that workspace's saved tab, which is
 *  not a new choice. */
export function observeFirstPanelChoice(
  previous: { scope: string; id: string | null } | null,
  next: { scope: string; id: string | null },
  activeTab: Pick<WorkbenchTab, "type" | "terminalPlacement"> | null | undefined,
): FirstWorkbenchPanel | null {
  if (!previous || previous.scope !== next.scope || previous.id === next.id)
    return null;
  return firstPanelKindOf(activeTab);
}

export function peekFirstWorkbenchPanel(owner: string): FirstWorkbenchPanel {
  return load().get(owner) ?? "files";
}

export function recordFirstWorkbenchPanel(owner: string, kind: FirstWorkbenchPanel): void {
  const map = load();
  if (map.get(owner) === kind) return;
  map.delete(owner);
  map.set(owner, kind);
  while (map.size > MAX_OWNERS) map.delete(map.keys().next().value!);
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(map)));
  } catch {
    /* quota or unavailable storage: the in-memory choice still applies */
  }
}

// A fresh workspace that should open on a plain terminal lands on Setup first
// (the slice is built before any shell exists); the terminal panel finishes the
// landing once it has seeded that workspace's shell.
const landingRequests = new Map<string, number>();

export function requestFirstTerminalLanding(scope: string, now = Date.now()): void {
  landingRequests.delete(scope);
  landingRequests.set(scope, now);
  while (landingRequests.size > MAX_OWNERS) landingRequests.delete(landingRequests.keys().next().value!);
}

export function hasFirstTerminalLanding(scope: string, now = Date.now()): boolean {
  const at = landingRequests.get(scope);
  if (at === undefined) return false;
  if (now - at <= LANDING_REQUEST_TTL_MS) return true;
  landingRequests.delete(scope);
  return false;
}

export function clearFirstTerminalLanding(scope: string): void {
  landingRequests.delete(scope);
}

/** Finish a terminal landing once the workspace has a plain shell. Setup stays
 *  in front while its script runs or after it failed, and a person who already
 *  left the Setup landing keeps their choice; otherwise open the shell. */
export function resolveFirstTerminalLanding(args: {
  plainTerminal: { id: string; title: string } | null | undefined;
  /** The main strip's active terminal destination, if a terminal is active. */
  activeTerminalId: string | null | undefined;
  setupStates: ReadonlyArray<string | null | undefined>;
}): "wait" | "stay" | { terminalId: string; title: string } {
  if (!args.plainTerminal) return "wait";
  if (args.activeTerminalId !== "setup") return "stay";
  if (args.setupStates.some((state) => state === "running" || state === "failed"))
    return "stay";
  return { terminalId: args.plainTerminal.id, title: args.plainTerminal.title };
}

/** Test-only: drop the in-memory cache so a test can reload storage. */
export function resetFirstPanelForTests(): void {
  preferences = null;
  landingRequests.clear();
}
