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
  if (includesArchives && !archivesComplete && !archiveError) return null;

  return (
    <div
      className="text-fg3 flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 pb-12"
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
          : loadingVisibleWorkspaces
            ? "Loading workspaces…"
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
