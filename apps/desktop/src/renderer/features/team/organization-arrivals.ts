import { useSyncExternalStore } from "react";
import { getSetting, setSetting } from "../../platform/settings";
import { toast } from "../../shared/ui/primitives/elements";
import { setActiveOrganizationSelection } from "./active-team";
import type { Me, OrganizationSummary } from "./control-plane";
import { accountDefaultOrganizations, PERSONAL_ORGANIZATION_ID } from "./personal-organization";

const KEY = "organization:arrivals-v1";
const MAX_ACCOUNTS = 8;
const MAX_ORGANIZATIONS = 200;

type AccountArrivals = { userId: string; seen: string[]; fresh: string[] };

const validIds = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((id) => typeof id === "string" && id.length > 0 && id.length <= 128);

function readAccounts(): AccountArrivals[] {
  const raw = getSetting<{ version?: unknown; accounts?: unknown } | null>(KEY, null);
  if (raw?.version !== 1 || !Array.isArray(raw.accounts)) return [];
  return raw.accounts
    .filter((account): account is AccountArrivals =>
      !!account && typeof account === "object" && typeof (account as AccountArrivals).userId === "string" &&
      validIds((account as AccountArrivals).seen) && validIds((account as AccountArrivals).fresh))
    .slice(0, MAX_ACCOUNTS);
}

const listeners = new Set<() => void>();
let version = 0;
let freshCache: { version: number; userId: string | null; ids: readonly string[] } | null = null;
const EMPTY: readonly string[] = [];

function writeAccounts(accounts: AccountArrivals[]): void {
  setSetting(KEY, { version: 1, accounts: accounts.slice(0, MAX_ACCOUNTS) });
  version++;
  for (const listener of listeners) listener();
}

/** Records the account's organizations on this Mac and returns the ones it
 * had not seen. The first snapshot for an account only seeds the record, and
 * an empty list (a tolerated mixed-version reply) changes nothing. */
export function recordOrganizationArrivals(me: Me): OrganizationSummary[] {
  const rows = me.organizations ?? me.teams;
  if (rows.length === 0) return [];
  const own = new Set(accountDefaultOrganizations(me).map((organization) => organization.id));
  const organizations = rows
    .filter((organization) => organization.id !== PERSONAL_ORGANIZATION_ID && !own.has(organization.id))
    .slice(0, MAX_ORGANIZATIONS);
  const ids = organizations.map((organization) => organization.id);
  const accounts = readAccounts();
  const previous = accounts.find((account) => account.userId === me.user.id);
  const others = accounts.filter((account) => account !== previous);
  if (!previous) {
    writeAccounts([{ userId: me.user.id, seen: ids, fresh: [] }, ...others]);
    return [];
  }
  const seen = new Set(previous.seen);
  const arrivals = organizations.filter((organization) => !seen.has(organization.id));
  const current = new Set(ids);
  const fresh = [...previous.fresh.filter((id) => current.has(id)), ...arrivals.map((organization) => organization.id)];
  // A left organization drops out of `seen`, so joining it again is new again.
  if (arrivals.length > 0 || fresh.length !== previous.fresh.length || previous.seen.some((id) => !current.has(id)))
    writeAccounts([{ userId: me.user.id, seen: ids, fresh }, ...others]);
  return arrivals;
}

/** Clears the New tag once a person has seen or selected the organizations. */
export function acknowledgeOrganizations(userId: string | null | undefined, ids: readonly string[]): void {
  if (!userId || ids.length === 0) return;
  const accounts = readAccounts();
  const account = accounts.find((candidate) => candidate.userId === userId);
  if (!account || !account.fresh.some((id) => ids.includes(id))) return;
  writeAccounts(accounts.map((candidate) =>
    candidate === account ? { ...account, fresh: account.fresh.filter((id) => !ids.includes(id)) } : candidate));
}

function freshFor(userId: string | null | undefined): readonly string[] {
  const key = userId ?? null;
  if (freshCache?.version === version && freshCache.userId === key) return freshCache.ids;
  const fresh = key ? readAccounts().find((account) => account.userId === key)?.fresh ?? EMPTY : EMPTY;
  const ids = freshCache && freshCache.userId === key && sameIds(freshCache.ids, fresh) ? freshCache.ids : fresh;
  freshCache = { version, userId: key, ids };
  return ids;
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

/** The organizations still tagged New in the switcher for this account. */
export function useFreshOrganizationIds(userId: string | null | undefined): readonly string[] {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    () => freshFor(userId),
    () => freshFor(userId),
  );
}

const announced = new Set<string>();

/** One toast for organizations that just appeared. One names it and offers
 * Switch; several are counted. Each organization is announced once per run. */
export function announceOrganizationArrivals(
  userId: string,
  organizations: readonly Pick<OrganizationSummary, "id" | "name">[],
  onSwitch?: (organizationId: string) => void,
): void {
  const unannounced = organizations.filter((organization) => !announced.has(`${userId}:${organization.id}`));
  if (unannounced.length === 0) return;
  for (const organization of unannounced) announced.add(`${userId}:${organization.id}`);
  if (unannounced.length > 1) {
    toast.success(`You joined ${unannounced.length} organizations`, {
      description: "They're now in your organization switcher.",
    });
    return;
  }
  const [organization] = unannounced;
  toast.success(`You joined ${organization!.name.trim() || "an organization"}`, {
    description: "It's now in your organization switcher.",
    action: {
      label: "Switch",
      onClick: () => {
        acknowledgeOrganizations(userId, [organization!.id]);
        if (onSwitch) onSwitch(organization!.id);
        else switchToOrganization(organization!.id);
      },
    },
  });
}

function switchToOrganization(organizationId: string): void {
  // Loaded on demand: the navigation module reads the team store, which
  // records arrivals through this module.
  void import("./team-store").then(async ({ getActiveOrganizationSnapshot }) => {
    const previous = getActiveOrganizationSnapshot();
    setActiveOrganizationSelection(organizationId, false);
    const { restoreOrganizationDestination } = await import("../../state/organization-navigation");
    restoreOrganizationDestination(previous);
  });
}

export function resetOrganizationArrivalsForTests(): void {
  announced.clear();
  freshCache = null;
  version++;
}
