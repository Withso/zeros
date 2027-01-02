// Ubuntu 24.04 and newer: no program makes a user namespace, unless AppArmor has a profile that lets it.
// Bubblewrap's comes in a package of its own and isn't switched on.
import { existsSync, readFileSync } from "node:fs";

const PROFILE = "bwrap-userns-restrict";
/** The only program that this profile is for. */
export const ALLOWED_BUBBLEWRAP = "/usr/bin/bwrap";

/** Whether this system forbids it at all. */
export function namespacesRestricted(): boolean {
  try { return readFileSync("/proc/sys/kernel/apparmor_restrict_unprivileged_userns", "utf8").trim() === "1"; } catch { return false; }
}
/** Whether it forbids it to Bubblewrap too. */
export const bubblewrapLocked = (): boolean => namespacesRestricted() && !existsSync("/etc/apparmor.d/" + PROFILE);

export const APPARMOR_PROFILES = "apparmor-profiles";
/** What an administrator runs once that package is there. */
export const ALLOW_BUBBLEWRAP = `sudo ln -s /usr/share/apparmor/extra-profiles/${PROFILE} /etc/apparmor.d/ && sudo apparmor_parser -r /etc/apparmor.d/${PROFILE}`;
