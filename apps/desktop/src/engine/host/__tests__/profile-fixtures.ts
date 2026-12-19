import { createPrivateWindowsProfile } from "../windows-profile";

/**
 * A profile root as the host expects to find it. On Windows the host never
 * creates one: it must already exist with a private access list, as
 * `host init` makes it. Elsewhere the host creates it on first open.
 */
export function profileRoot(root: string): string {
  if (process.platform === "win32") createPrivateWindowsProfile(root);
  return root;
}
