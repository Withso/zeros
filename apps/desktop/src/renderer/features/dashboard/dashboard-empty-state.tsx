import { Folder } from "lucide-react";
import { Button } from "../../shared/ui/primitives/button";
import { ButtonShortcut } from "../../shared/ui/primitives/kbd";
import { useShortcutAriaKeys, useShortcutText } from "../../state/shortcuts";

export type DashboardArchiveFilter = "active" | "all" | "archived";

export interface DashboardEmptyStateProps {
  archive: DashboardArchiveFilter;
  includesArchives: boolean;
  archivesComplete: boolean;
  loadingVisibleWorkspaces: boolean;
  archiveError: Error | null;
  query: string;
  repoFilter: string | null;
  /** Another computer is paired. It may not have said yet what it has, so none here doesn't mean there are none. */
  paired?: boolean;
  refreshArchives: () => void;
  /** The sidebar's Create action; absent where no create flow is mounted. */
  onCreate?: () => void;
  onClearFilters: () => void;
}

const EMPTY_STATE_CLASS = "text-fg3 flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 pb-12";

export function DashboardEmptyState({
  archive,
  includesArchives,
  archivesComplete,
  loadingVisibleWorkspaces,
  archiveError,
  query,
  repoFilter,
  paired = false,
  refreshArchives,
  onCreate,
  onClearFilters,
}: DashboardEmptyStateProps) {
  const createKeys = useShortcutText("create-workspace"), createAriaKeys = useShortcutAriaKeys("create-workspace");
  const archivesPending = includesArchives && !archivesComplete;
  if ((archivesPending || loadingVisibleWorkspaces) && !archiveError) {
    return (
      <div
        className={EMPTY_STATE_CLASS}
        role="region"
        aria-label={archivesPending ? "Archived workspaces" : "Workspaces"}
        aria-busy="true"
      />
    );
  }

  const filtered = Boolean(query.trim() || repoFilter);
  return (
    <div
      className={EMPTY_STATE_CLASS}
      role="status"
    >
      <Folder
        className="text-fg3 size-8"
        strokeWidth={1.5}
        aria-hidden="true"
      />
      {(!paired || archiveError || filtered || archive === "archived") && <p className="text-fg2 text-xs">
        {archiveError
          ? "Couldn't load archived workspaces"
          : filtered
            ? "No matching workspaces"
            : archive === "archived"
              ? "No archived workspaces"
              : "No workspaces yet"}
      </p>}
      {archiveError && (
        <Button
          variant="secondary"
          onClick={refreshArchives}
          aria-label="Retry loading archived workspaces"
        >
          Retry
        </Button>
      )}
      {onCreate && !archiveError && !filtered && archive !== "archived" && (
        <Button variant="primary" onClick={onCreate} aria-keyshortcuts={createAriaKeys}>
          Create workspace
          {createKeys && <ButtonShortcut keys={createKeys} />}
        </Button>
      )}
      {(query || repoFilter) && (
        <Button variant="secondary" onClick={onClearFilters}>
          Clear filters
        </Button>
      )}
    </div>
  );
}
