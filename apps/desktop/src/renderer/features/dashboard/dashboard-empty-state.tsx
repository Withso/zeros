import { Folder } from "lucide-react";
import { Button } from "../../shared/ui/primitives/button";

export type DashboardArchiveFilter = "active" | "all" | "archived";

export interface DashboardEmptyStateProps {
  archive: DashboardArchiveFilter;
  includesArchives: boolean;
  archivesComplete: boolean;
  loadingVisibleWorkspaces: boolean;
  archiveError: Error | null;
  query: string;
  repoFilter: string | null;
  refreshArchives: () => void;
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
  refreshArchives,
  onClearFilters,
}: DashboardEmptyStateProps) {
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
      <p className="text-fg2 text-xs">
        {archiveError
          ? "Couldn't load archived workspaces"
          : query.trim() || repoFilter
            ? "No matching workspaces"
            : archive === "archived"
              ? "No archived workspaces"
              : "No workspaces yet"}
      </p>
      {archiveError && (
        <Button
          variant="secondary"
          onClick={refreshArchives}
          aria-label="Retry loading archived workspaces"
        >
          Retry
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
