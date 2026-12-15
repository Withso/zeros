import { Badge } from "../../shared/ui/primitives/badge";

/** The same "Installed <version>" badge the extra agents show; a custom
 * executable also names its path. */
export function InstalledVersion({ version, path }: { version?: string | null; path?: string | null }) {
  if (!version) return null;
  return (
    <span className="flex min-w-0 items-center gap-2">
      <Badge variant="info" mono>Installed {version}</Badge>
      {path && <span className="text-fg3 min-w-0 truncate font-mono text-3xxs" title={path}>{path}</span>}
    </span>
  );
}
