import { useMemo, useRef, useState } from "react";
import {
  ArchiveRestore,
  ArrowDown,
  ArrowUp,
  Cloud,
  Command,
  Component,
  Copy,
  CornerDownLeft,
  Diamond,
  Download,
  File,
  Folder,
  Frame,
  GitCompareArrows,
  GitPullRequest,
  Globe,
  Home,
  Image,
  Keyboard,
  LayoutList,
  MessageCircle,
  Monitor,
  Moon,
  PanelLeft,
  PanelRight,
  Play,
  Plus,
  Server,
  Settings,
  Sparkles,
  Spline,
  SquareArrowOutUpRight,
  Sun,
  Terminal,
  Type,
  type LucideIcon,
} from "lucide-react";
import {
  PaletteCommand,
  PaletteCategoryButton,
  PaletteDialog,
} from "../shared/ui/primitives/palette-dialog";
import { Button, Kbd } from "../shared/ui/primitives";
import {
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "../shared/ui/primitives/command";
import { cn } from "../shared/ui/cn";
import { ArchiveIcon } from "../shared/ui/archive-icon";
import { CustomizeIcon } from "../shared/ui/customize-icon";
import { MatchedText } from "../shared/ui/matched-text";
import { labelMatchIndexes } from "../shared/lib/name-match";
import { OpenAppIcon } from "../features/agent/open-app-icon";
import { formatCompactAge } from "../features/agent/format-age";
import {
  REPOSITORY_ICON_CHIP_CLS,
  RepositoryIcon,
} from "../features/repositories/repository-icon";
import {
  normalizeWorkspacePathQuery,
  workspacePathMatch,
} from "@zeros/protocol/workspace-paths";
import { StaticPrMarks } from "./sidebar-workspace-row-meta";
import {
  PALETTE_CATEGORIES,
  selectPaletteEntries,
  type PaletteCategory,
  type PaletteEntry,
  type PaletteIcon,
  type PaletteWorkspaceFilter,
  type PaletteWorkspaceMeta,
} from "./command-palette-model";
import { resolveNavigationShortcut } from "../shared/lib/navigation-shortcuts";

const ICONS: Record<PaletteIcon, LucideIcon | typeof CustomizeIcon | null> = {
  workspace: Folder,
  section: LayoutList,
  cloud: Cloud,
  remote: Server,
  chat: MessageCircle,
  file: File,
  home: Home,
  plus: Plus,
  folder: Folder,
  settings: Settings,
  keyboard: Keyboard,
  feedback: MessageCircle,
  sidebar: PanelLeft,
  workbench: PanelRight,
  terminal: Terminal,
  browser: Globe,
  changes: GitCompareArrows,
  review: GitPullRequest,
  copy: Copy,
  customize: CustomizeIcon,
  sun: Sun,
  moon: Moon,
  system: Monitor,
  archive: ArchiveIcon,
  unarchive: ArchiveRestore,
  run: Play,
  open: SquareArrowOutUpRight,
  update: Download,
  news: Sparkles,
  frame: Frame,
  text: Type,
  image: Image,
  shape: Spline,
  component: Component,
  instance: Diamond,
  page: File,
  // The words of a Design command say it already.
  command: null,
};

/** The letters each row's search matched: path letters for files (as in the
 * @ menu), label letters for everything else. */
function entryMatches(entry: PaletteEntry, query: string): ReadonlySet<number> {
  if (!query.trim()) return new Set();
  if (entry.target.type === "file")
    return new Set(
      workspacePathMatch(normalizeWorkspacePathQuery(query), {
        path: entry.target.path,
        kind: "file",
      }) ?? [],
    );
  // A message match was found in its text, so its chat's name marks only whole words.
  return labelMatchIndexes(query, entry.label, entry.wordsOnly || entry.matched);
}

function EntryIcon({ entry }: { entry: PaletteEntry }) {
  if (entry.target.type === "open-in")
    return (
      <span className="inline-flex size-4 shrink-0 items-center justify-center">
        <OpenAppIcon app={entry.target.app} />
      </span>
    );
  if (entry.workspace?.project)
    return (
      <RepositoryIcon
        project={entry.workspace.project}
        name={entry.workspace.projectName}
        className={REPOSITORY_ICON_CHIP_CLS}
      />
    );
  const Icon = ICONS[entry.icon];
  return Icon && <Icon className="text-fg2 size-4 shrink-0" />;
}

/** Number · branch · project · placement · state. The project drops first
 * when the palette is narrow. */
function WorkspaceDetail({ meta }: { meta: PaletteWorkspaceMeta }) {
  const lead = [meta.number, meta.branch].filter(Boolean).join(" · ");
  const tail = [meta.placement, meta.state].filter(Boolean).join(" · ");
  return (
    <span className="text-fg2 max-w-[45%] truncate text-xs">
      {lead && `${lead} · `}
      <span className="@max-[520px]/palette:hidden">{meta.projectName} · </span>
      {tail}
    </span>
  );
}

export interface CommandPaletteProps {
  entries: PaletteEntry[];
  query: string;
  onQueryChange: (query: string) => void;
  category: PaletteCategory;
  onCategoryChange: (category: PaletteCategory) => void;
  workspaceFilter: PaletteWorkspaceFilter;
  onWorkspaceFilterChange: (filter: PaletteWorkspaceFilter) => void;
  loading?: boolean;
  notice?: string;
  /** The search didn't reach every chat on other computers. */
  chatsElsewhere?: boolean;
  /** Some frames of the Design tab aren't loaded, so their layers can't be found. */
  layersUnread?: boolean;
  onRetry?: () => void;
  onDismiss: () => void;
  /** False rejects a row whose owner or availability changed before the click. */
  onSelect: (entry: PaletteEntry) => boolean;
  /** ⌘Enter on a row with a secondary action (Unarchive on an archived workspace). */
  onSecondarySelect?: (entry: PaletteEntry) => boolean;
  onIntent?: (entry: PaletteEntry) => void;
}

const SECONDARY_LABEL: Record<NonNullable<PaletteEntry["secondary"]>, string> = {
  unarchive: "Unarchive",
};

/** Mounted only for an open session: query, selection and focus are ephemeral. */
export function CommandPalette({
  entries,
  query,
  onQueryChange,
  category,
  onCategoryChange,
  workspaceFilter,
  onWorkspaceFilterChange,
  loading,
  notice,
  chatsElsewhere = false,
  layersUnread = false,
  onRetry,
  onDismiss,
  onSelect,
  onSecondarySelect,
  onIntent,
}: CommandPaletteProps) {
  const searchRef = useRef<HTMLInputElement>(null);
  const [selection, setSelection] = useState("");
  const priorFocus = useRef(document.activeElement);
  const restoreFocus = useRef(true);
  const rows = useMemo(
    () => selectPaletteEntries(entries, category, query),
    [entries, category, query],
  );
  const selected = rows.some((row) => row.id === selection)
    ? selection
    : (rows[0]?.id ?? "");
  const selectedEntry = rows.find((row) => row.id === selected);
  const secondary =
    onSecondarySelect && selectedEntry?.secondary ? selectedEntry : null;
  const groups = useMemo(() => {
    const result = new Map<string, PaletteEntry[]>();
    for (const row of rows) {
      const group = result.get(row.group) ?? [];
      group.push(row);
      result.set(row.group, group);
    }
    return [...result];
  }, [rows]);
  const categories = PALETTE_CATEGORIES.filter(({ id }) => id !== "design" || entries.some((entry) => entry.category === "design"));
  const changeCategory = (next: PaletteCategory) => {
    setSelection("");
    onCategoryChange(next);
  };

  return (
    <PaletteDialog
      open
      onOpenChange={(open) => {
        if (!open) onDismiss();
      }}
      title="Command palette"
      description="Find workspaces, chats, files, actions, and settings. Use arrow keys to navigate and Enter to open."
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        if (
          restoreFocus.current &&
          priorFocus.current instanceof HTMLElement &&
          priorFocus.current.isConnected
        ) {
          priorFocus.current.focus({ preventScroll: true });
        }
      }}
    >
      <PaletteCommand
        shouldFilter={false}
        loop
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            (event.metaKey || event.ctrlKey) &&
            !event.shiftKey &&
            !event.altKey &&
            !event.nativeEvent.isComposing
          ) {
            if (!secondary) return;
            event.preventDefault();
            event.stopPropagation();
            if (onSecondarySelect?.(secondary)) {
              restoreFocus.current = false;
              onDismiss();
            }
            return;
          }
          // App shortcuts stand down inside dialogs, so ⌘N and ⇧⌘N would be
          // swallowed here. Run the palette's own Create action instead.
          const kind = resolveNavigationShortcut(event.nativeEvent)?.kind;
          if (kind !== "create-workspace" && kind !== "create-workspace-from-source") return;
          const create = entries.find(
            (entry) => entry.target.type === "action" && entry.target.action === kind,
          );
          if (!create) return;
          event.preventDefault();
          event.stopPropagation();
          if (onSelect(create)) {
            restoreFocus.current = false;
            onDismiss();
          }
        }}
        value={selected}
        onValueChange={(value) => {
          setSelection(value);
          const entry = rows.find((row) => row.id === value);
          if (entry) onIntent?.(entry);
        }}
      >
        <CommandInput
          ref={searchRef}
          autoFocus
          showSearchIcon={false}
          value={query}
          onValueChange={(value) => {
            setSelection("");
            onQueryChange(value);
          }}
          aria-label="Search commands"
          placeholder={
            PALETTE_CATEGORIES.find((tab) => tab.id === category)?.placeholder
          }
          className="h-12 text-sm"
          onKeyDown={(event) => {
            // Empty search lets Left/Right browse categories; text keeps normal caret navigation.
            if (
              query ||
              event.altKey ||
              event.metaKey ||
              event.ctrlKey ||
              event.shiftKey ||
              event.nativeEvent.isComposing
            )
              return;
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            const index = categories.findIndex(
              (tab) => tab.id === category,
            );
            const next =
              (index +
                (event.key === "ArrowRight" ? 1 : -1) +
                categories.length) %
              categories.length;
            changeCategory(categories[next].id);
          }}
        />
        <div
          aria-label="Command categories"
          onKeyDown={(event) => {
            if (event.key === "Enter") event.stopPropagation();
          }}
          className="flex shrink-0 flex-wrap items-center gap-1 px-2 py-2"
        >
          {categories.map((tab) => (
            <PaletteCategoryButton
              key={tab.id}
              searchRef={searchRef}
              variant="ghost"
              aria-pressed={category === tab.id}
              onClick={() => changeCategory(tab.id)}
              className={cn(
                "h-7 rounded-full px-2.5 text-xs hover:bg-[var(--selected-glass)]",
                category === tab.id
                  ? "text-fg1 bg-[var(--selected-glass)]"
                  : "text-fg2",
              )}
            >
              {tab.label}
            </PaletteCategoryButton>
          ))}
        </div>
        {category === "workspaces" && (
          <div
            aria-label="Workspace status"
            onKeyDown={(event) => {
              if (event.key === "Enter") event.stopPropagation();
            }}
            className="flex shrink-0 items-center gap-1 px-3 pb-2"
          >
            {(["active", "archived", "all"] as const).map((filter) => (
              <PaletteCategoryButton
                key={filter}
                searchRef={searchRef}
                variant="ghost"
                aria-pressed={workspaceFilter === filter}
                className={cn(
                  "h-6 px-2 text-xs",
                  workspaceFilter === filter
                    ? "text-fg1 bg-[var(--selected-glass)]"
                    : "text-fg2",
                )}
                onClick={() => {
                  setSelection("");
                  onWorkspaceFilterChange(filter);
                }}
              >
                {filter === "all"
                  ? "All workspaces"
                  : filter === "active"
                    ? "Active"
                    : "Archived"}
              </PaletteCategoryButton>
            ))}
          </div>
        )}
        <CommandList
          aria-label="Command results"
          className="@container/palette max-h-none min-h-0 flex-1 px-1 pb-1"
        >
          {notice && (
            <div
              role="status"
              onKeyDown={(event) => {
                if (event.key === "Enter") event.stopPropagation();
              }}
              className="text-fg2 flex items-center gap-2 px-3 py-2 text-xs"
            >
              <span>{notice}</span>
              {onRetry && (
                <Button variant="ghost" onClick={onRetry}>
                  Retry
                </Button>
              )}
            </div>
          )}
          {rows.length === 0 && !notice && (
            <div
              role="status"
              className="text-fg2 px-4 py-8 text-center text-sm"
            >
              {loading
                ? "Loading results…"
                : query.trim()
                  ? `No results found.${layersUnread ? " Layers of frames that aren’t loaded aren’t searched." : ""}${chatsElsewhere ? " Some chats on other computers weren’t searched." : ""}`
                  : "No results available."}
            </div>
          )}
          {groups.map(([group, items]) => (
            <CommandGroup key={group} heading={group}>
              {items.map((entry) => {
                const matches = entryMatches(entry, query);
                const hintFrom =
                  entry.target.type === "file" && entry.detail
                    ? entry.detail.length + 1
                    : 0;
                return (
                  <CommandItem
                    key={entry.id}
                    value={entry.id}
                    aria-keyshortcuts={
                      onSecondarySelect && entry.secondary ? "Meta+Enter" : undefined
                    }
                    onPointerEnter={() => onIntent?.(entry)}
                    onFocus={() => onIntent?.(entry)}
                    onSelect={() => {
                      if (onSelect(entry)) {
                        restoreFocus.current = false;
                        onDismiss();
                      }
                    }}
                    className="min-h-9 gap-2.5 rounded-md px-2.5 py-2 data-[selected=true]:bg-[var(--selected-glass)]"
                  >
                    <EntryIcon entry={entry} />
                    <span className="text-fg1 min-w-0 flex-1 truncate text-sm">
                      <MatchedText
                        text={entry.label}
                        from={hintFrom}
                        matches={matches}
                      />
                    </span>
                    {entry.workspace ? (
                      <WorkspaceDetail meta={entry.workspace} />
                    ) : (
                      entry.detail && (
                        <span className="text-fg2 max-w-[40%] truncate text-xs">
                          {entry.target.type === "file" ? (
                            <MatchedText text={entry.detail} matches={matches} />
                          ) : (
                            entry.detail
                          )}
                        </span>
                      )
                    )}
                    {entry.workspace && (
                      <StaticPrMarks pulls={entry.workspace.pulls} />
                    )}
                    {entry.workspace && entry.timestamp ? (
                      <time
                        dateTime={new Date(entry.timestamp).toISOString()}
                        title={new Date(entry.timestamp).toLocaleString()}
                        className="text-fg3 text-3xxs w-7 shrink-0 text-right tabular-nums"
                      >
                        {formatCompactAge(entry.timestamp)}
                      </time>
                    ) : null}
                    {entry.shortcut && (
                      <Kbd className="shrink-0 border-transparent bg-[var(--selected-glass)]">
                        {entry.shortcut}
                      </Kbd>
                    )}
                  </CommandItem>
                );
              })}
            </CommandGroup>
          ))}
        </CommandList>
        <div
          aria-hidden="true"
          className="border-fg1/15 text-3xxs text-fg2 flex h-8 shrink-0 items-center justify-end gap-3 border-t px-3"
        >
          <span className="flex items-center gap-1">
            <ArrowUp className="size-3" />
            <ArrowDown className="size-3" />
            Navigate
          </span>
          <span className="flex items-center gap-1">
            <CornerDownLeft className="size-3" />
            Open
          </span>
          {secondary?.secondary && (
            <span className="flex items-center gap-1">
              <span className="flex items-center">
                <Command className="size-3" />
                <CornerDownLeft className="size-3" />
              </span>
              {SECONDARY_LABEL[secondary.secondary]}
            </span>
          )}
          <span>esc Close</span>
        </div>
      </PaletteCommand>
    </PaletteDialog>
  );
}
