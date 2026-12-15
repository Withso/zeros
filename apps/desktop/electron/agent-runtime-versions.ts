import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** A package's version from the nearest matching package.json above `entry`,
 * for packages that do not export their package.json. */
export function packageVersionAbove(entry: string, name: string): string | null {
  try {
    let dir = path.dirname(entry);
    for (let i = 0; i < 6; i++) {
      const file = path.join(dir, "package.json");
      if (existsSync(file)) {
        const pkg = JSON.parse(readFileSync(file, "utf8")) as { name?: string; version?: string };
        if (pkg.name === name) return typeof pkg.version === "string" ? pkg.version : null;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    /* unreadable: no version */
  }
  return null;
}

/** About Zeros credits: the agent runtimes this build runs. */
export function agentRuntimeCredits(versions: {
  claude: string | null;
  codex: string | null;
  cursor: string | null;
}): string {
  return [
    versions.claude && `Claude Code ${versions.claude}`,
    versions.codex && `Codex ${versions.codex}`,
    versions.cursor && `Cursor SDK ${versions.cursor}`,
  ].filter(Boolean).join(" · ");
}
