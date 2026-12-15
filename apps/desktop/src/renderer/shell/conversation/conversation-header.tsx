// conversation-pane.tsx mounts this hidden for the Open In and Copy Path shortcuts.

import { handleCopyPathKey } from "./copy-path-shortcut";
import React, {
  useCallback,
  useEffect,
  useMemo,
} from "react";
import { ChevronDown, Copy } from "lucide-react";

import { Button } from "../../shared/ui";
import { toast } from "../../shared/ui/primitives/elements";
import { Kbd, Pill, Tooltip } from "@/renderer/shared/ui/primitives";
import { branchDisplayName } from "../../shared/lib/branch-name";
import { matchesShortcutLetter } from "../../shared/lib/shortcut-letter";
import { WorkbenchToggleButton } from "../workbench/toggle-button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../../shared/ui/primitives/dropdown-menu";
import { selectActiveFolder, useWorkspaceStore } from "../../state/store";
import { type Project } from "../../state/projects-store";
import { findWorkspaceForFolder } from "../../state/workspace-resolution";
import { localMainWorkspaceLabel } from "../../state/local-main-workspace";
import {
  useProjectForFolder,
  useWorkspacesFor,
} from "../../state/use-projects";
import type { Workspace } from "../../platform/git";
import { useNativeRuntime } from "../../platform/runtime";
// Finder/Terminal opens route through openPathWithApp (open-apps.ts), which
// dispatches to the same reveal_in_finder / open_in_terminal commands.
import {
  FINDER_APP_ID,
  TERMINAL_APP_ID,
  detectedIdeApps,
  findOpenApp,
  getDetectedOpenApps,
  openItemWithApp,
  openPathWithApp,
  refreshDetectedOpenApps,
  resolveOpenInDefault,
  setOpenInDefaultId,
  useDetectedOpenApps,
  useOpenInDefaultId,
  type DetectedOpenApp,
} from "../../platform/open-apps";
import { canOpenPathLocally } from "../../platform/app";
import { shownWorkbenchFile } from "../workbench/shown-file";
import { OpenAppIcon } from "../../features/agent/open-app-icon";
import { RepositoryIcon } from "../../features/repositories/repository-icon";
import { useProjectDisplayName } from "../../state/use-project-display-name";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";

// Transparent and borderless on the column's bg1; h-10 aligns this toolbar with
// Workbench below the global bar.
const TOPBAR_CLS = "flex items-center gap-1 h-10 pl-2 pr-2 shrink-0";

/** Breadcrumb chip — left side. Holds project icon + name + chevron
 *  + workspace name + ⋯ menu. */
const BREADCRUMB_CLS = "flex items-center gap-1.5 min-w-0 flex-1";

/** Mini project chip (W-style box). */
const PROJECT_ICON_CLS =
  "size-5 shrink-0 inline-flex items-center justify-center rounded-sm bg-bg2-hover text-fg2 text-xs font-medium select-none";

const PROJECT_NAME_CLS = "text-sm text-fg2 shrink-0";

const SEP_CLS = "text-fg2 text-sm shrink-0 select-none";

const WORKSPACE_NAME_CLS =
  "text-sm font-medium text-fg1 min-w-0 overflow-hidden text-ellipsis whitespace-nowrap";

/** "Open in" split button — the logo half (opens the default app directly)
 *  and the chevron half (opens the menu) are two separate targets. */
const OPEN_IN_CHEVRON_BTN_CLS =
  "h-7 w-5 px-0 shrink-0 rounded-sm text-fg2 hover:text-fg1 hover:bg-bg2-hover/40 transition-[background-color,color] duration-fast ease-out";

interface ResolvedContext {
  project: Project | null;
  workspace: Workspace | null;
}

/** Map a folder path to its owning project + (optional) workspace.
 *  Uses the shared `findProjectForFolder` helper so Zeros-managed
 *  linked-worktree paths resolve through either the current human-readable
 *  repository directory or the legacy embedded repo slug. */
function useResolvedContext(folder: string | null): ResolvedContext {
  // Resolve from the SAME project list the sidebar uses. It is reactive, so a
  // freshly created worktree or bridge reconnect re-resolves without the
  // "No workspace selected" flash.
  const project = useProjectForFolder(folder);

  const { workspaces } = useWorkspacesFor(project?.repoSlug ?? null);
  const workspace = useMemo(
    () => findWorkspaceForFolder(folder, workspaces),
    [workspaces, folder],
  );

  return { project, workspace };
}

/** True when a key event originates from a surface that owns typing —
 *  the ⌘C copy-path shortcut must never hijack a real copy there
 *  (composer, rename input, xterm's hidden textarea, …). */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

// OpenAppIcon lives in features/agent/open-app-icon.tsx (also used by the
// settings page's agent-config "Open in" menu); re-exported here for
// existing importers.
export { OpenAppIcon };

interface OpenInDropdownProps {
  /** Target path — the workspace path when one is active, the project
   *  root otherwise. */
  path: string;
}

/** A file the side panel shows opens on its own; Finder reveals it. */
async function openShownFileWith(app: DetectedOpenApp, file: { folder: string; path: string }) {
  try {
    await openItemWithApp(app.id, { path: file.path, root: { kind: "local", folder: file.folder } });
  } catch (err: unknown) {
    toast.error(`Couldn't open ${file.path} in ${app.name}: ${err instanceof Error ? err.message : String(err)}`);
    void refreshDetectedOpenApps();
  }
}

/** Everything the "Open in" surfaces need for a given target `path`: the
 *  resolved app rows, the current default, and the open / re-point / copy
 *  actions (all bound to `path`). Shared by the topbar split button and
 *  the pane-menu submenu so both stay in lockstep with the same default. */
function useOpenInMenu(path: string) {
  const detected = useDetectedOpenApps();
  const defaultId = useOpenInDefaultId();

  // Cold cache (first run after this feature ships / fresh profile):
  // detection normally runs at workspace creation, so probe once here
  // for workspaces that predate the feature.
  useEffect(() => {
    if (getDetectedOpenApps() === null) void refreshDetectedOpenApps();
  }, []);

  const ides = detectedIdeApps(detected);
  const defaultApp = resolveOpenInDefault(detected, defaultId);
  const finderApp = findOpenApp(detected, FINDER_APP_ID)!;
  const terminalApp = findOpenApp(detected, TERMINAL_APP_ID)!;

  const openWith = useCallback(
    async (app: DetectedOpenApp) => {
      try {
        await openPathWithApp(app.id, path);
      } catch (err: unknown) {
        toast.error(
          `Couldn't open in ${app.name}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
        // Most likely a stale detection (app uninstalled) — re-probe so
        // the menu heals itself.
        void refreshDetectedOpenApps();
      }
    },
    [path],
  );

  /** Menu pick (everything except Copy path): re-point the default,
   *  then open. */
  const selectApp = useCallback(
    (app: DetectedOpenApp) => {
      setOpenInDefaultId(app.id);
      void openWith(app);
    },
    [openWith],
  );

  const handleCopyPath = useCallback(() => {
    try {
      void navigator.clipboard.writeText(path);
      toast.success("Path copied");
    } catch {
      /* clipboard may be blocked; non-essential */
    }
  }, [path]);

  return {
    canOpenLocally: canOpenPathLocally(path),
    defaultId,
    ides,
    defaultApp,
    finderApp,
    terminalApp,
    openWith,
    selectApp,
    handleCopyPath,
  };
}

type OpenInMenu = ReturnType<typeof useOpenInMenu>;

/** The shared app rows (Finder → detected IDEs → Terminal → Copy path),
 *  identical in the topbar split-button dropdown and the pane-menu
 *  submenu. The current default is marked with the ⌘O hint (and
 *  data-selected, which the menu's focus-on-open pass highlights). */
function OpenInMenuRows({ menu, shortcuts = true }: { menu: OpenInMenu; shortcuts?: boolean }) {
  const {
    ides,
    defaultApp,
    finderApp,
    terminalApp,
    selectApp,
    handleCopyPath,
  } = menu;
  const shortcutHint = (appId: string) =>
    shortcuts && defaultApp.id === appId ? <Kbd className="ml-auto">⌘O</Kbd> : null;

  return (
    <>
      <DropdownMenuItem
        disabled={!menu.canOpenLocally}
        data-selected={defaultApp.id === finderApp.id || undefined}
        onSelect={() => selectApp(finderApp)}
      >
        <OpenAppIcon app={finderApp} />
        <span>Finder</span>
        {shortcutHint(FINDER_APP_ID)}
      </DropdownMenuItem>
      {ides.map((app) => (
        <DropdownMenuItem
          key={app.id}
          disabled={!menu.canOpenLocally}
          data-selected={defaultApp.id === app.id || undefined}
          onSelect={() => selectApp(app)}
        >
          <OpenAppIcon app={app} />
          <span>{app.name}</span>
          {shortcutHint(app.id)}
        </DropdownMenuItem>
      ))}
      <DropdownMenuItem
        disabled={!menu.canOpenLocally}
        data-selected={defaultApp.id === terminalApp.id || undefined}
        onSelect={() => selectApp(terminalApp)}
      >
        <OpenAppIcon app={terminalApp} />
        <span>Terminal</span>
        {shortcutHint(TERMINAL_APP_ID)}
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={handleCopyPath}>
        <Copy className="text-fg2 size-3.5" />
        <span>Copy path</span>
        {shortcuts && <Kbd className="ml-auto">⌘C</Kbd>}
      </DropdownMenuItem>
    </>
  );
}

/** Split button: the logo half opens `path` in the current default app
 *  (Finder until the user picks something else; also ⌘O), the chevron
 *  half opens the menu. Menu order: Finder, detected IDEs, Terminal,
 *  Copy path — picking anything except Copy path becomes the new
 *  default and its logo takes over the trigger. Also the sole owner of
 *  the ⌘O / ⌘C shortcuts (the pane-menu submenu is a pure visual entry
 *  point; see OpenInSubmenu). */
export function OpenInDropdown({ path, sidePanelOpen }: OpenInDropdownProps & { sidePanelOpen: boolean }) {
  const menu = useOpenInMenu(path);
  const { defaultApp, defaultId, openWith, handleCopyPath } = menu;
  const workspacePageActive = useWorkspaceStore(
    (state) => state.activePage === "workspace",
  );

  // ⌘O — open in the current default app: the file the side panel shows,
  // else the workspace. Reaches the renderer because the native menu's
  // Open Folder… accelerator moved to ⌘⇧O (menu.ts).
  useEffect(() => {
    if (!menu.canOpenLocally) return;
    const handler = (e: KeyboardEvent) => {
      if (!workspacePageActive) return;
      if (e.defaultPrevented) return;
      if (!e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if (!matchesShortcutLetter(e, "o")) return;
      e.preventDefault();
      const app = resolveOpenInDefault(getDetectedOpenApps(), defaultId);
      const file = sidePanelOpen ? shownWorkbenchFile(useWorkspaceStore.getState()) : null;
      if (file && canOpenPathLocally(file.folder)) void openShownFileWith(app, file);
      else void openWith(app);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [defaultId, openWith, workspacePageActive, menu.canOpenLocally, sidePanelOpen]);

  // ⌘C — copy the worktree path, but ONLY when it can't be a real copy.
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const selection = window.getSelection();
      handleCopyPathKey(e, {
        active: workspacePageActive,
        editable: isEditableTarget(e.target),
        textSelected: !!selection && !selection.isCollapsed,
        defer: (work) => { window.setTimeout(work, 0); },
        copy: handleCopyPath,
      });
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [handleCopyPath, workspacePageActive]);

  return (
    <div className="flex shrink-0 items-center">
      <Tooltip label={`Open in ${defaultApp.name}`} shortcut="⌘O">
        <IconButton
          size="standard"
          className="shrink-0"
          disabled={!menu.canOpenLocally}
          onClick={() => void openWith(defaultApp)}
          label={`Open in ${defaultApp.name}`}
        >
          <OpenAppIcon app={defaultApp} />
        </IconButton>
      </Tooltip>
      <DropdownMenu>
        <Tooltip label="Open in…">
          <DropdownMenuTrigger asChild>
            <IconButton
              size="standard"
              className={OPEN_IN_CHEVRON_BTN_CLS}
              label="Open path in another app"
            >
              <ChevronDown className="size-3" />
            </IconButton>
          </DropdownMenuTrigger>
        </Tooltip>
        <DropdownMenuContent
          align="end"
          sideOffset={4}
          className="min-w-[200px]"
        >
          <OpenInMenuRows menu={menu} />
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/** Third "Open in" surface: a bare NAME chip that opens the same app rows on
 *  click. Used by the chat's "Created <workspace>" provenance row, where the
 *  workspace name is already the subject of the sentence — so the name itself
 *  is the trigger and there is no chevron, no logo, and no split half. Like
 *  OpenInSubmenu this is a pure pointer entry point; ⌘O / ⌘C stay owned by
 *  OpenInDropdown. */
export function OpenInBadgeMenu({
  path,
  label,
}: OpenInDropdownProps & { label: string }) {
  const menu = useOpenInMenu(path);

  return (
    <DropdownMenu>
      <Tooltip label="Open in…">
        <DropdownMenuTrigger asChild>
          {/* A workspace link is the neutral inline pill, with no blue. */}
          <Pill aria-label={`Open ${label} in…`}>
            <span>{label}</span>
          </Pill>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent
        align="start"
        sideOffset={4}
        className="min-w-[200px]"
      >
        <OpenInMenuRows menu={menu} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A Local replica path has its own action target. It reuses the native app
 * menu without claiming the active workspace's global keyboard shortcuts. */
export function OpenInPathButton({ path }: OpenInDropdownProps) {
  const menu = useOpenInMenu(path);
  return <div className="flex min-w-0 items-center">
    <Tooltip label={`Open ${path} in ${menu.defaultApp.name}`}>
      <Button variant="secondary" className="min-w-0 flex-1 justify-start rounded-r-none" disabled={!menu.canOpenLocally}
        aria-label={`Open sync directory in ${menu.defaultApp.name}`} onClick={() => { void menu.openWith(menu.defaultApp); }}>
        <OpenAppIcon app={menu.defaultApp} /><span className="min-w-0 truncate">{path}</span>
      </Button>
    </Tooltip>
    <DropdownMenu><DropdownMenuTrigger asChild>
      <Button variant="secondary" size="icon" className="-ml-px rounded-l-none" aria-label="Sync directory options"><ChevronDown /></Button>
    </DropdownMenuTrigger><DropdownMenuContent align="start"><OpenInMenuRows menu={menu} shortcuts={false} /></DropdownMenuContent></DropdownMenu>
  </div>;
}

/** Pane-menu "Open in" surface: a submenu whose trigger carries the
 *  current default app's logo ("logo represents where it will open") and
 *  reveals the same app rows on hover. Mounted inside the pane "⋯" menu
 *  (see ChatTabs). The ⌘O / ⌘C shortcuts stay owned by the hidden
 *  topbar's OpenInDropdown, so this stays a pure pointer entry point. */
export function OpenInSubmenu({ path }: OpenInDropdownProps) {
  const menu = useOpenInMenu(path);

  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <OpenAppIcon app={menu.defaultApp} />
        <span>Open in</span>
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="min-w-[200px]">
        <OpenInMenuRows menu={menu} />
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

export interface ConversationHeaderProps {
  /** Whether Workbench (the right design panel) is currently collapsed.
   *  When true, the workbench toggle button moves from Workbench's header
   *  (which is unmounted) into this topbar so the user can still
   *  expand the design panel from here. */
  workbenchCollapsed?: boolean;
  /** Toggles the design-panel visibility. Wired here so the workbench
   *  collapse button can live as a real DOM descendant of this drag
   *  region; sibling overlays do not subtract from it. */
  onToggleWorkbench?: () => void;
  /** ⌘O opens the file the open side panel shows instead of the workspace. */
  sidePanelOpen?: boolean;
}

export function ConversationHeader({
  workbenchCollapsed = false,
  onToggleWorkbench,
  sidePanelOpen = false,
}: ConversationHeaderProps = {}) {
  // Resolve the folder inside the selector, so the topbar re-renders only when it
  // changes. selectActiveFolder falls back to the persisted folder, so a fresh
  // boot never flashes "No workspace selected".
  const folder = useWorkspaceStore(selectActiveFolder);
  const { project, workspace } = useResolvedContext(folder);

  // Reactive, so the "Open in" dropdown appears once a late preload bridge lands;
  // called before the early return (rules of hooks).
  const nativeReady = useNativeRuntime().ready;
  const projectName = useProjectDisplayName(project);

  // Empty state — no active chat, or chat folder isn't in a tracked
  // project. The top bar still renders so the chrome doesn't jump
  // height when switching chats, but the content is muted.
  if (!project) {
    return (
      <div data-tauri-drag-region className={TOPBAR_CLS}>
        <span className="text-fg2 px-1.5 text-xs">No workspace selected</span>
        <div className="flex-1" />
        {workbenchCollapsed && onToggleWorkbench && (
          <WorkbenchToggleButton
            workbenchCollapsed
            onToggle={onToggleWorkbench}
          />
        )}
      </div>
    );
  }

  const isLocalMain = !workspace && folder === project.repoRoot;
  const workspaceLabel = workspace
    ? branchDisplayName(workspace.branch)
    : isLocalMain
      ? localMainWorkspaceLabel(project)
      : "main";

  const openInPath = workspace?.path ?? project.repoRoot;

  return (
    <div data-tauri-drag-region className={TOPBAR_CLS}>
      <div className={BREADCRUMB_CLS}>
        <span className={PROJECT_ICON_CLS} aria-hidden="true">
          <RepositoryIcon project={project} name={projectName ?? project.name} className="size-full rounded-sm" />
        </span>
        <span className={PROJECT_NAME_CLS}>{projectName ?? project.name}</span>
        <span className={SEP_CLS} aria-hidden="true">
          ›
        </span>
        <span className={WORKSPACE_NAME_CLS}>{workspaceLabel}</span>
      </div>
      {nativeReady && <OpenInDropdown path={openInPath} sidePanelOpen={sidePanelOpen} />}
      {workbenchCollapsed && onToggleWorkbench && (
        <WorkbenchToggleButton
          workbenchCollapsed
          onToggle={onToggleWorkbench}
        />
      )}
    </div>
  );
}
