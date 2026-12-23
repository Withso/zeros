// `zeros host unlock-key`: stores the profile's unlock key so the host can
// start without its phrase, as a service after a reboot must. Internal
// builds only; see unlock-store.ts for what each storage protects against.
import { lstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import { hiddenLine } from "../../cli-vault";
import { readHostIdentity } from "./host-db";
import {
  assertHostProfileIsolated, assertHostProfilePathsSafe, assertNoDesktopOverlap, canonicalHostPath, captureDesktopRoots,
  hostLedgerMarkerFile, hostProfileLayout, hostStateDbFile,
} from "./profile";
import { HostProfileBusyError } from "./profile-lock";
import { HostUpdatingError } from "./update-gate";
import { HostKeysBusyError, HostUnlockRejectedError, protectedHostKeys } from "./protected-host";
import { SERVICE_EXIT } from "./service-exit";
import { openHostProfile, type OpenHostProfile } from "./start";
import {
  HOST_UNLOCK_PROTECTION, hostUnlockKey, HostUnlockStoreError, loadHostUnlock, REJECTED_UNLOCK, removeHostUnlock,
  storedHostUnlock, storeHostUnlock, type HostUnlockRefusal, type HostUnlockStoreDeps,
} from "./unlock-store";

export const UNLOCK_KEY_USAGE = "Expected host unlock-key store --profile <folder>, host unlock-key remove --profile <folder> " +
  "or host unlock-key status --profile <folder>.";

export interface UnlockCliDeps {
  io?: { out(line: string): void; err(line: string): void };
  secret?: typeof hiddenLine;
  store?: HostUnlockStoreDeps;
}

/**
 * Why an unattended start could not read the profile itself, as opposed to
 * its stored key: `busy` may clear on its own (another process, a locked or
 * slow database at boot), `damaged` needs the owner.
 */
export type ProfileRefusal = { kind: "profile"; reason: "busy" | "damaged"; message: string };
export type StoredUnlockRefusal = HostUnlockRefusal | ProfileRefusal;

const PROFILE_BUSY = "The host profile could not be read right now. Try again shortly.";
const PROFILE_DAMAGED = "The host profile is damaged or incomplete, so its unlock key could not be checked.";

/** Whether an error reading the profile can clear on its own: a busy profile, a locked database or an I/O error. */
export function transientProfileError(error: unknown): boolean {
  if (error instanceof HostProfileBusyError || error instanceof HostKeysBusyError) return true;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^SQLITE_(BUSY|LOCKED|IOERR|CANTOPEN|FULL|PROTOCOL|NOMEM|INTERRUPT)/.test(code);
}

/** Whether `key` opens this profile's protected keys, as the phrase's key does, or why it could not be checked. */
function opens(profile: OpenHostProfile, key: Buffer): "opens" | "rejected" | ProfileRefusal {
  try {
    protectedHostKeys(profile.hostDb, key, "resume").invitationKey.fill(0);
    return "opens";
  } catch (error) {
    if (error instanceof HostUnlockRejectedError) return "rejected";
    return { kind: "profile", ...transientProfileError(error)
      ? { reason: "busy", message: PROFILE_BUSY } : { reason: "damaged", message: PROFILE_DAMAGED } };
  }
}

/**
 * The open profile's stored unlock key, confirmed against the profile, or
 * why it cannot be used. Never prompts. Only a key the profile's sealed keys
 * refuse is removed, so a service does not retry it forever; a profile that
 * cannot be read keeps the key.
 */
export async function storedUnlockFor(profile: OpenHostProfile, deps: HostUnlockStoreDeps = {}): Promise<
  { ok: true; key: Buffer } | ({ ok: false } & StoredUnlockRefusal)
> {
  let identity;
  try { identity = readHostIdentity(profile.hostDb); } catch (error) {
    return { ok: false, kind: "profile", ...transientProfileError(error)
      ? { reason: "busy", message: PROFILE_BUSY } : { reason: "damaged", message: PROFILE_DAMAGED } };
  }
  if (!identity) return { ok: false, kind: "permanent", reason: "none", message: "This profile has no host identity. Run host init first." };
  const loaded = await loadHostUnlock(profile.layout.root, identity.profileId, deps);
  if (!loaded.ok) return loaded;
  const checked = opens(profile, loaded.key);
  if (checked === "opens") return { ok: true, key: loaded.key };
  loaded.key.fill(0);
  if (checked !== "rejected") return { ok: false, ...checked };
  try { removeHostUnlock(profile, deps); } catch {
    return { ok: false, ...REJECTED_UNLOCK, message: "The stored unlock key no longer opens this profile. Remove it with zeros host unlock-key remove, then store it again." };
  }
  return { ok: false, ...REJECTED_UNLOCK };
}

/**
 * The service exit code for a stored key that cannot be used: permanent
 * refusals must not be restarted, and a profile that needs the owner waits for them.
 */
export function unlockExitCode(refusal: StoredUnlockRefusal): number {
  if (refusal.kind === "profile") return refusal.reason === "busy" ? SERVICE_EXIT.retryLater : SERVICE_EXIT.needsAttention;
  return refusal.kind === "permanent" ? SERVICE_EXIT.unlockUnavailable : SERVICE_EXIT.retryLater;
}

/**
 * The exit code for an unattended start that failed before it served: a
 * missing profile folder may be a disk not mounted yet, and anything the
 * profile itself refuses needs the owner, so a service manager does not
 * restart it forever.
 */
export function storedStartExit(root: string, error: unknown): number {
  if (transientProfileError(error)) return SERVICE_EXIT.retryLater;
  try { lstatSync(root); } catch (missing) {
    if ((missing as NodeJS.ErrnoException).code === "ENOENT") return SERVICE_EXIT.retryLater;
  }
  return SERVICE_EXIT.needsAttention;
}

/** One visible line from the owner's terminal. */
export async function visibleLine(question: string): Promise<string> {
  const { createInterface } = await import("node:readline/promises");
  const rl = createInterface({ input: process.stdin, output: process.stdout, historySize: 0 });
  try { return await rl.question(question); } finally { rl.close(); }
}

/**
 * Offers to store the key once `host init` has made the profile. Without a
 * prompt (no terminal) nothing is asked; answers other than "y" leave it unstored.
 */
export async function offerToStoreUnlock(profile: OpenHostProfile, profileId: string, unlock: Buffer,
  ask: ((question: string) => Promise<string>) | undefined,
  io: { out(line: string): void; err(line: string): void }, deps: HostUnlockStoreDeps = {}) {
  if (!ask) return;
  let answer = "";
  try { answer = String(await ask("Store the unlock key so this host can start without the phrase? [y/N] ") ?? "").trim().toLowerCase(); }
  catch { return; }
  if (answer !== "y" && answer !== "yes") return;
  try {
    const storage = await storeHostUnlock(profile, profileId, unlock, deps);
    io.out(`Stored the unlock key: ${storage}. ${HOST_UNLOCK_PROTECTION[storage]}`);
  } catch (error) {
    io.err(error instanceof HostUnlockStoreError ? error.message : "The unlock key could not be stored.");
  }
}

export function checkedProfileRoot(root: string) {
  const layout = hostProfileLayout(root);
  assertHostProfileIsolated(layout);
  assertNoDesktopOverlap(layout, captureDesktopRoots());
  if (canonicalHostPath(root) !== root) throw new Error();
  assertHostProfilePathsSafe(layout);
  if (!lstatSync(hostStateDbFile(layout)).isFile() || !lstatSync(hostLedgerMarkerFile(layout)).isFile()) throw new Error();
}

export async function manageUnlockKey(args: readonly string[], deps: UnlockCliDeps = {}): Promise<number> {
  const out = deps.io?.out ?? console.log, err = deps.io?.err ?? console.error;
  const [verb, flag, root, ...rest] = args;
  if ((verb !== "store" && verb !== "remove" && verb !== "status") || flag !== "--profile" || !root || !isAbsolute(root) || rest.length) {
    err(UNLOCK_KEY_USAGE);
    return 2;
  }
  try { checkedProfileRoot(root); } catch {
    err("Unlock key storage unavailable. Run host init first, and check the profile.");
    return 1;
  }
  if (verb === "status") {
    let storage;
    try { storage = storedHostUnlock(root, deps.store); } catch (error) {
      err(error instanceof HostUnlockStoreError ? error.message : "The stored unlock key could not be read.");
      return 1;
    }
    out(storage ? `Unlock key stored: ${storage}. ${HOST_UNLOCK_PROTECTION[storage]}` : "No unlock key is stored for this profile.");
    return 0;
  }
  let profile: OpenHostProfile;
  try {
    profile = openHostProfile({ root }, { expectRoot: lstatSync(root, { bigint: true }) });
  } catch (error) {
    err(error instanceof HostUpdatingError ? error.message : error instanceof HostProfileBusyError ? "This host is running. Stop it first, then rerun this command."
      : "Unlock key storage unavailable. Check the profile.");
    return 1;
  }
  let unlock: Buffer | undefined;
  try {
    if (verb === "remove") {
      out(removeHostUnlock(profile, deps.store) ? "Removed the stored unlock key. Starting this host needs the phrase again."
        : "No unlock key is stored for this profile.");
      return 0;
    }
    const identity = readHostIdentity(profile.hostDb);
    if (!identity) throw new Error();
    const phrase = await (deps.secret ?? hiddenLine)("Host unlock phrase: ");
    if (phrase.length < 12 || phrase.length > 1024) {
      err("That is not this profile's unlock phrase.");
      return 1;
    }
    unlock = hostUnlockKey(phrase, identity.profileId);
    const checked = opens(profile, unlock);
    if (checked !== "opens") {
      err(checked === "rejected" ? "That is not this profile's unlock phrase." : checked.message);
      return 1;
    }
    const storage = await storeHostUnlock(profile, identity.profileId, unlock, deps.store);
    out(`Stored the unlock key: ${storage}. ${HOST_UNLOCK_PROTECTION[storage]}`);
    return 0;
  } catch (error) {
    err(error instanceof HostUnlockStoreError ? error.message : "Unlock key storage unavailable. Check the profile.");
    return 1;
  } finally {
    unlock?.fill(0);
    profile.release();
  }
}
