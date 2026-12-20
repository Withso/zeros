// The host profile's stored unlock key: the profile's derived key, never
// the phrase, kept by sealed-key-store.ts in the private profile root and
// bound to the profile ID. Internal builds only.
import { scryptSync } from "node:crypto";
import { z } from "zod";
import type { KeychainOwner } from "./platform-secrets";
import type { HostProfileLayout } from "./profile";
import {
  sealedKeyStore, SealedKeyStoreError, type SealedKeyLoad, type SealedKeyRefusal, type SealedKeyStorage, type SealedKeyStoreDeps,
} from "./sealed-key-store";

export { SYSTEMD_CREDENTIALS_SOCKET, SYSTEMD_CREDS_PATH, systemdCredsStorage, type CommandRunner } from "./sealed-key-store";

/** The profile's unlock key: the direct host and the Relay parent both derive it from the owner's phrase. */
export function hostUnlockKey(phrase: string, profileId: string) {
  return scryptSync(phrase, "zeros.host.unlock.v1/" + profileId, 32, { N: 65536, r: 8, p: 1, maxmem: 96 * 1024 * 1024 });
}

export const HOST_UNLOCK_FILE = "unlock-key";
export const HOST_UNLOCK_KEYCHAIN: KeychainOwner = { service: "build.zeros.host-unlock", name: "host unlock key" };

export type HostUnlockStorage = SealedKeyStorage;
export type HostUnlockRefusal = SealedKeyRefusal;
export type HostUnlockLoad = SealedKeyLoad;
export type HostUnlockStoreDeps = SealedKeyStoreDeps;
export const HostUnlockStoreError = SealedKeyStoreError;
export type HostUnlockStoreError = SealedKeyStoreError;

const store = sealedKeyStore({
  file: HOST_UNLOCK_FILE,
  keychain: HOST_UNLOCK_KEYCHAIN,
  credential: "zeros-host-unlock-",
  context: "zeros.host.unlock.v1",
  field: "profileId",
  binding: z.uuid(),
  words: { thing: "unlock key", aThing: "an unlock key", owner: "profile", act: "start this host", storeCommand: "zeros host unlock-key store" },
});

/** What each storage protects against, for `store` and `status`. */
export const HOST_UNLOCK_PROTECTION = store.protection;

/** For a caller whose profile refused the stored key: it is removed, and reported as this. */
export const REJECTED_UNLOCK: HostUnlockRefusal = {
  kind: "permanent", reason: "rejected",
  message: "The stored unlock key no longer opens this profile, so it was removed. Store it again with the profile's phrase.",
};

/** The open profile's layout: storing and removing happen only while its lock is held. */
type HeldProfile = { readonly layout: Pick<HostProfileLayout, "root"> };

/** What `store` would use on this machine. */
export const hostUnlockStorage = (deps: HostUnlockStoreDeps = {}) => store.storage(deps);

/** Which storage holds this profile's unlock key, or `null` when none is stored. */
export const storedHostUnlock = (root: string, deps: HostUnlockStoreDeps = {}) => store.stored(root, deps);

/**
 * Seals `unlock` for the open profile `profileId` and says how. Refuses when
 * a key is already stored. A future command that changes the profile's
 * phrase must store the new key or remove this entry.
 */
export const storeHostUnlock = (profile: HeldProfile, profileId: string, unlock: Buffer, deps: HostUnlockStoreDeps = {}) =>
  store.store(profile.layout.root, profileId, unlock, deps);

/** This profile's stored unlock key, or why there is none to use. Never prompts. */
export const loadHostUnlock = (root: string, profileId: string, deps: HostUnlockStoreDeps = {}) => store.load(root, profileId, deps);

/**
 * Removes the open profile's stored key and, on macOS, its Keychain item.
 * `false` when none was stored. A damaged entry is still removed.
 */
export const removeHostUnlock = (profile: HeldProfile, deps: HostUnlockStoreDeps = {}) => store.remove(profile.layout.root, deps);
