// ──────────────────────────────────────────────────────────
// Workbench + menu — new tabs and quick open
// ──────────────────────────────────────────────────────────

import React, { useEffect, useMemo, useRef, useState } from "react";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { TruncateStart } from "@/renderer/shared/ui/primitives/truncate-start";
import { COMMAND_EMPTY_CLS } from "@/renderer/shared/ui/primitives/command";
import { File, Globe, Plus, Smartphone, Terminal } from "lucide-react";
import { addWorkbenchTerminal, openWorkbenchTerminal } from "./open-terminal";
import { useActiveWorkspace } from "../../state/use-active-workspace";
import { prefetchSettingsForRepo } from "../../features/settings/use-settings";
import { warmSimulatorTab } from "../../features/simulators/simulator-tab";
import { reusableSimulatorTab } from "../../features/simulators/simulator-tab-model";
import { isRemoteDestinationValue } from "@zeros/protocol/remote-host";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { workspacePreviewAvailable } from "../../platform/cloud-workspace-access";
import { useAgentControlFeatureActive } from "../../features/settings/agent-control-rollout";
import {
  NEW_TAB_MENU_CHROME,
  NewTabEnvironmentMenu,
  NewTabEnvironmentSearchResults,
} from "./new-tab-environment-menu";
import { NewTabSideChatMenu } from "./new-tab-side-chat-menu";

import {
  useActiveWorkbenchTabId,
  useWorkbenchTabs,
  useRecentWorkbenchBrowsers,
  useWorkspaceDispatch,
  selectActiveFolder,
  useWorkspaceStore,
} from "@/renderer/state/store";
import { FileTypeIcon } from "@/renderer/features/agent/composer-editor/file-type-icon";
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/renderer/shared/ui/primitives";
import { createBrowserTab, createEmptyFilesTab, createSimulatorTab } from "./tab-model";
import { buildDirectFileOpenAction } from "./direct-file-open";
import { searchRecentBrowsers, searchWorkspaceFiles } from "./quick-open";
import { useWorkspaceFileListScope } from "../use-workspace-file-list-scope";
import {
  loadWorkspaceFiles,
  peekWorkspaceFiles,
} from "../workspace-files-cache";
import { looksLikeBrowserUrl, normalizeBrowserUrl } from "./tabs/localhost-url";
import {
  simulatorPlatformLabel,
  type SimulatorPlatform,
} from "@zeros/protocol/simulators";

const SIMULATOR_ITEMS: ReadonlyArray<{ value: string; platform: SimulatorPlatform }> = [
  { value: "new-ios-simulator", platform: "ios" },
  { value: "new-android-simulator", platform: "android" },
];

export function WorkbenchNewTabMenu({
  terminalFolder,
  scope,
}: {
  terminalFolder: string;
  scope: string;
}) {
  const dispatch = useWorkspaceDispatch();
  const tabs = useWorkbenchTabs();
  const activeId = useActiveWorkbenchTabId();
  const recentBrowsers = useRecentWorkbenchBrowsers();
  // The workspace whose scope this menu adds tabs to, not a lingering new-agent folder.
  const cwd = useWorkspaceStore(selectActiveFolder) ?? undefined;
  const { workspace } = useActiveWorkspace();
  const simulatorsActive = useAgentControlFeatureActive("simulators");
  const menuRef = useRef<HTMLDivElement | null>(null);
  // Whether the + palette is currently visible.
  const [open, setOpen] = useState(false);
  // The user's combined file/page/environment query.
  const [query, setQuery] = useState("");
  const [selection, setSelection] = useState("new-file");
  const [environmentOpen, setEnvironmentOpen] = useState(false);
  const [sideChatOpen, setSideChatOpen] = useState(false);
  const { key: fileKey, live: filesLive, canLoad } = useWorkspaceFileListScope(cwd, open);
  // Async state carries its semantic owner. A reused menu fiber can switch cwd
  // before its effect runs; it must never search the previous workspace's rows.
  const [fileSnapshot, setFileSnapshot] = useState<{
    cwd: string;
    key: string;
    files: string[];
    resolved: boolean;
    error: boolean;
  } | null>(null);
  const peekedFiles = open && cwd && fileKey ? peekWorkspaceFiles(cwd) : null;
  const exactSnapshot = open && fileKey && fileSnapshot && fileSnapshot.cwd === cwd &&
    fileSnapshot.key === fileKey ? fileSnapshot : null;
  const files = useMemo(
    () => exactSnapshot?.files ?? peekedFiles ?? [],
    [exactSnapshot, peekedFiles],
  );
  const filesResolved = exactSnapshot?.resolved ?? peekedFiles !== null;
  const filesUnavailable = exactSnapshot?.error ||
    (!!cwd && isCloudWorkspace(cwd) && !filesLive && !filesResolved);

  // Load only while the palette is useful. The shared short-lived cache dedupes
  // this with the Files tree and keeps repeat opens instant.
  useEffect(() => {
    if (!open || !cwd || !fileKey || !filesLive) {
      setFileSnapshot(null);
      return;
    }
    let cancelled = false;
    const retained = peekWorkspaceFiles(cwd);
    setFileSnapshot({
      cwd,
      key: fileKey,
      files: retained ?? [],
      resolved: retained !== null,
      error: false,
    });
    void loadWorkspaceFiles(cwd)
      .then((next) => {
        if (!cancelled) {
          setFileSnapshot({ cwd, key: fileKey, files: next, resolved: true, error: false });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFileSnapshot({
            cwd,
            key: fileKey,
            files: retained ?? [],
            resolved: retained !== null,
            error: true,
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, cwd, fileKey, filesLive]);

  const fileResults = useMemo(
    () => searchWorkspaceFiles(files, query),
    [files, query],
  );
  const directUrl = useMemo(
    () => (looksLikeBrowserUrl(query) ? normalizeBrowserUrl(query) : null),
    [query],
  );
  const browserResults = useMemo(
    () =>
      searchRecentBrowsers(recentBrowsers, query).filter(
        (entry) => entry.url !== directUrl,
      ),
    [recentBrowsers, query, directUrl],
  );
  const searching = query.trim().length > 0;
  const hasFileOrBrowserResults =
    Boolean(directUrl) || browserResults.length > 0 || fileResults.length > 0;

  /** Close cleanly so every reopen starts at the default actions. */
  const close = () => {
    setOpen(false);
    setQuery("");
    setSelection("new-file");
    setEnvironmentOpen(false);
    setSideChatOpen(false);
  };
  const restoreSearchFocus = () => {
    // Moving from one submenu to the other closes the first after the second
    // has taken focus; handing focus back to the search would dismiss it.
    if (document.activeElement instanceof HTMLElement && document.activeElement.closest('[role="menu"]')) return;
    const input = menuRef.current?.querySelector<HTMLInputElement>("[cmdk-input]");
    if (input?.isConnected) input.focus({ preventScroll: true });
  };

  const warm = () => {
    if (cwd && canLoad()) void loadWorkspaceFiles(cwd).catch(() => {});
    prefetchSettingsForRepo(
      workspace?.path || workspace?.repoRoot || terminalFolder,
    );
  };

  /** Create an independent, closable Open file surface. */
  const addBlankFile = () => {
    dispatch({ type: "ADD_WORKBENCH_TAB", tab: createEmptyFilesTab() });
    close();
  };

  /** Open a blank/page Browser tab, focusing an exact page already mounted. */
  const addBrowser = (url?: string, title?: string) => {
    if (url) {
      const existing = tabs.find(
        (tab) => tab.type === "browser" && tab.url === url,
      );
      if (existing) {
        dispatch({ type: "ACTIVATE_WORKBENCH_TAB", id: existing.id });
        close();
        return;
      }
    }
    dispatch({
      type: "ADD_WORKBENCH_TAB",
      tab: createBrowserTab({ url, title }),
    });
    close();
  };

  /** Focus an existing path; otherwise consume the active blank before the
   * fixed home, allocating a collapsed File tab only when neither exists. */
  const openFile = (path: string) => {
    dispatch(
      buildDirectFileOpenAction(tabs, path, {
        preferredExistingTabId: activeId,
        preferredBlankId: activeId,
      }),
    );
    close();
  };

  const openEnvironment = (terminalId: string, title: string) => {
    openWorkbenchTerminal(terminalFolder, { terminalId, title }, scope);
    close();
  };

  // Simulators run on this Mac, and only its own workspaces have a browser for now.
  const browserAvailable = workspacePreviewAvailable(scope);
  const simulatorsAvailable = simulatorsActive && browserAvailable;
  const sideChatAvailable = !isRemoteDestinationValue(scope);
  /** Open a Simulator tab, reusing one that has no device yet. */
  const addSimulator = (platform: SimulatorPlatform) => {
    const blank = reusableSimulatorTab(tabs, platform);
    dispatch(
      blank
        ? { type: "ACTIVATE_WORKBENCH_TAB", id: blank.id }
        : { type: "ADD_WORKBENCH_TAB", tab: createSimulatorTab(platform) },
    );
    close();
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setQuery("");
          setSelection("new-file");
          setEnvironmentOpen(false);
          setSideChatOpen(false);
        }
      }}
    >
      <PopoverTrigger asChild>
        <IconButton
          size="standard"
          className="shrink-0"
          label="New File, Browser, or Terminal tab"
          onPointerEnter={warm}
          onFocus={warm}
        >
          <Plus className="text-fg2 size-3.5" />
        </IconButton>
      </PopoverTrigger>
      <PopoverContent
        ref={menuRef}
        aria-label="New tab"
        align="start"
        sideOffset={4}
        collisionPadding={8}
        className={`${NEW_TAB_MENU_CHROME} flex max-h-[var(--radix-popover-content-available-height)] flex-col overflow-hidden p-0`}
      >
        <Command
          shouldFilter={false}
          value={selection}
          onValueChange={(value) => {
            setSelection(value);
            if (value !== "environment") setEnvironmentOpen(false);
            if (value !== "side-chat") setSideChatOpen(false);
            if (SIMULATOR_ITEMS.some((item) => item.value === value)) {
              void warmSimulatorTab(scope).catch(() => {});
            }
          }}
          className="min-h-0 rounded-none [&_[data-slot=command-input-wrapper]]:shrink-0"
        >
          <CommandInput
            autoFocus
            placeholder="Search files, URLs or actions"
            value={query}
            onValueChange={(value) => {
              setQuery(value);
              setEnvironmentOpen(false);
              setSideChatOpen(false);
            }}
            onKeyDown={(event) => {
              if (event.key !== "ArrowRight" || searching) return;
              if (selection === "environment") {
                event.preventDefault();
                setEnvironmentOpen(true);
              } else if (selection === "side-chat") {
                event.preventDefault();
                setSideChatOpen(true);
              }
            }}
          />
          <CommandList className="max-h-96 min-h-0">
            {!searching && (
              <CommandGroup>
                <CommandItem value="new-file" onSelect={addBlankFile}>
                  <File className="size-3.5" />
                  <span>File</span>
                </CommandItem>
                {browserAvailable && (
                  <CommandItem value="new-browser" onSelect={() => addBrowser()}>
                    <Globe className="size-3.5" />
                    <span>Browser</span>
                  </CommandItem>
                )}
                <CommandItem
                  value="new-terminal"
                  onSelect={() => {
                    addWorkbenchTerminal(terminalFolder, "tab", scope);
                    close();
                  }}
                >
                  <Terminal className="size-3.5" />
                  <span>Terminal</span>
                </CommandItem>
                {simulatorsAvailable &&
                  SIMULATOR_ITEMS.map(({ value, platform }) => (
                    <CommandItem
                      key={value}
                      value={value}
                      onSelect={() => addSimulator(platform)}
                      onPointerEnter={() => { void warmSimulatorTab(scope).catch(() => {}); }}
                    >
                      <Smartphone className="size-3.5" />
                      <span>{simulatorPlatformLabel(platform)}</span>
                    </CommandItem>
                  ))}
                {sideChatAvailable && <NewTabSideChatMenu
                  open={sideChatOpen}
                  onOpenChange={setSideChatOpen}
                  scope={scope}
                  folder={terminalFolder}
                  onDone={close}
                  restoreSearchFocus={restoreSearchFocus}
                />}
                <NewTabEnvironmentMenu
                  open={environmentOpen}
                  onOpenChange={setEnvironmentOpen}
                  terminalFolder={terminalFolder}
                  cwd={cwd ?? undefined}
                  onSelect={openEnvironment}
                  restoreSearchFocus={restoreSearchFocus}
                />
              </CommandGroup>
            )}

            {searching && browserAvailable && directUrl && (
              <CommandGroup heading="Browser">
                <CommandItem
                  value={`url:${directUrl}`}
                  onSelect={() => addBrowser(directUrl, "Browser")}
                >
                  <Globe className="size-3.5" />
                  <span className="shrink-0">Open URL</span>
                  <span className="text-fg3 min-w-0 flex-1 truncate">
                    {directUrl}
                  </span>
                </CommandItem>
              </CommandGroup>
            )}

            {searching && (
              <NewTabEnvironmentSearchResults
                terminalFolder={terminalFolder}
                cwd={cwd ?? undefined}
                query={query}
                onSelect={openEnvironment}
                showEmpty={
                  filesResolved && !filesUnavailable && !hasFileOrBrowserResults
                }
              />
            )}

            {searching && browserAvailable && browserResults.length > 0 && (
              <CommandGroup heading="Recently browsed">
                {browserResults.map((entry) => (
                  <CommandItem
                    key={entry.url}
                    value={`recent:${entry.url}`}
                    onSelect={() => addBrowser(entry.url, entry.title)}
                  >
                    <Globe className="size-3.5" />
                    <span className="max-w-full shrink-0 truncate">
                      {entry.title || "Browser"}
                    </span>
                    <span className="text-fg3 min-w-0 flex-1 truncate">
                      {entry.url}
                    </span>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}

            {searching && fileResults.length > 0 && (
              <CommandGroup heading="Files">
                {fileResults.map((file) => (
                  <CommandItem
                    key={file.path}
                    value={`file:${file.path}`}
                    onSelect={() => openFile(file.path)}
                  >
                    {/* The file's own type glyph — the tab this row opens will
                        carry the same one (workbenchTabIconPath). */}
                    <FileTypeIcon
                      name={file.path}
                      size={14}
                      className="size-3.5"
                    />
                    {/* One 28px row: the name, then its folder, which
                        gives way first and keeps its deepest part. */}
                    <span className="max-w-full shrink-0 truncate">
                      {file.name}
                    </span>
                    {file.directory ? (
                      <TruncateStart className="text-fg3 flex-1">
                        {file.directory}
                      </TruncateStart>
                    ) : null}
                  </CommandItem>
                ))}
              </CommandGroup>
            )}

            {searching && filesUnavailable && fileResults.length === 0 && (
              <div className={COMMAND_EMPTY_CLS} role="status">
                Files are temporarily unavailable.
              </div>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
