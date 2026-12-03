// ──────────────────────────────────────────────────────────
// AddedDirectories — context chips for Claude's `/add-dir`
// ──────────────────────────────────────────────────────────
//
// `/add-dir` (and the composer "+" → "Link workspaces" menu) grants Claude
// access to directories beyond the chat's own `folder` (the SDK
// `Options.additionalDirectories` / CLI `--add-dir`). Each granted directory
// shows as a removable chip INSIDE the composer card (top, next to attachment
// chips), so it reads as in-scope context for the prompt you're about to send.
//
// Adding flows through the WorkspaceDirectoryPicker dialog (the "+" menu /
// `/add-dir`). The chip's name opens the linked workspace, or reveals a Local
// folder in Finder; × removes it. State lives on the ChatThread (additionalDirectories) and is carried
// to the adapter via env on the next session respawn (Claude resumes, so the
// conversation survives).
// ──────────────────────────────────────────────────────────

import { Folder, X } from "lucide-react";

import { Button, IconButton, Tooltip } from "@/renderer/shared/ui/primitives";
import { revealInFinder } from "../../platform/app";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import type { Workspace } from "../../platform/git";
import { useLiveWorkspaces } from "../../state/use-projects";
import { useOpenWorkspace } from "../../state/use-open-workspace";
import { folderIsWithinRoot } from "../../state/workspace-resolution";

export interface AddedDirectoriesProps {
  /** Absolute paths Claude can additionally access (ChatThread.additionalDirectories). */
  dirs: string[];
  /** Remove one directory (the × on its chip). */
  onRemove: (dir: string) => void;
}

/** Last path segment of an absolute path, for the chip's primary label.
 *  Handles both POSIX and Windows separators; falls back to the full path for
 *  a root like "/". */
function baseName(p: string): string {
  const parts = p.split(/[/\\]+/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : p;
}

/** The workspace a linked folder belongs to, preferring an exact match. */
function linkedWorkspace(dir: string, workspaces: readonly Workspace[]): Workspace | null {
  return workspaces.find((w) => w.path === dir) ?? workspaces.find((w) => folderIsWithinRoot(dir, w.path)) ?? null;
}

export function AddedDirectories({ dirs, onRemove }: AddedDirectoriesProps) {
  // Mounted only with chips, so an ordinary chat holds no workspace subscription.
  if (dirs.length === 0) return null;
  return <LinkedDirectoryChips dirs={dirs} onRemove={onRemove} />;
}

function LinkedDirectoryChips({ dirs, onRemove }: AddedDirectoriesProps) {
  const { workspaces } = useLiveWorkspaces();
  const openWorkspace = useOpenWorkspace();
  return (
    <div
      className="flex flex-wrap items-center gap-1.5 pb-1"
      aria-label="Extra directories Claude can access"
    >
      {dirs.map((dir) => {
        const name = baseName(dir);
        const workspace = linkedWorkspace(dir, workspaces);
        // A cloud folder has no Finder; only a known workspace can open it.
        const open = workspace
          ? () => openWorkspace(workspace)
          : isCloudWorkspace(dir) ? null : () => void revealInFinder(dir, { open: true });
        return (
          <Tooltip key={dir} label={dir}>
            <span
              // The 24px control Pill's look, holding its own 20px remove button.
              className="border-border2 bg-bg2 text-fg1 inline-flex h-6 max-w-[260px] items-center gap-1 rounded-md border pr-0.5 pl-2 text-xs leading-4.5"
            >
              <Folder size={14} className="text-fg2 shrink-0" />
              {open ? (
                <Button
                  variant="ghost"
                  type="button"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={open}
                  aria-label={`Open ${name}`}
                  className="text-fg1 hover:text-accent-text m-0 inline-flex h-auto min-w-0 border-0 bg-transparent p-0 font-[inherit] hover:bg-transparent"
                >
                  <span className="min-w-0 truncate">{name}</span>
                </Button>
              ) : (
                <span className="min-w-0 truncate">{name}</span>
              )}
              <IconButton
                size="inline"
                label={`Remove directory access: ${dir}`}
                onClick={() => onRemove(dir)}
              >
                <X />
              </IconButton>
            </span>
          </Tooltip>
        );
      })}
    </div>
  );
}
