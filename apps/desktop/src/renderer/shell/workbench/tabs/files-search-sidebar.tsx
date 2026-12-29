import React, { useCallback, useLayoutEffect, useRef, useState } from "react";
import { Search, TextSearch } from "lucide-react";

import {
  WorkspaceFileTree,
  type WorkspaceFileTreeHandle,
} from "./workspace-file-tree";
import { Kbd } from "@/renderer/shared/ui/primitives/kbd";
import { ListRow } from "@/renderer/shared/ui/primitives/list-row";
import { PanelHeader } from "@/renderer/shared/ui/primitives/panel-header";
import { cn } from "@/renderer/shared/ui/cn";
import type { FileChangeStatus } from "@/renderer/platform/git";
import { textSearchObstacle } from "@/renderer/shell/file-search/text-search-obstacle";
import { requestTextSearch } from "@/renderer/shell/palette-requests";
import { useShortcutText } from "@/renderer/state/shortcuts";

interface FilesSearchSidebarProps {
  active?: boolean;
  cwd: string | undefined;
  reloadKey: number;
  fileStatuses?: ReadonlyMap<string, FileChangeStatus>;
  onOpenFile: (path: string) => void;
  onOpenInNewTab: (path: string) => void;
  onClose: () => void;
}

/** Search is a peer of the tree and working-directories sidebars. Its empty
 * state deliberately paints only the search row; the file tree mounts after
 * the first non-whitespace query and uses the same base sidebar surface. */
export function FilesSearchSidebar({
  active = true,
  cwd,
  reloadKey,
  fileStatuses,
  onOpenFile,
  onOpenInNewTab,
  onClose,
}: FilesSearchSidebarProps) {
  const [search, setSearch] = useState("");
  const [found, setFound] = useState(true);
  const searchTextKeys = useShortcutText("search-text");
  const words = search.trim();
  // No file has this name: the word may be in the text of one.
  const offered = !found && !!words;
  const offersText = offered && !!cwd && !textSearchObstacle(cwd);
  const treeRef = useRef<WorkspaceFileTreeHandle | null>(null);

  // The first keystroke creates the tree after the input's change event, so
  // synchronize the stable tree model in a layout effect before it can paint
  // an unfiltered listing.
  useLayoutEffect(() => {
    treeRef.current?.setSearch(search);
  }, [search]);

  const handleSearchChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const next = event.currentTarget.value;
      setSearch(next);
      // The tree goes with the last word, and the next one asks a new tree.
      if (!next.trim()) setFound(true);
    },
    [],
  );

  const handleSearchKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key === "Enter" && !event.nativeEvent.isComposing) {
        event.preventDefault();
        if (offersText) requestTextSearch(words);
        else if (event.shiftKey) treeRef.current?.focusPreviousSearchMatch();
        else treeRef.current?.focusNextSearchMatch();
        return;
      }
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (search) {
        setSearch("");
        setFound(true);
      }
      else onClose();
    },
    [offersText, onClose, search, words],
  );

  return (
    <div
      data-testid="files-search-sidebar"
      className="bg-bg1 flex h-full min-h-0 flex-col overflow-hidden"
    >
      <PanelHeader size="panel" className="shrink-0">
        <Search className="text-fg3 size-3.5 shrink-0" />
        <input
          autoFocus={active}
          aria-label="Search workspace files"
          data-search-words=""
          placeholder="Search…"
          value={search}
          onChange={handleSearchChange}
          onKeyDown={handleSearchKeyDown}
          className="placeholder:text-fg3 text-fg1 h-full min-w-0 flex-1 bg-transparent text-xs outline-hidden"
        />
      </PanelHeader>
      {offered && (
        <div className="@container/offer flex flex-col gap-1 px-1 py-2">
          <p role="status" className="text-fg3 text-3xxs px-2">No file has this name</p>
          {offersText && (
            <ListRow variant="panel" size="sm" className="bg-bg1-hover" onClick={() => requestTextSearch(words)}>
              <TextSearch aria-hidden="true" className="text-fg2 size-3.5 shrink-0" />
              <span className="text-fg1 min-w-0 flex-1 truncate">Search text in files for “{words}”</span>
              {searchTextKeys && <span className="flex @max-[280px]/offer:hidden"><Kbd>{searchTextKeys}</Kbd></span>}
            </ListRow>
          )}
        </div>
      )}
      {words && (
        <div className={cn("min-h-0 flex-1", offered && "hidden")}>
          <WorkspaceFileTree
            ref={treeRef}
            onSearchFound={setFound}
            active={active}
            cwd={cwd}
            reloadKey={reloadKey}
            fileStatuses={fileStatuses}
            deselectAfterOpen
            onOpenFile={onOpenFile}
            onOpenInNewTab={onOpenInNewTab}
          />
        </div>
      )}
    </div>
  );
}
