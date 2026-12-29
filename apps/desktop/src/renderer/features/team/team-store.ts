// ──────────────────────────────────────────────────────────
// Organization store — ONE cached `/v1/me` shared by the Home switcher,
// staff-feature gate, compatibility administration components, and engine
// settings courier.
//
// Signed out, without a control plane, or before a snapshot names the account's
// default organization, one device entry stands in. With unified-workspaces a
// signed-in account selects its default organization directly; without it the
// device entry replaces that server row as released desktops do.
// A zero-organization response remains a tolerated mixed-version/error state.
// The persisted `team:*` keys are compatibility contracts from the flat-Team
// era; their values now identify tenant-root organizations.
//
// Stale-while-revalidate: `me` keeps its last value during a reload so
// the sidebar never flashes between the tabs and the create entry.
// Account presentation binds before AuthGate opens; replacement/sign-out clears
// this store before account A's organizations could render for account B.
// ──────────────────────────────────────────────────────────

import { useEffect, useSyncExternalStore } from "react";
import { isLocalDevelopment } from "../../platform/runtime";
import { getSettingMigrated, setSetting } from "../../platform/settings";
import { getAccountPresentationOwner } from "../../platform/account-presentation-cache";
import { registerAccessAccountScope } from "../../platform/team-sharing-registry";
import { loadOrganizationPresentation, persistOrganizationPresentation } from "./organization-presentation-cache";
import { pruneOpenCodeModelSelections } from "../agent/opencode-model-selection-storage";
import { pruneScopedSettingsSelections } from "../settings/settings-scope";
import { pruneSidebarOwnerPreferences } from "../../state/sidebar-list-preferences";
import { pruneOrganizationDestinations } from "../../state/organization-destination-cache";
import { pruneCreateComposerOwners } from "../../state/create-composer-drafts";
import {
  CONTROL_PLANE_URL,
  ControlPlaneError,
  controlPlane,
  type Me,
  type TeamSummary,
} from "./control-plane";
import {
  clearActiveOrganizationSelectionHint,
  getActiveOrganizationIsPersonalHint,
  getActiveTeamId,
  setActiveOrganizationSelection,
  subscribeActiveTeam,
} from "./active-team";
import { acknowledgeOrganizations, announceOrganizationArrivals, recordOrganizationArrivals } from "./organization-arrivals";
import { requestTeamResync } from "./team-sync";
import {
  hasOrganizationOwnershipHistory,
  hasRecordedOrganizationOwnership,
  getKnownPersonalOrganizationIds,
  recordOrganizationHierarchySeen,
  reconcileOrganizationWorkspaceOwnership,
  rememberPersonalOrganizationOwnership,
} from "./organization-membership-history";
import {
  desktopOrganizationChoices,
  isDeviceOrganizationEntry,
  PERSONAL_ORGANIZATION,
  PERSONAL_ORGANIZATION_ID,
  selectableDefaultOrganization,
  type OrganizationList,
} from "./personal-organization";
import { cloudOrganizationFor } from "./cloud-owner";
import { adoptDeviceSelectionsForDefaultOrganization } from "./default-organization-migration";
import { setCurrentSidebarResourceSummaryHint } from "../../shell/sidebar-resource-summary-eligibility";

export type TeamStoreStatus = "idle" | "loading" | "ready" | "error";

export type TeamStoreState = {
  me: Me | null;
  /** Display only. Never use this for staff access, settings, or ownership. */
  presentation: OrganizationList | null;
  status: TeamStoreStatus;
  error: string | null;
};

let state: TeamStoreState = { me: null, presentation: null, status: "idle", error: null };
let presentationOwner: string | null = null;
const listeners = new Set<() => void>();
let inflight: Promise<Me | null> | null = null;
/** The last accepted account snapshot, for readers that start right after it. */
let confirmed: { me: Me; generation: number; at: number } | null = null;
const RECENT_SNAPSHOT_MS = 5_000;
// Bumped by clearTeamStore (sign-out): an in-flight fetch started under the
// PREVIOUS account discards its result instead of re-emitting account A's
// organizations after the store was cleared for account B.
let generation = 0;
/** Until this account was read once it is asked again soon, also behind other windows. After a start at login the network
 *  can come later, and what needs the account waits for it: above all reaching this Mac from another computer. */
const FIRST_READ_WAITS_MS = [2_000, 5_000, 15_000, 30_000, 60_000];
let firstReads = 0;
let firstRead: ReturnType<typeof setTimeout> | undefined;
let personalOwnershipIds: readonly string[] | null = null;
let personalSnapshot = PERSONAL_ORGANIZATION;

function devicePersonalSnapshot(): TeamSummary {
  const ids = getKnownPersonalOrganizationIds();
  if (ids !== personalOwnershipIds) {
    personalOwnershipIds = ids;
    personalSnapshot =
      ids.length === 0
        ? PERSONAL_ORGANIZATION
        : {
            ...PERSONAL_ORGANIZATION,
            legacyPersonalOrganizationIds: ids,
          };
  }
  return personalSnapshot;
}

/** Capture when starting work that may outlive the current signed-in account.
 * `clearTeamStore` advances this token before Account B can mount. */
export function getOrganizationStoreGeneration(): number {
  return generation;
}

// Persisted compatibility hint. The key name predates the restored hierarchy;
// it now records whether `/v1/me` returned any tenant-root organizations.
const HAS_TEAMS_KEY = "team:has-teams";
/** Pre-2026-07-25 name. Without the carry-forward this returns null after an
 *  upgrade, `zeroTeams` computes false while the first fetch is in flight, and
 *  the Administration tabs flash in and vanish. */
const LEGACY_HAS_TEAMS_KEY = "org:has-orgs";

export function lastKnownHasTeams(): boolean | null {
  return getSettingMigrated<boolean | null>(
    HAS_TEAMS_KEY,
    LEGACY_HAS_TEAMS_KEY,
    null,
  );
}

function emit(next: TeamStoreState): void {
  state = next;
  for (const l of [...listeners]) l();
}

export function getTeamStoreState(): TeamStoreState {
  return state;
}
// D3: the access-ended registry is keyed by this account session (user + store generation).
registerAccessAccountScope(() => { const id = state.me?.user.id; return id ? `${id}#${generation}` : null; });

function persistPresentation(): void {
  const snapshot = state.me ?? state.presentation;
  if (!snapshot || !presentationOwner || presentationOwner !== getAccountPresentationOwner()) return;
  persistOrganizationPresentation(presentationOwner, snapshot.organizations ?? snapshot.teams, getActiveTeamId());
}
subscribeActiveTeam(persistPresentation);

/** Called before opening the shell for main's stored identity. This deliberately
 * bypasses acceptOrganizationSnapshot and all of its ownership side effects. */
export function restoreOrganizationPresentation(): void {
  presentationOwner = getAccountPresentationOwner();
  const cached = presentationOwner ? loadOrganizationPresentation(presentationOwner) : null;
  if (!cached) return;
  const { organizations, activeId } = cached;
  const selected = organizations.find(org => org.id === activeId);
  if (activeId === null || activeId === PERSONAL_ORGANIZATION_ID || selected)
    setActiveOrganizationSelection(activeId, selected?.isPersonal ?? (activeId === null || activeId === PERSONAL_ORGANIZATION_ID));
  emit({ ...state, presentation: { organizations, teams: organizations } });
}

/** The organization that Zeros put on screen at an account's first sign-in on this computer, while nobody chose one yet. */
let unchosen: string | null = null;
export const organizationUnchosen = (): boolean => unchosen !== null && unchosen === getActiveTeamId();
export function endUnchosenOrganization(): void {
  if (unchosen === null) return;
  unchosen = null;
  emit({ ...state });
}

function activeOrganization(
  me: OrganizationList | null,
  activeId: string | null,
): TeamSummary | null {
  // The account's default organization when a snapshot names it, else the
  // device entry. The device key and earlier default ids select it.
  const home = () => selectableDefaultOrganization(me) ?? devicePersonalSnapshot();
  if (
    activeId === null ||
    activeId === PERSONAL_ORGANIZATION_ID ||
    getKnownPersonalOrganizationIds().includes(activeId)
  )
    return home();
  const selected = desktopOrganizationChoices(me).find(
    (organization) => organization.id === activeId,
  );
  if (selected) return selected;
  // Keep a confirmed collaborative create intent during a cold/empty rollout
  // snapshot. Never turn it into Personal merely because a request is pending.
  const hasServerSnapshot = (me?.organizations ?? me?.teams ?? []).length > 0;
  return !hasServerSnapshot && hasRecordedOrganizationOwnership(activeId)
    ? null
    : home();
}

export function getActiveOrganizationSnapshot(): TeamSummary | null {
  // Selection identity is presentation too. Account authorization and the
  // settings courier still require state.me or their own fresh response.
  return activeOrganization(state.me ?? state.presentation, getActiveTeamId());
}

/** Exact server owner of the active selection: an organization's id, the
 * account's default organization included; null only for the device entry.
 * A confirmed membership-history entry keeps cold-start/outage creates under
 * the durable selection; an unproven flat-Team-era id falls back to null. */
export function getActiveOrganizationIdSnapshot(): string | null {
  const active = getActiveOrganizationSnapshot();
  if (active) return isDeviceOrganizationEntry(active) ? null : active.id;
  const persisted = getActiveTeamId();
  return hasRecordedOrganizationOwnership(persisted) ? persisted : null;
}

/** The active selection's cloud owner: the selected organization while it may
 * hold cloud work, else null. */
export function getActiveCloudOrganizationIdSnapshot(): string | null {
  const active = getActiveOrganizationSnapshot();
  if (active) return cloudOrganizationFor(active)?.id ?? null;
  return getActiveOrganizationIdSnapshot();
}

/** Commit an exact `/v1/me` snapshot from either the visible store refresh or
 * the bridge-aware background sync. Sharing this publication prevents the
 * switcher from retaining a deleted/left organization for 15 minutes while
 * workspace ownership has already moved back to Personal. */
export function acceptOrganizationSnapshot(
  me: Me,
  expectedGeneration: number = generation,
): boolean {
  if (expectedGeneration !== generation) return false;
  rememberPersonalOrganizationOwnership(me);
  const current = getActiveTeamId();
  const organizations = me.organizations ?? me.teams;
  const personal = organizations.find(
    (organization) => organization.isPersonal,
  );
  // An empty mixed-version response does not prove owner deletion. A hierarchy
  // snapshot containing Personal does, and may prune removed org navigation.
  if (personal) {
    const organizationIds = organizations.map(org => org.id);
    pruneScopedSettingsSelections(me.user.id, organizationIds);
    pruneOpenCodeModelSelections(me.user.id, organizationIds);
    pruneSidebarOwnerPreferences(me.user.id, organizationIds);
    pruneOrganizationDestinations((_, id) => id !== PERSONAL_ORGANIZATION_ID && !organizationIds.includes(id));
    pruneCreateComposerOwners(CONTROL_PLANE_URL, me.user.id, organizationIds);
  }
  // Selections the device entry kept become the default organization's, once,
  // before that organization becomes the active selection.
  const home = selectableDefaultOrganization(me);
  if (home) adoptDeviceSelectionsForDefaultOrganization(me.user.id, home.id, current);
  // One-time flat-Team → hierarchy normalization. Legacy SQLite rows are
  // intentionally Personal/null-owned, so retaining a promoted collaborative
  // selection would make the entire existing workspace collection disappear.
  const firstHierarchySnapshot =
    personal != null && !hasOrganizationOwnershipHistory(me.user.id);
  const selected = firstHierarchySnapshot
    ? home ?? devicePersonalSnapshot()
    : organizations.length === 0 &&
        current !== null &&
        current !== PERSONAL_ORGANIZATION_ID &&
        !getKnownPersonalOrganizationIds().includes(current)
      ? null
      : activeOrganization(me, current);
  // An authoritative empty response is a tolerated mixed-version/provisioning
  // state, not evidence that the durable owner was deleted. Keep the selection
  // so later creates and a recovered snapshot retain their semantic owner.
  if (selected) {
    setActiveOrganizationSelection(selected.id, selected.isPersonal);
  }
  if (
    firstHierarchySnapshot &&
    getActiveTeamId() === (home?.id ?? PERSONAL_ORGANIZATION_ID)
  ) {
    recordOrganizationHierarchySeen(me.user.id);
    if (current === null) unchosen = getActiveTeamId();
  }
  setSetting(HAS_TEAMS_KEY, organizations.length > 0);
  setCurrentSidebarResourceSummaryHint(
    me.user.staffRole === "developer" || me.user.staffRole === "platform_owner",
  );
  presentationOwner = getAccountPresentationOwner();
  emit({ me, presentation: null, status: "ready", error: null });
  persistPresentation();
  confirmed = { me, generation, at: performance.now() };
  firstReadOver();
  const arrivals = recordOrganizationArrivals(me);
  const active = getActiveTeamId();
  acknowledgeOrganizations(me.user.id, arrivals.filter(organization => organization.id === active).map(organization => organization.id));
  announceOrganizationArrivals(me.user.id, arrivals.filter(organization => organization.id !== active));
  return true;
}

/** The account snapshot this store generation is reading now or accepted in
 *  the last few seconds, so a reader started by that same read (launch, then
 *  the courier's resync) does not ask the control plane again. */
export async function recentOrganizationSnapshot(storeGeneration: number): Promise<Me | undefined> {
  if (storeGeneration !== generation) return undefined;
  if (inflight) await inflight.catch(() => null);
  return confirmed && confirmed.generation === storeGeneration && storeGeneration === generation &&
    performance.now() - confirmed.at <= RECENT_SNAPSHOT_MS ? confirmed.me : undefined;
}

function firstReadFailed(error: unknown): void {
  // Without a network main has no live token either, which reads as signed out.
  const final = error instanceof ControlPlaneError && error.code !== "signed_out" && error.status < 500 && error.status !== 429;
  if (state.me || final || !getAccountPresentationOwner()) return;
  firstRead = setTimeout(() => void refreshTeams(), FIRST_READ_WAITS_MS[Math.min(firstReads++, FIRST_READ_WAITS_MS.length - 1)]);
}

function firstReadOver(): void {
  clearTimeout(firstRead);
  firstRead = undefined;
  // The courier of the organization's settings missed it too.
  if (firstReads && state.me) requestTeamResync();
  firstReads = 0;
}

if (typeof window !== "undefined") window.addEventListener("online", () => {
  if (state.me) return;
  firstReads = Math.min(firstReads, 1);
  if (firstRead) void refreshTeams();
});

/** Fetch `/v1/me` (single-flight) and reconcile the active organization.
 *  Errors land in `state.error` AND reject-free: callers just re-render. */
export function refreshTeams(): Promise<Me | null> {
  if (isLocalDevelopment()) return Promise.resolve(null);
  if (!CONTROL_PLANE_URL) return Promise.resolve(null);
  if (inflight) return inflight;
  const gen = generation;
  clearTimeout(firstRead);
  firstRead = undefined;
  emit({ ...state, status: "loading" });
  const run = (async () => {
    try {
      const me = await controlPlane.me();
      // Signed out (store cleared) while this was in flight — the result
      // belongs to the previous account. Drop it: no emit, no active-team
      // write.
      if (gen !== generation) return null;
      // Keep the persisted selection valid: a deleted/left organization falls
      // back to Personal/first. A mixed-version empty list retains that durable
      // selection but explicitly clears the engine layer below.
      const organizations = me.organizations ?? me.teams;
      acceptOrganizationSnapshot(me);
      // Empty snapshots deliberately do not publish a selection change. Re-kick
      // the courier so any previously applied remote settings are still cleared.
      if (organizations.length === 0) {
        requestTeamResync();
      }
      void reconcileOrganizationWorkspaceOwnership(
        me,
        () => gen === generation,
      ).catch((error) => {
        console.warn(
          "[organization] local workspace ownership repair deferred:",
          error instanceof Error ? error.message : error,
        );
      });
      return me;
    } catch (err) {
      if (gen !== generation) return null;
      const message =
        err instanceof ControlPlaneError
          ? err.message
          : "Couldn't reach the organization service";
      // Keep the last-known organizations (stale beats blank); surface error.
      emit({ ...state, status: "error", error: message });
      firstReadFailed(err);
      return null;
    }
  })().finally(() => {
    // Only release the slot we own — clearTeamStore may have nulled it and a
    // newer fetch may already be registered.
    if (inflight === run) inflight = null;
  });
  inflight = run;
  return run;
}

/** Drop the cache (and orphan any in-flight fetch) so the next account starts
 * clean. A renderer cold reload keeps the durable selection; a real account
 * boundary opts into clearing it so another account cannot inherit its owner. */
export function clearTeamStore(
  options: { resetSelection?: boolean } = {},
): void {
  generation += 1;
  inflight = null;
  confirmed = null;
  unchosen = null;
  presentationOwner = null;
  const previousId = getActiveTeamId();
  const previousHint = getActiveOrganizationIsPersonalHint();
  if (options.resetSelection) {
    setActiveOrganizationSelection(null, null);
  } else {
    clearActiveOrganizationSelectionHint();
  }
  emit({ me: null, presentation: null, status: "idle", error: null });
  firstReadOver();
  // Clearing can be a no-op for the active-selection publisher. Re-kick the
  // courier explicitly so it captures this generation and clears/refetches.
  const selectionPublished =
    previousId !== getActiveTeamId() ||
    previousHint !== getActiveOrganizationIsPersonalHint();
  if (!selectionPublished) requestTeamResync();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Observe the existing account snapshot without starting another read. */
export const subscribeOrganizationSnapshots = subscribe;

/** The cached account/organizations; auto-loads on first mounted use. */
export function useTeams(): TeamStoreState & {
  reload: () => Promise<Me | null>;
} {
  const snapshot = useSyncExternalStore(subscribe, getTeamStoreState, getTeamStoreState);
  useEffect(() => {
    if (!isLocalDevelopment() && snapshot.status === "idle" && CONTROL_PLANE_URL) {
      void refreshTeams();
    }
  }, [snapshot.status]);
  return { ...snapshot, reload: refreshTeams };
}

/** The selectable organizations (`desktopOrganizationChoices`). Keep `me`
 * unchanged: staff authorization must still require a real account response,
 * never the presence of the device entry. */
export function useOrganizations() {
  const snapshot = useTeams();
  return {
    ...snapshot,
    organizations: desktopOrganizationChoices(snapshot.me ?? snapshot.presentation),
  };
}

/** The active organization resolved against the cached list (selection falls
 *  back to Personal/first while a stale id reconciles). Re-renders on both
 *  store and compatibility active-team-key changes. */
export function useActiveOrganizationContext(): {
  organization: TeamSummary | null;
  accountSnapshotConfirmed: boolean;
  accountSnapshotStatus: TeamStoreStatus;
  accountSnapshotError: string | null;
  reloadAccountSnapshot: () => Promise<Me | null>;
} {
  const snapshot = useTeams();
  const activeId = useSyncExternalStore(subscribeActiveTeam, getActiveTeamId);
  return {
    organization: activeOrganization(snapshot.me ?? snapshot.presentation, activeId),
    accountSnapshotConfirmed: snapshot.me !== null,
    accountSnapshotStatus: snapshot.status,
    accountSnapshotError: snapshot.error,
    reloadAccountSnapshot: snapshot.reload,
  };
}

export function useActiveTeam(): TeamSummary | null {
  return useActiveOrganizationContext().organization;
}

export const useActiveOrganization = useActiveTeam;

// ── Create-team dialog bus ───────────────────────────────
//
// The dialog is rendered once by SettingsPage; openers live in different
// trees (the sidebar's "+ Create team" entry, the Team panel's team-switcher
// "New team" item). A tiny event bus beats threading a callback through the
// generic Panel props.

const createDialogListeners = new Set<() => void>();

export function requestCreateTeamDialog(): void {
  for (const l of [...createDialogListeners]) l();
}

export function subscribeCreateTeamDialog(listener: () => void): () => void {
  createDialogListeners.add(listener);
  return () => createDialogListeners.delete(listener);
}
