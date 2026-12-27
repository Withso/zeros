// ============================================
// COMPONENT: DesignSystemView
// PURPOSE: The Design system view of the Design tab: reads the directory's
//          design-system folder and shows its overview, token scales with a
//          value per theme and a usage note, type styles, component cards
//          (README and a static preview) and files. Changes go through the
//          agent; with no folder yet it offers "Set up from this repo" and
//          shows the setup's progress section by section.
// USED IN: DesignWorkspaceColumn
// ============================================

import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft, ArrowUpRight, Bold, BookOpen, CircleAlert, ComponentsSection, ControlSizeSection, Folder, Hash,
  Image as ImageIcon, Palette, Plus, RefreshCw, Search, ShadowSection, SpacingSection, Sparkles, SquareRoundCorner,
  StickyNote, Timer, Type, X, ZIndexSection, type DesignIcon,
} from "./design-icons";

import { LocalLinkHtml } from "../agent/local-links/text";
import { renderMarkdown } from "../agent/markdown";
import { Button, IconButton, Input, ListRow, Tooltip, toast } from "../../shared/ui/primitives";
import { EmptyState, EmptyStateError } from "../../shared/ui/layout/empty-state";
import { SkeletonLine } from "../../shared/ui/primitives/skeleton";
import { cn } from "../../shared/ui/cn";
import { designSystemAddBrief, designSystemChangeBrief, designSystemSetupBrief, type DesignAgentBrief } from "./design-agent-brief";
import {
  designSystemPaths,
  designSystemTokenValue,
  type DesignSystemComponentEntry,
  type DesignSystemTokens,
  type DesignSystemTypography,
} from "./design-system-files";
import { DesignSystemTokenTable, designSystemSwatch, type DesignSystemApplyEdit } from "./design-system-token-table";

export { designSystemSwatch };
import { DesignSystemFilesView } from "./design-system-files-view";
import { DesignSystemAssetsView, designSystemAssetPaths, useSeen } from "./design-system-assets-view";
import { designSystemFileMissing, useDesignSystem, useDesignSystemComponent, useDesignSystemEdits, useDesignSystemFolderListing } from "./use-design-system";
import { useOptionalAgentSessions } from "../agent/sessions-hooks";
import type { DesignAskAgentHooks } from "./design-agent-sync";
import {
  DesignSystemSetupProgress,
  DesignSystemSetupStart,
  designSystemSetupKey,
  designSystemSetupRuns,
  designSystemSetupSteps,
  useDesignSystemSetup,
} from "./design-system-setup";
import { readWorkspaceFile, writeWorkspaceFile } from "../../platform/files";

/** The list a folder with no design system yet shows: every section empty. */
const EMPTY_TOKENS: DesignSystemTokens = { name: null, description: null, sections: [], typography: null, components: [], sourcePaths: [] };

/** A row of the section list. An empty one names a section the system has
 * nothing in yet: a muted 0, and Add asks the agent for it. */
export type DesignSystemViewSection = { id: string; label: string; count: number | null; empty: boolean };

/** Scales in the order the list shows them, after Colors and Typography. */
const SCALE_ORDER = ["spacing", "radius", "shadow", "fontWeight", "controlSize", "zIndex", "duration"] as const;
const SCALE_LABELS: Readonly<Record<(typeof SCALE_ORDER)[number], string>> = {
  spacing: "Spacing",
  radius: "Corner radius",
  shadow: "Shadows",
  fontWeight: "Font weight",
  controlSize: "Control size",
  zIndex: "Z index",
  duration: "Duration",
};
const SECTION_ICONS: Readonly<Record<string, DesignIcon>> = {
  overview: BookOpen,
  color: Palette,
  colors: Palette,
  typography: Type,
  spacing: SpacingSection,
  radius: SquareRoundCorner,
  shadow: ShadowSection,
  fontWeight: Bold,
  controlSize: ControlSizeSection,
  zIndex: ZIndexSection,
  duration: Timer,
  components: ComponentsSection,
  assets: ImageIcon,
  files: Folder,
};

/** A static preview never runs script or reaches the network. */
const PREVIEW_POLICY =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:\">";

export function designSystemPreviewDocument(preview: string, sharedCss: string | null): string {
  const css = sharedCss ? `<style>${sharedCss.replace(/<\/style/gi, "<\\/style")}</style>` : "";
  // The policy has to be the first thing in the head, so the preview's own
  // doctype moves ahead of it.
  // Link hints (dns-prefetch, preconnect) are outside the policy's reach.
  const markup = preview.replace(/<!doctype[^>]*>/gi, "").replace(/<link\b[^>]*>/gi, "");
  return `<!doctype html>${PREVIEW_POLICY}${css}${markup}`;
}

/** The preview's own height hint, `@dsCard … height=150`, bounded. */
export function designSystemPreviewHeight(preview: string): number {
  const hint = /@dsCard[^>]*?\bheight=(\d+)/.exec(preview.slice(0, 500));
  const height = hint ? Number(hint[1]) : 160;
  return Math.min(480, Math.max(80, height));
}

/** A scale's key as files write it: "shadows", "z-index" and "font_weight"
 * name the fixed rows "shadow", "zIndex" and "fontWeight". */
function designSystemScaleKey(id: string): string {
  const key = id.toLowerCase().replace(/[-_\s]/g, "");
  if (key === "radii") return "radius";
  if (key === "space") return "spacing";
  return key.endsWith("s") && key !== "radius" ? key.slice(0, -1) : key;
}

/** The list: Overview, Colors, Typography, every scale in a fixed order,
 * other scales, Components, then Files with its count. Only Files shows a
 * number (frame DS-01); the rest mark only whether they are empty. */
export function designSystemViewSections(tokens: DesignSystemTokens, fileCount: number, assetCount: number | null = 0): DesignSystemViewSection[] {
  const row = (id: string, label: string, empty: boolean): DesignSystemViewSection => ({ id, label, count: null, empty });
  const colors = tokens.sections.filter((section) => section.kind === "color");
  const values = tokens.sections.filter((section) => section.kind !== "color");
  const scale = (id: string) => values.find((section) => designSystemScaleKey(section.id) === designSystemScaleKey(id));
  const fixed = new Set(SCALE_ORDER.map((id) => scale(id)).filter(Boolean));
  return [
    { id: "overview", label: "Overview", count: null, empty: false },
    ...(colors.length ? colors.map(({ id, label, tokens: list }) => row(id, label, list.length === 0)) : [row("color", "Colors", true)]),
    // Families alone still make a typography section.
    row("typography", "Typography", !tokens.typography),
    ...SCALE_ORDER.map((id) => {
      const found = scale(id);
      return row(found?.id ?? id, found?.label ?? SCALE_LABELS[id], !found?.tokens.length);
    }),
    ...values.filter((section) => !fixed.has(section)).map(({ id, label, tokens: list }) => row(id, label, list.length === 0)),
    row("components", "Components", tokens.components.length === 0),
    // Unknown until the folder's listing lands: never "empty" for a logo that is there.
    row("assets", "Assets", assetCount === 0),
    { id: "files", label: "Files", count: fileCount, empty: false },
  ];
}

/** A blank system's name: the Design directory's, less its " - Design". */
export function designSystemBlankName(directory: string): string {
  const base = directory.replace(/\/+$/, "").split("/").pop() ?? "";
  return base.replace(/\s+-\s+Design$/i, "").trim() || "Design system";
}

/** "just now", "4m ago", "2h ago", "3d ago". */
export function designSystemReadAgo(readAt: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - readAt) / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h ago`;
  return `${Math.floor(minutes / (24 * 60))}d ago`;
}

/** The files the Files section lists. */
function designSystemFileList(tokens: DesignSystemTokens, directory: string): string[] {
  const paths = designSystemPaths(directory);
  return [
    paths.readme,
    paths.tokens,
    paths.previewCss,
    ...tokens.components.flatMap((component) => [paths.componentReadme(component.name), paths.componentPreview(component.name)]),
  ];
}

export function DesignSystemView({
  workspaceId,
  folder,
  directory,
  active,
  revision,
  onClose,
  onAskAgent,
  onOpenFile,
}: {
  workspaceId: string | null;
  folder: string | null;
  /** The Design directory, relative to the checkout. */
  directory: string | null;
  active: boolean;
  /** Changes when the directory's files change on disk. */
  revision: unknown;
  onClose: () => void;
  onAskAgent: (brief: DesignAgentBrief, hooks?: DesignAskAgentHooks) => void;
  onOpenFile?: (path: string) => void;
}) {
  const system = useDesignSystem(folder, directory, active, revision);
  const edits = useDesignSystemEdits(folder, directory, system);
  const undoRef = useRef<HTMLButtonElement>(null);
  // A deleted row takes its focus with it; Undo is the next place to be.
  useEffect(() => {
    if (edits.deleted) undoRef.current?.focus({ preventScroll: true });
  }, [edits.deleted]);
  const [sectionId, setSectionId] = useState("overview");
  const [componentName, setComponentName] = useState<string | null>(null);
  const [assetPicked, setAssetPicked] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);
  const read = system.read;
  const tokens = read.status === "ready" ? read.tokens : null;
  const setupKey = designSystemSetupKey(folder, directory);
  const setup = useDesignSystemSetup(setupKey);
  const sessions = useOptionalAgentSessions();
  // A half-written tokens.json reads as invalid for a moment; the steps keep
  // the last good read until the next one lands.
  const [lastReady, setLastReady] = useState<typeof read | null>(null);
  if (read.status === "ready" && read !== lastReady) setLastReady(read);
  const stepsFrom = read.status === "ready" ? read : read.status === "missing" ? null : lastReady;
  const setupSteps = useMemo(
    () => designSystemSetupSteps(stepsFrom?.status === "ready" ? stepsFrom.tokens : null, stepsFrom?.status === "ready" ? stepsFrom.readme : null),
    [stepsFrom],
  );
  // The run ended: read what it wrote last.
  const wasRunning = useRef(setup.running);
  useEffect(() => {
    if (wasRunning.current && !setup.running) system.reload();
    wasRunning.current = setup.running;
  }, [setup.running, system]);
  const [startingBlank, setStartingBlank] = useState(false);
  // Before the first read lands, or when it fails, the list keeps the section
  // names so Files stays in reach (DS-07).
  const unread = Boolean(directory) && !setup.running && (read.status === "loading" || read.status === "error" || read.status === "invalid");
  // A folder with no system yet keeps the list, every section empty (DS-06).
  const listTokens = tokens ?? (read.status === "missing" || (setup.running && read.status !== "loading") || unread ? EMPTY_TOKENS : null);

  const folderFiles = useDesignSystemFolderListing(
    folder,
    directory,
    revision,
    active && (read.status === "ready" || read.status === "error" || read.status === "invalid"),
  );
  const guessed = useMemo(() => (tokens && directory ? designSystemFileList(tokens, directory) : []), [directory, tokens]);
  // The repo's own listing once it lands; until then the files tokens.json
  // implies. A capped listing of a big repo can miss deep paths, so the files
  // this view just read are always in it.
  const files = useMemo(() => {
    if (!folderFiles || !directory) return guessed;
    const paths = designSystemPaths(directory);
    const known = [paths.tokens, ...(read.status === "ready" && read.readme !== null ? [paths.readme] : [])];
    return [...new Set([...folderFiles, ...known])];
  }, [directory, folderFiles, guessed, read]);
  const assetPaths = useMemo(() => (directory && folderFiles ? designSystemAssetPaths(folderFiles, designSystemPaths(directory).root) : null), [directory, folderFiles]);
  const assetCount = assetPaths ? assetPaths.length : tokens ? null : 0;
  const sections = useMemo(
    () => (listTokens ? designSystemViewSections(listTokens, tokens || folderFiles ? files.length : 0, assetCount) : []),
    [assetCount, files.length, folderFiles, listTokens, tokens],
  );
  // A section picked from the names-only list maps onto the file's own id
  // ("color" to "colors", "spacing" to "space").
  const shown = sections.find((section) => section.id === sectionId) ??
    (sectionId === "color" ? sections.find((section) => listTokens?.sections.some((candidate) => candidate.id === section.id && candidate.kind === "color")) : undefined) ??
    sections.find((section) => section.id !== "overview" && designSystemScaleKey(section.id) === designSystemScaleKey(sectionId)) ??
    sections[0] ?? null;
  const shownSection = shown?.id ?? "overview";
  const listed = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle || !listTokens) return sections;
    // A section matches by its name or by a token in it.
    return sections.filter((section) =>
      section.label.toLowerCase().includes(needle) ||
      listTokens.sections.some((candidate) => candidate.id === section.id && candidate.tokens.some((token) => token.name.toLowerCase().includes(needle))) ||
      (section.id === "typography" && (listTokens.typography?.styles ?? []).some((style) => style.name.toLowerCase().includes(needle))) ||
      (section.id === "components" && listTokens.components.some((component) => component.name.toLowerCase().includes(needle))) ||
      (section.id === "assets" && (assetPaths ?? []).some((path) => (path.split("/").at(-1) ?? "").toLowerCase().includes(needle))));
  }, [query, sections, listTokens, assetPaths]);
  const readAt = useReadTime(read.status === "ready" && !system.refreshing ? read : null);
  const now = useMinuteClock(active && readAt !== null);

  useEffect(() => {
    if (active) rootRef.current?.focus({ preventScroll: true });
  }, [active]);
  // A narrow view folds the section list to icons; searching opens it again.
  const [narrow, setNarrow] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root || typeof ResizeObserver === "undefined") return;
    setNarrow(root.getBoundingClientRect().width < DESIGN_SYSTEM_COMPACT_WIDTH);
    const observer = new ResizeObserver(([entry]) => setNarrow((entry?.contentRect.width ?? Infinity) < DESIGN_SYSTEM_COMPACT_WIDTH));
    observer.observe(root);
    return () => observer.disconnect();
  }, []);
  const compact = narrow && !searchOpen && !query;
  const navRef = useRef<HTMLElement>(null);

  const ask = (brief: DesignAgentBrief) => onAskAgent(brief);
  const setUp = (existing: boolean) => {
    if (!directory) return;
    const brief = designSystemSetupBrief(directory, existing);
    // A first setup shows its progress until the agent's turn ends.
    if (existing || !setupKey) return ask(brief);
    const run = designSystemSetupRuns.start(setupKey);
    onAskAgent(brief, {
      // Stopped or replaced before the brief went out: nothing shows this
      // chat's progress, so it does not run.
      onSent: (chatId) => {
        if (!designSystemSetupRuns.sent(setupKey, run, chatId)) void sessions?.cancel(chatId).catch(() => {});
      },
      onFailed: () => designSystemSetupRuns.end(setupKey, run),
    });
  };
  // Start blank writes a tokens.json with nothing in it yet; every section
  // then offers Add. A file that appeared meanwhile is read, never replaced.
  const startBlank = async () => {
    if (!folder || !directory || startingBlank) return;
    setStartingBlank(true);
    try {
      const target = designSystemPaths(directory).tokens;
      const existing = await readWorkspaceFile(folder, target);
      if (existing?.kind !== "text") {
        // A file that is there but unreadable is the person's: never replace it.
        if (!designSystemFileMissing(existing)) throw new Error(existing?.kind === "error" && existing.error ? existing.error : "tokens.json is already there.");
        const result = await writeWorkspaceFile(folder, target, `${JSON.stringify({ name: designSystemBlankName(directory), version: 1 }, null, 2)}\n`);
        if (result?.kind !== "success") throw new Error(result?.error ?? "The file could not be written.");
      }
      system.reload();
    } catch (error) {
      toast.error("Couldn’t start the design system", { description: error instanceof Error ? error.message : String(error) });
    } finally {
      setStartingBlank(false);
    }
  };
  const paths = directory ? designSystemPaths(directory) : null;
  const goTo = (section: string) => {
    // tokens.json shows in the file's own colour section, "color" or "colors".
    const colors = tokens?.sections.find((candidate) => candidate.kind === "color");
    setSectionId(section === "color" && colors ? colors.id : section);
    setComponentName(null);
  };

  let body: React.ReactNode;
  if (!directory || read.status === "loading") {
    body = <DesignSystemLoading />;
  } else if (setup.running) {
    body = <DesignSystemSetupProgress steps={setupSteps} active={active} onStop={setup.stop} />;
  } else if (read.status === "missing") {
    body = (
      <DesignSystemSetupStart
        directory={directory}
        active={active && Boolean(folder)}
        starting={startingBlank}
        onSetUp={() => setUp(false)}
        onStartBlank={() => void startBlank()}
      />
    );
  } else if (read.status === "invalid" || read.status === "error") {
    body = shown?.id === "files" && folderFiles ? (
      <DesignSystemFilesView files={files} root={designSystemPaths(directory).root} folder={folder} revision={revision} onOpenFile={onOpenFile} onGoTo={goTo} />
    ) : (
      <EmptyState
        icon={BookOpen}
        title="Couldn’t read the design system"
        data-design-system-read-failure={read.status}
        detail={paths ? <code className="bg-bg2 text-fg2 rounded-sm px-1.5 py-0.5 font-mono text-3xxs select-text">{paths.tokens}</code> : null}
        action={
          read.status === "error" ? (
            <Button onClick={system.reload} disabled={!active || system.refreshing}><RefreshCw aria-hidden />Try again</Button>
          ) : (
            <div className="flex items-center gap-2">
              <Button onClick={() => setUp(true)} disabled={!active}><Sparkles aria-hidden />Ask agent to fix</Button>
              {onOpenFile && paths ? <Button onClick={() => onOpenFile(paths.tokens)}><ArrowUpRight aria-hidden />Open file</Button> : null}
            </div>
          )
        }
      >
        <span role="alert">{read.status === "error" ? read.message : "tokens.json isn’t a design system file."}</span>
      </EmptyState>
    );
  } else if (tokens && shown) {
    // Assets draws its own empty state (frame DS-08).
    body = shown.empty && shown.id !== "assets" ? (
      <EmptyState
        icon={SECTION_ICONS[shown.id] ?? Hash}
        title={`No ${shown.label.toLowerCase()} yet`}
        action={<Button onClick={() => ask(designSystemAddBrief({ directory, section: shown.label }))} disabled={!active}><Sparkles aria-hidden />Ask agent to add</Button>}
      >
        The agent reads what this repo uses and asks you first.
      </EmptyState>
    ) : (
      <>
        {shown.id === "overview" || shown.id === "components" || shown.id === "assets" || shown.id === "files" || tokens.sections.some((section) => section.id === shown.id) ? null : (
          <h2 className="text-fg1 m-0 px-6 pt-5 text-sm font-medium" data-design-system-title="">{shown.label}</h2>
        )}
        <DesignSystemSectionBody
          sectionId={shownSection}
          tokens={tokens}
          files={files}
          readme={read.status === "ready" ? read.readme : null}
          directory={directory}
          folder={folder}
          revision={revision}
          componentName={componentName}
          onComponent={setComponentName}
          onOpenFile={onOpenFile}
          editable={active && Boolean(folder)}
          onEdit={edits.apply}
          onAddComponent={() => ask(designSystemAddBrief({ directory, section: "Components" }))}
          onAddAsset={() => ask(designSystemAddBrief({ directory, section: "Assets" }))}
          assets={assetPaths}
          assetPicked={assetPicked}
          onAssetPick={setAssetPicked}
          onGoTo={goTo}
        />
      </>
    );
  }

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      role="region"
      aria-label="Design system"
      data-design-system-view=""
      data-design-system-workspace={workspaceId ?? undefined}
      data-design-system-status={read.status}
      className="bg-bg1 absolute inset-0 z-2 flex min-h-0 min-w-0 outline-none"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented) return;
        event.preventDefault();
        if (query) {
          setQuery("");
          setSearchOpen(false);
        } else if (shownSection === "assets" && assetPicked && assetPaths?.includes(assetPicked)) setAssetPicked(null);
        else if (componentName) setComponentName(null);
        else onClose();
      }}
    >
      {listTokens && directory ? (
        <nav
          ref={navRef}
          aria-label="Design system sections"
          data-design-system-compact={compact ? "" : undefined}
          onBlur={(event) => {
            // Folds again once focus leaves the list with nothing searched.
            if (!query && !navRef.current?.contains(event.relatedTarget as Node | null)) setSearchOpen(false);
          }}
          className={cn("border-border1 flex shrink-0 flex-col border-r", compact ? "w-11" : "w-44")}
        >
          {compact ? (
            <div className="flex shrink-0 justify-center px-2 pt-2 pb-1">
              <Tooltip label="Search" side="right">
                <IconButton label="Search the design system" size="compact" data-design-system-search-open="" onClick={() => setSearchOpen(true)}>
                  <Search aria-hidden />
                </IconButton>
              </Tooltip>
            </div>
          ) : (
          <div className="relative shrink-0 px-2 pt-2 pb-1">
            <Search className="text-fg3 pointer-events-none absolute top-1/2 left-4 size-3.5 -translate-y-1/4" aria-hidden />
            <Input
              aria-label="Search the design system"
              placeholder="Search"
              value={query}
              data-design-system-search=""
              className="h-7 pl-7 text-xs"
              autoFocus={narrow && searchOpen}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && listed[0]) {
                  event.preventDefault();
                  setSectionId(listed[0].id);
                  setComponentName(null);
                  return;
                }
                if (event.key !== "Escape") return;
                if (!query) {
                  // A narrow list opened for search folds back before Escape leaves the view.
                  if (!narrow || !searchOpen) return;
                  event.preventDefault();
                  setSearchOpen(false);
                  rootRef.current?.focus({ preventScroll: true });
                  return;
                }
                // The first Escape clears the search; the next leaves the view.
                event.preventDefault();
                setQuery("");
              }}
            />
          </div>
          )}
          <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
            {listed.map((section, index) => (
              <React.Fragment key={section.id}>
                {section.id === "files" && index > 0 ? <div aria-hidden className="border-border1 mx-1 my-1.5 border-t" /> : null}
                <DesignSystemSectionRow
                  section={section}
                  selected={section.id === shownSection}
                  active={active}
                  plain={unread}
                  compact={compact}
                  onOpen={() => {
                    setSectionId(section.id);
                    setComponentName(null);
                    if (!query) setSearchOpen(false);
                  }}
                  onAdd={() => ask(designSystemAddBrief({ directory, section: section.label }))}
                />
              </React.Fragment>
            ))}
            {listed.length === 0 ? <p className="text-fg3 m-0 px-2 py-1.5 text-xs">No matches</p> : null}
          </div>
          <div
            className={cn("border-border1 flex h-9 shrink-0 items-center gap-1 border-t", compact ? "justify-center" : "pr-1 pl-3")}
            data-design-system-foot=""
          >
            <span className={cn("text-fg3 min-w-0 flex-1 truncate text-xs", compact && "sr-only")}>
              {setup.running
                ? `Setting up, ${setupSteps.filter((step) => step.state === "done").length} of ${setupSteps.length}`
                : read.status === "missing" ? "Not set up"
                : read.status === "loading" || system.refreshing ? "Reading…"
                : read.status === "error" || read.status === "invalid" ? "Not read"
                : readAt !== null ? `Read ${designSystemReadAgo(readAt, now)}` : ""}
            </span>
            {/* Announce the read, not the clock ticking. */}
            <span className="sr-only" aria-live="polite">{system.refreshing ? "Reading the design system" : ""}</span>
            <Tooltip label="Update from this repo" side="top">
              <IconButton
                label="Update from this repo"
                size="compact"
                disabled={!active || setup.running || read.status === "loading"}
                onClick={() => setUp(read.status !== "missing")}
              >
                <RefreshCw aria-hidden />
              </IconButton>
            </Tooltip>
          </div>
        </nav>
      ) : null}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {edits.error ? (
          <div role="alert" data-design-system-edit-error="" className="border-border1 text-red-text flex h-9 shrink-0 items-center gap-2 border-b pr-1 pl-4 text-xs">
            <CircleAlert className="size-3.5 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1 truncate">{edits.error}</span>
            <IconButton label="Dismiss" size="compact" onClick={edits.dismiss}><X aria-hidden /></IconButton>
          </div>
        ) : null}
        {edits.deleted ? (
          <div role="status" data-design-system-undo="" className="border-border1 text-fg2 flex h-9 shrink-0 items-center gap-2 border-b pr-1 pl-4 text-xs">
            <span className="min-w-0 flex-1 truncate">Deleted <span className="text-fg1 font-mono text-3xxs">{edits.deleted.name}</span></span>
            <Button ref={undoRef} variant="ghost" disabled={!active} onClick={edits.undo}>Undo</Button>
            <IconButton label="Dismiss" size="compact" onClick={edits.dismissDeleted}><X aria-hidden /></IconButton>
          </div>
        ) : null}
        <div className={cn("isolate min-h-0 flex-1 overflow-y-auto", shownSection !== "files" && shownSection !== "assets" && "pb-12")} aria-busy={system.refreshing || undefined}>{body}</div>
        {tokens && directory && shown ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-4 z-1 flex justify-center">
            <Button
              variant="secondary"
              disabled={!active}
              data-design-system-change=""
              className="pointer-events-auto rounded-full shadow-[var(--shadow-dropdown)]"
              onClick={() => ask(shown.empty
                ? designSystemAddBrief({ directory, section: shown.label })
                : designSystemChangeBrief({ directory, section: componentName ? "Components" : shown.id === "overview" ? "Overview" : shown.label, item: componentName ?? undefined }))}
            >
              <Sparkles aria-hidden />Ask agent
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** When the shown read last settled: a new read object is a new read. */
function useReadTime(read: object | null): number | null {
  const [state, setState] = useState<{ read: object | null; at: number | null }>({ read: null, at: null });
  if (read && read !== state.read) setState({ read, at: Date.now() });
  return state.at;
}

/** The time, a minute at a time, while the view is open. */
function useMinuteClock(enabled: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [enabled]);
  return now;
}

/** Under this the section list shows icons only (DS-07, a 1100px window). */
const DESIGN_SYSTEM_COMPACT_WIDTH = 560;

/** The first read: a table card in the shape of the rows it becomes. */
function DesignSystemLoading() {
  return (
    <div
      aria-busy="true"
      aria-label="Loading design system"
      data-design-system-loading=""
      className="border-border1 bg-bg1 m-4 max-w-5xl overflow-hidden rounded-lg border"
    >
      <div className="border-border1 flex h-14 items-center border-b px-4"><SkeletonLine className="w-28" /></div>
      <div className="border-border1 flex h-8 items-center gap-4 border-b px-4">
        <SkeletonLine className="w-12" /><SkeletonLine className="w-10" /><SkeletonLine className="w-10" />
      </div>
      {LOADING_ROWS.map((width, index) => (
        <div key={index} className="border-border1 flex h-10 items-center gap-4 border-b px-4 last:border-b-0">
          <SkeletonLine className={width} /><SkeletonLine className="w-24" /><SkeletonLine className="w-24" />
        </div>
      ))}
    </div>
  );
}
const LOADING_ROWS = ["w-16", "w-24", "w-20", "w-14", "w-24", "w-16", "w-20", "w-12"];

function DesignSystemSectionRow({ section, selected, active, plain = false, compact = false, onOpen, onAdd }: {
  section: DesignSystemViewSection;
  selected: boolean;
  active: boolean;
  /** Nothing has been read: names, the Files count once listed, no Add. */
  plain?: boolean;
  /** Icon only, the name in a tooltip. */
  compact?: boolean;
  onOpen: () => void;
  onAdd: () => void;
}) {
  const Icon = SECTION_ICONS[section.id] ?? Hash;
  // One structure in every mode, so the focused row survives the list
  // folding or the first read landing.
  const quiet = section.empty && !plain;
  return (
    <div className="group/ds-row relative">
      <Tooltip label={section.label} side="right" disabled={!compact}>
        <ListRow
          variant="panel"
          data-design-system-section={section.id}
          data-design-system-section-empty={quiet ? "" : undefined}
          aria-label={compact ? section.label : undefined}
          aria-current={selected ? "page" : undefined}
          aria-pressed={selected}
          className={cn(compact && "justify-center", quiet && !selected && "text-fg3")}
          onClick={onOpen}
        >
          <Icon className={cn("size-3.5 shrink-0", selected ? "text-fg1" : "text-fg3")} aria-hidden />
          {compact ? null : <span className="min-w-0 flex-1 truncate">{section.label}</span>}
          {compact ? null : quiet ? (
            <span className="text-fg3 shrink-0 text-xs tabular-nums group-focus-within/ds-row:invisible group-hover/ds-row:invisible">0</span>
          ) : section.count !== null && (section.count > 0 || !plain) ? (
            <span className="text-fg3 shrink-0 text-xs tabular-nums">{section.count}</span>
          ) : null}
        </ListRow>
      </Tooltip>
      {quiet && !compact ? (
        <Tooltip label={`Add ${section.label.toLowerCase()}`} side="right">
          <IconButton
            label={`Add ${section.label.toLowerCase()}`}
            size="compact"
            disabled={!active}
            className="absolute top-1/2 right-1 -translate-y-1/2 opacity-0 group-focus-within/ds-row:opacity-100 group-hover/ds-row:opacity-100"
            onClick={onAdd}
          >
            <Plus aria-hidden />
          </IconButton>
        </Tooltip>
      ) : null}
    </div>
  );
}

function DesignSystemSectionBody({
  sectionId,
  tokens,
  files,
  readme,
  directory,
  folder,
  revision,
  componentName,
  onComponent,
  onOpenFile,
  editable,
  onEdit,
  onAddComponent,
  onAddAsset,
  assets,
  assetPicked,
  onAssetPick,
  onGoTo,
}: {
  sectionId: string;
  tokens: DesignSystemTokens;
  files: readonly string[];
  readme: string | null;
  directory: string;
  folder: string | null;
  revision: unknown;
  componentName: string | null;
  onComponent: (name: string | null) => void;
  onOpenFile?: (path: string) => void;
  editable: boolean;
  onEdit: DesignSystemApplyEdit;
  onAddComponent: () => void;
  onAddAsset: () => void;
  /** null until the folder's listing lands. */
  assets: readonly string[] | null;
  assetPicked: string | null;
  onAssetPick: (path: string | null) => void;
  onGoTo: (section: string) => void;
}) {
  if (sectionId === "overview")
    return <DesignSystemOverview tokens={tokens} readme={readme} base={designSystemPaths(directory).root} onOpenFile={onOpenFile} />;
  if (sectionId === "typography" && tokens.typography) return <DesignSystemTypographyView typography={tokens.typography} />;
  if (sectionId === "components") {
    const entry = componentName ? tokens.components.find((component) => component.name === componentName) : null;
    return entry ? (
      <DesignSystemComponentDetail
        entry={entry}
        folder={folder}
        directory={directory}
        revision={revision}
        onBack={() => onComponent(null)}
        onOpenFile={onOpenFile}
      />
    ) : (
      <section aria-label="Components" className="flex max-w-5xl flex-col gap-3 p-4" data-design-system-components="">
        <header className="flex h-10 items-center gap-2 px-1">
          <h2 className="text-fg1 m-0 text-base font-medium" data-design-system-title="">Components</h2>
          <span className="text-fg3 text-xs tabular-nums" data-design-system-count="">{tokens.components.length}</span>
          <span className="flex-1" />
          <Button variant="secondary" disabled={!editable} onClick={onAddComponent}><Plus aria-hidden />Add</Button>
        </header>
        {tokens.components.map((component) => (
          <DesignSystemComponentCard
            key={component.name}
            entry={component}
            folder={folder}
            directory={directory}
            revision={revision}
            active={editable}
            onOpen={() => onComponent(component.name)}
            onOpenFile={onOpenFile}
          />
        ))}
      </section>
    );
  }
  if (sectionId === "assets")
    return <DesignSystemAssetsView assets={assets} picked={assetPicked} onPick={onAssetPick} folder={folder} root={designSystemPaths(directory).root} revision={revision} editable={editable} onOpenFile={onOpenFile} onAdd={onAddAsset} />;
  if (sectionId === "files")
    return <DesignSystemFilesView files={files} root={designSystemPaths(directory).root} folder={folder} revision={revision} onOpenFile={onOpenFile} onGoTo={onGoTo} />;
  const section = tokens.sections.find((candidate) => candidate.id === sectionId);
  return section ? <DesignSystemTokenTable key={section.id} section={section} editable={editable} onEdit={onEdit} /> : null;
}

/** A README's relative link as a checkout path, or null when it is not one. */
export function designSystemLinkPath(base: string, href: string): string | null {
  const target = href.split(/[?#]/, 1)[0];
  if (!target || target.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(target)) return null;
  const parts: string[] = base.split("/").filter(Boolean);
  for (const part of decodeURIComponentSafe(target).split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  return parts.join("/") || null;
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** README text as the chat renders documents: the scope attribute applies the
 * document styles. `html` comes from renderMarkdown, which sanitises it with
 * DOMPurify and drops images. */
function DesignSystemMarkdown({ html, base, onOpenFile }: { html: string; base: string; onOpenFile?: (path: string) => void }) {
  return (
    <div
      data-zeros-root=""
      onClick={(event) => {
        const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[data-local-link]") : null;
        if (!link) return;
        // A file link opens in Files; it never loads in a window.
        event.preventDefault();
        const path = designSystemLinkPath(base, link.getAttribute("href") ?? "");
        if (path) onOpenFile?.(path);
      }}
    >
      <LocalLinkHtml className="zeros-agent-md zeros-agent-md--document text-reading select-text" html={html} />
    </div>
  );
}

/** Up to 30 colours for the Overview's swatch grid, first theme first. */
export function designSystemOverviewSwatches(tokens: DesignSystemTokens): string[] {
  const swatches: string[] = [];
  for (const section of tokens.sections) {
    if (section.kind !== "color") continue;
    for (const token of section.tokens) {
      const { value } = designSystemTokenValue(token, section.themes[0]?.id ?? null, section.themes);
      const swatch = designSystemSwatch(value);
      if (swatch && !swatches.includes(swatch)) swatches.push(swatch);
      if (swatches.length >= 30) return swatches;
    }
  }
  return swatches;
}

/** The system's README in one card, under its name and colours. */
function DesignSystemOverview({
  tokens,
  readme,
  base,
  onOpenFile,
}: {
  tokens: DesignSystemTokens;
  readme: string | null;
  base: string;
  onOpenFile?: (path: string) => void;
}) {
  const html = useMemo(() => (readme ? renderMarkdown(readme, { images: false }) : ""), [readme]);
  const swatches = useMemo(() => designSystemOverviewSwatches(tokens), [tokens]);
  return (
    <div className="p-4">
      <article data-design-system-overview="" className="border-border1 bg-bg1 max-w-4xl overflow-hidden rounded-lg border">
        <header className="border-border1 flex min-h-48 items-stretch border-b">
          <div className="flex min-w-0 flex-1 flex-col justify-center gap-2 px-6 py-8">
            <h2 className="text-fg1 m-0 truncate text-lg font-semibold">{tokens.name ?? "Design system"}</h2>
            <p className="text-fg2 m-0 max-w-sm text-xs" data-design-system-summary="">
              {tokens.description ?? "Read from this repo."}
            </p>
          </div>
          {swatches.length ? (
            <div aria-hidden className="bg-bg2 border-border1 grid shrink-0 grid-cols-5 border-l content-center gap-3 px-6 py-6">
              {swatches.map((swatch) => (
                <span key={swatch} className="border-border2 size-3.5 rounded-full border" style={{ background: swatch }} />
              ))}
            </div>
          ) : null}
        </header>
        {html ? (
          <div className="px-6 py-5">
            <DesignSystemMarkdown html={html} base={base} onOpenFile={onOpenFile} />
          </div>
        ) : null}
      </article>
    </div>
  );
}

function DesignSystemTypographyView({ typography }: { typography: DesignSystemTypography }) {
  const supports = (property: string, value: string | null) =>
    value && !/url\(|var\(/i.test(value) && typeof CSS !== "undefined" && CSS.supports(property, value) ? value : undefined;
  return (
    <div className="flex flex-col p-6 pt-4">
      {typography.styles.map((style, index) => {
        const family = style.family && Object.hasOwn(typography.families, style.family) ? typography.families[style.family] : style.family;
        return (
          <div key={index} data-design-system-type={style.name} className="border-border1 flex items-baseline gap-4 border-b py-3">
            <div className="flex w-44 shrink-0 flex-col">
              <span className="text-fg1 font-mono text-3xxs leading-4">{style.name}</span>
              <span className="text-fg3 text-3xxs leading-4">
                {[style.group, style.fontSize, style.fontWeight].filter(Boolean).join(" · ")}
              </span>
            </div>
            <span
              className="text-fg1 min-w-0 flex-1 truncate"
              style={{
                fontFamily: supports("font-family", family),
                // Samples stay readable whatever size the file names.
                fontSize: supports("font-size", style.fontSize) && `min(${style.fontSize}, 4rem)`,
                fontWeight: supports("font-weight", style.fontWeight),
                lineHeight: supports("line-height", style.lineHeight),
              }}
            >
              {style.sample ?? style.name}
            </span>
            <span className="text-fg2 w-72 shrink-0 text-3xxs leading-4">{style.usage ?? ""}</span>
          </div>
        );
      })}
    </div>
  );
}

/** A README's opening: what comes before its second heading, without the
 * title that repeats the component's name. */
export function designSystemReadmeExcerpt(readme: string): string {
  let text = readme.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  // Front matter is metadata, not prose.
  text = text.replace(/^---\n[\s\S]*?\n---\n/, "");
  const lines = text.split("\n");
  // Headings: ATX (#..###) or setext (a line under === or ---), never inside a fence.
  const sections: string[][] = [[]];
  let fenced = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (/^\s{0,3}(```|~~~)/.test(line)) fenced = !fenced;
    const atx = !fenced && /^\s{0,3}#{1,3}\s/.test(line);
    const setext = !fenced && line.trim() !== "" && /^\s{0,3}(=+|-+)\s*$/.test(lines[index + 1] ?? "");
    if (atx || setext) {
      sections.push([]);
      if (setext) index++;
      continue;
    }
    sections.at(-1)!.push(line);
  }
  // The text before the first heading, else the first section that has any.
  const body = sections.map((section) => section.join("\n").trim()).find(Boolean) ?? "";
  return body.slice(0, 1200);
}

/** A source path inside the checkout, or null for one that leaves it. */
export function designSystemCheckoutPath(path: string): string | null {
  const clean = path.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!clean || clean.startsWith("/") || /^[A-Za-z]:/.test(clean) || clean.split("/").includes("..")) return null;
  return clean;
}


/** One component in the list: name, kind and source, its preview, and the
 * opening of its README. The name opens the full card. */
function DesignSystemComponentCard({
  entry,
  folder,
  directory,
  revision,
  active,
  onOpen,
  onOpenFile,
}: {
  entry: DesignSystemComponentEntry;
  folder: string | null;
  directory: string;
  revision: unknown;
  active: boolean;
  onOpen: () => void;
  onOpenFile?: (path: string) => void;
}) {
  const cardRef = useRef<HTMLElement>(null);
  const seen = useSeen(cardRef);
  // A card reads its files once it nears the screen, and only while the view is active.
  const files = useDesignSystemComponent(folder, directory, entry.name, revision, active && seen);
  const source = entry.source && designSystemCheckoutPath(entry.source);
  const excerpt = useMemo(() => (files?.readme ? renderMarkdown(designSystemReadmeExcerpt(files.readme), { images: false }) : ""), [files?.readme]);
  const readmePath = designSystemPaths(directory).componentReadme(entry.name);
  return (
    <article
      ref={cardRef}
      aria-label={entry.name}
      data-design-system-component={entry.name}
      className="border-border1 bg-bg1 overflow-hidden rounded-lg border"
    >
      <header className="border-border1 flex h-10 items-center gap-2 border-b pr-1.5 pl-2">
        <Button variant="ghost" className="text-fg1 max-w-60 min-w-0 shrink-0" onClick={onOpen} data-design-system-component-open="">
          <span className="truncate">{entry.name}</span>
        </Button>
        {entry.kind ? <span className="text-fg3 max-w-32 shrink-0 truncate text-xs" data-design-system-component-kind="">{entry.kind}</span> : null}
        {entry.source ? <span className="text-fg3 min-w-0 truncate font-mono text-3xxs">{entry.source}</span> : null}
        <span className="flex-1" />
        {onOpenFile ? (
          <>
            <Tooltip label="Open README" side="top">
              <IconButton label={`Open the README of ${entry.name}`} size="compact" disabled={!files?.readme} className={files?.readme ? "text-yellow-text" : undefined} onClick={() => onOpenFile(readmePath)}>
                <StickyNote aria-hidden />
              </IconButton>
            </Tooltip>
            {source ? (
              <Tooltip label="Open source" side="top">
                <IconButton label={`Open the source of ${entry.name}`} size="compact" onClick={() => onOpenFile(source)}>
                  <ArrowUpRight aria-hidden />
                </IconButton>
              </Tooltip>
            ) : null}
          </>
        ) : null}
      </header>
      {!files ? (
        <div aria-busy="true" aria-label={`Loading ${entry.name}`} className="flex flex-col gap-2 p-4">
          <SkeletonLine className="w-64" />
          <SkeletonLine className="w-40" />
        </div>
      ) : (
        <>
          {files.preview ? (
            <iframe
              title={`${entry.name} preview`}
              data-design-system-card-preview=""
              sandbox=""
              referrerPolicy="no-referrer"
              // A picture, not controls: keyboard and screen readers skip it.
              {...{ inert: "" }}
              aria-hidden="true"
              className="border-border1 bg-bg1 pointer-events-none block w-full border-b"
              style={{ height: designSystemPreviewHeight(files.preview) }}
              srcDoc={designSystemPreviewDocument(files.preview, files.css)}
            />
          ) : null}
          {excerpt ? (
            <div className="px-4 py-3">
              <DesignSystemMarkdown html={excerpt} base={`${designSystemPaths(directory).root}/components/${entry.name}`} onOpenFile={onOpenFile} />
            </div>
          ) : files.error ? (
            <div className="px-4 py-3"><EmptyStateError>{files.error}</EmptyStateError></div>
          ) : !files.preview && !files.readme ? (
            <p className="text-fg3 m-0 px-4 py-3 text-xs">No README or preview yet.</p>
          ) : null}
        </>
      )}
    </article>
  );
}

function DesignSystemComponentDetail({
  entry,
  folder,
  directory,
  revision,
  onBack,
  onOpenFile,
}: {
  entry: DesignSystemComponentEntry;
  folder: string | null;
  directory: string;
  revision: unknown;
  onBack: () => void;
  onOpenFile?: (path: string) => void;
}) {
  const files = useDesignSystemComponent(folder, directory, entry.name, revision);
  const html = useMemo(() => (files?.readme ? renderMarkdown(files.readme, { images: false }) : ""), [files?.readme]);
  return (
    <div className="flex max-w-4xl flex-col gap-4 p-6 pt-4" data-design-system-component-detail={entry.name}>
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="compact" onClick={onBack}><ArrowLeft aria-hidden />Components</Button>
        {entry.source ? <span className="text-fg3 min-w-0 truncate font-mono text-3xxs leading-4">{entry.source}</span> : null}
      </div>
      {!files ? (
        <div aria-busy="true" aria-label={`Loading ${entry.name}`} className="flex flex-col gap-3">
          <SkeletonLine className="w-48" />
          <SkeletonLine className="w-80" />
        </div>
      ) : (
        <>
          {files.preview ? (
            <iframe
              title={`${entry.name} preview`}
              data-design-system-preview=""
              sandbox=""
              referrerPolicy="no-referrer"
              {...{ inert: "" }}
              aria-hidden="true"
              // A static picture: a click inside could follow a link out of the policy.
              className="border-border1 bg-bg1 pointer-events-none w-full rounded-lg border"
              style={{ height: designSystemPreviewHeight(files.preview) }}
              srcDoc={designSystemPreviewDocument(files.preview, files.css)}
            />
          ) : null}
          {html ? (
            <DesignSystemMarkdown
              html={html}
              base={`${designSystemPaths(directory).root}/components/${entry.name}`}
              onOpenFile={onOpenFile}
            />
          ) : files.error ? (
            <EmptyStateError>{files.error}</EmptyStateError>
          ) : !files.preview ? (
            <p className="text-fg2 m-0 text-xs">No README or preview for this component yet.</p>
          ) : null}
        </>
      )}
    </div>
  );
}

