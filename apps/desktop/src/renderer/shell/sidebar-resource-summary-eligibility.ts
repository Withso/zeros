import { useSyncExternalStore } from "react";

import {
  getAccountPresentationOwner,
} from "../platform/account-presentation-cache";
import {
  readPreferenceCache,
  writePreferenceCache,
} from "../platform/personal-preferences";

const STORAGE_KEY = "zeros:sidebar-resource-summary:v1";
const listeners = new Set<() => void>();
let clearedInMemory = false;

export type SidebarResourceSummaryOwner = {
  accountId: string;
  backendOrigin: string;
};

type StoredHint = {
  version: 1;
  owner: SidebarResourceSummaryOwner;
  showResourceSlot: true;
};

function normalizeOrigin(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function currentOwner(): SidebarResourceSummaryOwner | null {
  try {
    const raw = getAccountPresentationOwner();
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [backend, accountId] = parsed;
    const backendOrigin = typeof backend === "string" ? normalizeOrigin(backend) : null;
    return typeof accountId === "string" && accountId && backendOrigin
      ? { accountId, backendOrigin }
      : null;
  } catch {
    return null;
  }
}

function sameOwner(
  left: SidebarResourceSummaryOwner,
  right: SidebarResourceSummaryOwner,
): boolean {
  return left.accountId === right.accountId &&
    left.backendOrigin === right.backendOrigin;
}

function readStored(): StoredHint | null {
  try {
    const parsed: unknown = JSON.parse(readPreferenceCache(STORAGE_KEY) ?? "null");
    if (!parsed || typeof parsed !== "object") return null;
    const value = parsed as Partial<StoredHint>;
    const owner = value.owner;
    if (
      value.version !== 1 ||
      value.showResourceSlot !== true ||
      !owner ||
      typeof owner.accountId !== "string" ||
      !owner.accountId ||
      typeof owner.backendOrigin !== "string" ||
      normalizeOrigin(owner.backendOrigin) !== owner.backendOrigin
    )
      return null;
    return {
      version: 1,
      owner: { accountId: owner.accountId, backendOrigin: owner.backendOrigin },
      showResourceSlot: true,
    };
  } catch {
    return null;
  }
}

export function readSidebarResourceSummaryHint(
  owner: SidebarResourceSummaryOwner | null = currentOwner(),
): boolean {
  if (clearedInMemory || !owner) return false;
  const backendOrigin = normalizeOrigin(owner.backendOrigin);
  if (!backendOrigin) return false;
  const stored = readStored();
  return stored !== null &&
    sameOwner(stored.owner, { ...owner, backendOrigin });
}

function emit(): void {
  for (const listener of listeners) listener();
}

export function writeSidebarResourceSummaryHint(
  owner: SidebarResourceSummaryOwner,
  showResourceSlot: boolean,
): void {
  const backendOrigin = normalizeOrigin(owner.backendOrigin);
  if (!backendOrigin || !owner.accountId || !showResourceSlot) {
    clearSidebarResourceSummaryHint();
    return;
  }
  const value: StoredHint = {
    version: 1,
    owner: { accountId: owner.accountId, backendOrigin },
    showResourceSlot: true,
  };
  try {
    if (!writePreferenceCache(STORAGE_KEY, JSON.stringify(value))) return;
    clearedInMemory = false;
  } catch {
    return;
  }
  emit();
}

export function setCurrentSidebarResourceSummaryHint(
  showResourceSlot: boolean,
): void {
  const owner = currentOwner();
  if (!owner) {
    clearSidebarResourceSummaryHint();
    return;
  }
  writeSidebarResourceSummaryHint(owner, showResourceSlot);
}

export function clearSidebarResourceSummaryHint(): void {
  clearedInMemory = true;
  try {
    writePreferenceCache(STORAGE_KEY, null);
  } catch {
    // A storage failure must not interrupt identity or role publication.
  } finally {
    emit();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): boolean {
  return readSidebarResourceSummaryHint();
}

export function useSidebarResourceSummaryHint(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
