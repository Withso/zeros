// Per-account GitHub App connections on a Mac shared by several Zeros
// accounts. The connection in use stays in `github.app`, so older builds and the
// refresh path keep reading one slot; other accounts' connections wait in
// `github.app.parked` and move back when their account becomes active again.

import {
  sanitizeGithubCredential,
  type GithubCredential,
} from "@zeros/protocol/github-auth";
export const GITHUB_APP_ACCOUNT = "github.app";

export const GITHUB_APP_PARKED_ACCOUNT = "github.app.parked";
const MAX_PARKED_CONNECTIONS = 12;

type GithubAppCredential = Extract<GithubCredential, { method: "github-app" }>;

export interface GithubAppSlotStore {
  update(
    accounts: readonly string[],
    update: (values: Record<string, string | null>) => Record<string, string | null>,
  ): void;
}

function parseCredential(raw: unknown): GithubAppCredential | null {
  const credential = sanitizeGithubCredential(raw);
  return credential?.method === "github-app" ? credential : null;
}

function parseSlot(raw: string | null): GithubAppCredential | null {
  if (!raw) return null;
  try {
    return parseCredential(JSON.parse(raw));
  } catch {
    return null;
  }
}

function parseParked(raw: string | null): Map<string, GithubAppCredential> {
  const parked = new Map<string, GithubAppCredential>();
  if (!raw) return parked;
  try {
    const value = JSON.parse(raw) as { version?: unknown; connections?: unknown };
    if (value?.version !== 1 || !Array.isArray(value.connections)) return parked;
    for (const entry of value.connections) {
      const credential = parseCredential(entry);
      if (credential?.ownerSub && credential.source !== "account") parked.set(credential.ownerSub, credential);
    }
  } catch {
    return parked;
  }
  return parked;
}

function serializeParked(parked: ReadonlyMap<string, GithubAppCredential>): string | null {
  const connections = [...parked.values()].slice(-MAX_PARKED_CONNECTIONS);
  return connections.length ? JSON.stringify({ version: 1, connections }) : null;
}

/**
 * Put `owner`'s GitHub App connection in the shared slot, parking the one there
 * when it belongs to another account. A connection without a recorded owner
 * predates this and stays where it is. A cache of an account connection is never
 * parked: it is dropped on sign-out or a switch and fetched again for its account.
 * Returns whether the slot changed.
 */
export function selectGithubAppConnection(store: GithubAppSlotStore, owner: string | null): boolean {
  let changed = false;
  store.update([GITHUB_APP_ACCOUNT, GITHUB_APP_PARKED_ACCOUNT], values => {
    const next = githubAppSlotsForOwner(values, owner);
    changed = next !== values;
    return next;
  });
  return changed;
}

export function githubAppSlotsForOwner(values: Record<string, string | null>, owner: string | null) {
  const inUse = parseSlot(values[GITHUB_APP_ACCOUNT]);
  const accountCache = inUse?.source === "account";
  if (!owner) return accountCache ? { ...values, [GITHUB_APP_ACCOUNT]: null } : values;
  if ((values[GITHUB_APP_ACCOUNT] && !inUse?.ownerSub) || inUse?.ownerSub === owner) {
    return values;
  }
  const parked = parseParked(values[GITHUB_APP_PARKED_ACCOUNT]);
  if (inUse?.ownerSub && !accountCache) {
    parked.delete(inUse.ownerSub);
    parked.set(inUse.ownerSub, inUse);
  }
  const restored = parked.get(owner) ?? null;
  parked.delete(owner);
  if (!inUse && !restored) return values;
  return {
    ...values,
    [GITHUB_APP_ACCOUNT]: restored ? JSON.stringify(restored) : null,
    [GITHUB_APP_PARKED_ACCOUNT]: serializeParked(parked),
  };
}

/** One closed-value description of the slots for main.log: never a token, login or account ID. */
export function describeGithubAppSlots(values: Record<string, string | null>, owner: string | null): string {
  const raw = values[GITHUB_APP_ACCOUNT];
  const inUse = parseSlot(raw ?? null);
  const app = !raw ? "absent" : !inUse ? "unreadable" : !inUse.ownerSub ? "no_owner"
    : inUse.ownerSub === owner ? "this_account" : "other_account";
  const parked = parseParked(values[GITHUB_APP_PARKED_ACCOUNT] ?? null);
  return `app=${app} parked=${parked.size} parked_this_account=${owner && parked.has(owner) ? "yes" : "no"}`;
}
