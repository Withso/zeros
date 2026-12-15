import { Globe, Square } from "lucide-react";
import { Button, Tooltip } from "../../shared/ui/primitives";
import { cn } from "../../shared/ui/cn";
import { WORKBENCH_TITLE_ACTION_CLS } from "../workbench/tab-chrome";
import { workspacePreviewAvailable } from "../../platform/cloud-workspace-access";
import { isCloudWorkspace, parseCloudWorkspaceKey } from "../../platform/bridge/cloud-workspace-key";
import { useCloudWorkspaceAccountAccess } from "../../features/team/cloud-workspace-account-access";
import { useCloudWorkspaceCanEdit } from "../../state/use-cloud-workspace-can-edit";
import { Inline } from "@/renderer/shared/ui/layout/inline";
import { runSessionId } from "../../platform/workspace-run-identity";
import { useRunPending } from "./run-pending-store";

/** Headers show labels while their own container has room; sidebar rows always
 * use compact icons. Both placements share the same actions and accessible names. */
export function RunSessionButtons({
  title,
  folderKey,
  runActionId,
  previewUrl,
  showLabels = false,
  compact = false,
  onOpenPreview,
  onStop,
}: {
  title: string;
  folderKey?: string;
  /** Joins the shared pending store, so Stop turns busy at once everywhere. */
  runActionId?: string;
  previewUrl?: string | null;
  showLabels?: boolean;
  /** Row actions in a session list: the 24px size of a row's trailing action
   *  instead of the header's 28px. */
  compact?: boolean;
  onOpenPreview(): void;
  onStop(): void;
}) {
  const cloudPreviews = useCloudWorkspaceAccountAccess(parseCloudWorkspaceKey(folderKey)?.organizationId);
  const canEdit = useCloudWorkspaceCanEdit(folderKey);
  const previewAvailable = workspacePreviewAvailable(folderKey ?? "") && (!isCloudWorkspace(folderKey) || (cloudPreviews && canEdit));
  const stopping =
    useRunPending(folderKey && runActionId ? runSessionId(folderKey, runActionId) : "") === "stopping";
  const warmPreview = () => {
  };
  // The cache supplies normalized HTTP(S) URLs; display their effective port.
  const preview = previewUrl ? new URL(previewUrl) : null;
  const port = preview
    ? preview.port || (preview.protocol === "https:" ? "443" : "80")
    : null;
  const buttonClass = cn(
    WORKBENCH_TITLE_ACTION_CLS,
    "bg-bg1 text-fg1 gap-1.5 text-xs",
    showLabels &&
      "@[480px]/terminal-header:w-auto @[480px]/terminal-header:px-2",
  );
  const labelClass = "hidden @[480px]/terminal-header:inline";
  return (
    <Inline
      gap={1}
      align="center"
      className="shrink-0"
      role="group"
      aria-label={`${title} run controls`}
    >
      {previewAvailable && <Tooltip
        label={
          previewUrl
            ? `Open ${previewUrl} in Browser`
            : "Waiting for a local preview address"
        }
      >
        <span className="inline-flex">
          <Button
            variant="secondary"
            size={compact ? "icon-compact" : "icon"}
            aria-label={`Open ${title} in Browser`}
            disabled={!previewUrl}
            onClick={onOpenPreview}
            onPointerEnter={warmPreview}
            onFocus={warmPreview}
            className={buttonClass}
          >
            <Globe className="text-fg1 size-3.5" aria-hidden />
            {showLabels && (
              <>
                <span className={labelClass}>Open</span>
                {port && (
                  <span className={cn("tabular-nums", labelClass)}>
                    :{port}
                  </span>
                )}
              </>
            )}
          </Button>
        </span>
      </Tooltip>}
      <Tooltip label={stopping ? `Stopping ${title}…` : `Stop ${title}`}>
        <Button
          variant="secondary"
          size={compact ? "icon-compact" : "icon"}
          aria-label={`Stop ${title}`}
          loading={stopping}
          onClick={onStop}
          className={buttonClass}
        >
          {!stopping && (
            <Square className="text-fg1 size-3.5 fill-current" aria-hidden />
          )}
          {showLabels && (
            <span className={labelClass}>{stopping ? "Stopping…" : "Stop"}</span>
          )}
        </Button>
      </Tooltip>
    </Inline>
  );
}
