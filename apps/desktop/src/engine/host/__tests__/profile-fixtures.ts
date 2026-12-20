import { mkdirSync } from "node:fs";
import { describe, it } from "vitest";
import { createPrivateWindowsProfile } from "../windows-profile";

export const onWindows = process.platform === "win32";
/** POSIX mode bits, uids, FIFOs, Unix sockets or root links: Windows has none of these for a host profile. */
export const posixOnly = it.skipIf(onWindows);
export const windowsOnly = it.runIf(onWindows);
/**
 * A direct host serves a Unix controller socket and fixture device keys, which
 * check POSIX modes. Windows has no direct hosting: only the Relay host serves
 * there, through its inherited link (see cli.md).
 */
export const describeDirectHost = describe.skipIf(onWindows);
export const itDirectHost = it.skipIf(onWindows);

/**
 * A profile root as the host expects to find it. On Windows the host never
 * creates one: it must already exist with a private access list, as
 * `host init` makes it. Elsewhere the host creates it on first open.
 */
export function profileRoot(root: string): string {
  if (onWindows) createPrivateWindowsProfile(root);
  return root;
}

/** A profile root that exists and is private on every platform, for tests that need the folder before the host opens it. */
export function madeProfileRoot(root: string): string {
  if (onWindows) createPrivateWindowsProfile(root);
  else mkdirSync(root, { mode: 0o700 });
  return root;
}

/**
 * A timeout measured on Windows, where each host profile open checks the
 * profile's access list through PowerShell and every Git child starts slowly.
 * Elsewhere the suite's default applies.
 */
export const windowsTimeout = (ms: number): number | undefined => (onWindows ? ms : undefined);
