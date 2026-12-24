import { existsSync, readFileSync } from "node:fs";

const SETPRIV = "/usr/bin/setpriv";
const ambient = () => { try { return /^CapAmb:\s*[0-9a-f]*[1-9a-f]/m.test(readFileSync("/proc/self/status", "utf8")); } catch { return false; } };

/**
 * Some cloud workspaces give every program of an ordinary account rights of root's, which each passes on. Nothing of ours
 * needs them, no agent should have them, and Bubblewrap refuses to start with them. systemd would pass none on either.
 */
export function withoutInheritedRights(argv: string[], { uid = process.getuid?.(), has = ambient, exists = existsSync }: { uid?: number; has?: () => boolean; exists?: (file: string) => boolean } = {}): string[] {
  return uid && has() && exists(SETPRIV) ? [SETPRIV, "--inh-caps=-all", "--ambient-caps=-all", "--", ...argv] : argv;
}
