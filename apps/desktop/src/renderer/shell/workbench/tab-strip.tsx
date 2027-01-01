import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { warmDesignWorkspaceSnapshot } from "../../features/design-workspace/state/design-workspace-cache";
import { warmSimulatorTab } from "../../features/simulators/simulator-tab";
// ──────────────────────────────────────────────────────────
// Workbench Tab Strip — inline tab strip for Workbench's header band
// ──────────────────────────────────────────────────────────
//
// The tab strip is rendered INSIDE Workbench's own borderless 40px header
// band. Any separator belongs to the active surface's second-row chrome.
//
// Layout: [Files] [Design] [Changes] [Review] [...File/Browser tabs] [+]
// - The fixed tabs are the leading FIXED Files home and the pinned Design,
//   Changes and Review homes. They are text only and never close; the Files
//   home always reads Files, with no file name, glyph or Git status letter,
//   whatever it shows. Extra File and Browser tabs are all closable, including
//   blanks. The Changes pill carries the live All Changes count (committed +
//   uncommitted net diff).
// - The ✕ on an extra File or Browser tab removes the whole tab. A Browser
//   page with unsaved changes is asked first, in its own tab.
// - Other tab pills: icon + truncated title + absolute-positioned close button
//   (no width-on-hover layout shift) + fade gradient mask. Blank tabs keep the
//   explicit Open file / Browser labels.
// - Sticky strip (use-sticky-tab-strip.tsx): when the tabs overflow, only the
//   lane scrolls — the "+" stays fixed after it — and the ACTIVE pill pins to
//   whichever lane edge it reaches, so the selection can never scroll out of
//   view. Hover fills follow `data-hovered` (the hook's re-hit-testing), not
//   native :hover.

import React from "react";
import { closeWorkbenchTerminal } from "./open-terminal";
import {
  useTerminalTabIndicators,
  terminalTabIconName,
  type TerminalTabIndicator,
} from "../terminal/terminal-tab-indicators";
import { RunStream } from "../../shared/ui/loading";
import { SweepText } from "../../shared/ui/loading/sweep-text";
import { CloudTerminalIndicator } from "../terminal/cloud-terminal-indicator";
import { cn } from "../../shared/ui/cn";
import { DynamicIcon } from "../../shared/ui/icon-registry";
import { Check, CircleStop, MousePointer2, X } from "lucide-react";
import { Tooltip } from "../../shared/ui/primitives";
import { FileTypeIcon } from "../../features/agent/composer-editor/file-type-icon";
import { useWorkspaceDispatch } from "../../state/store";
import {
  useWorkspaceStore,
  workbenchScopeKey,
} from "../../state/workspace-store";
import {
  TAB_TYPE_META,
  isFixedWorkbenchTab,
  workbenchTabIconPath,
  workbenchTabStripLabel,
  type WorkbenchTab,
} from "./tab-model";
import {
  WORKBENCH_TAB_PILL_ACTIVE_CLS,
  WORKBENCH_TAB_PILL_BASE_CLS,
  WORKBENCH_TAB_PILL_INACTIVE_CLS,
} from "./tab-chrome";
import {
  STICKY_TAB_NAV_CLS,
  STICKY_TAB_ROW_CLS,
  STICKY_TAB_VIEWPORT_CLS,
  StickyTabStripFades,
  useStickyTabStrip,
} from "../use-sticky-tab-strip";
import { useWorkspaceChangeCount } from "./tabs/changes-tab";
import { freshWorkspaceChangesSwitchTarget } from "./fresh-workspace";
import { useGitRefreshKey } from "../use-git-refresh-key";
import { WorkbenchNewTabMenu } from "./new-tab-menu";
import {
  browserSessionIsAgentActive,
  dismissBrowserSession,
  useConversationBrowserActivity,
} from "../../features/browser/browser-session-activity-store";
import { useAgentSessions } from "../../features/agent/sessions-hooks";
import { closeSideChat } from "../../features/agent/side-chat";
import { FileItemContextMenu } from "./file-item-menu";
import { SessionContextMenu } from "../conversation/session-context-menu";
import { leaveSimulatorAnnotation } from "../../features/simulators/simulator-annotation-actions";
import { isElectron, nativeInvoke } from "../../platform/runtime";
import { closeBrowserFrame } from "../../features/browser/browser-frame-leave";
import { pagesOfAnotherComputer } from "../../platform/cloud-workspace-access";
import { browserFrameName } from "../../features/browser/browser-frame-name";
import {
  forgetBrowserTabFavicon,
  useBrowserTabFavicon,
} from "../../features/browser/browser-tab-favicon-store";
import { useBrowserTabLoading } from "../../features/browser/browser-tab-loading-store";
import {
  browserSessionAwaitingApproval,
  browserTabPillMark,
  useBrowserAgentDone,
} from "./browser-tab-pill";
import { IconButton } from "@/renderer/shared/ui/primitives/icon-button";
import { useActiveWorkspace } from "../../state/use-active-workspace";
import { isLocalMainWorkspace } from "../../state/local-main-workspace";
import { useWorkspaceReviewStatus } from "../../features/code-review/use-workspace-review-status";
import { statusForGeneration } from "../git-status-reads";
import { fileStatusesForFolder } from "./tabs/file-status";
import { TabFileMarks } from "./tab-file-marks";
import type { FileChangeStatus } from "../../platform/git";
import { markWorkbenchEditorClosing, useWorkbenchDirtyEditorIds } from "./tabs/code-editor/editor-state";

interface WorkbenchTabStripProps {
  /** The persisted workbench home + open-File tab list — see Workbench. */
  tabs: WorkbenchTab[];
  /** The validated active tab id from the same composition. */
  activeId: string | null;
  onReselect?: (tab: WorkbenchTab) => void;
  /** The workspace the tabs belong to — a switch restarts the strip's scroll
   *  at the leading edge instead of leaking the previous workspace's offset. */
  folderKey: string;
  /** Git target identity: opaque row id for a worktree, local repo root for the
   * rowless primary checkout. Only opaque ids arrive from cross-device events. */
  workspaceId: string | null;
}

export function WorkbenchTabStrip({
  tabs,
  activeId,
  onReselect,
  folderKey,
  workspaceId,
}: WorkbenchTabStripProps) {
  const dispatch = useWorkspaceDispatch();
  const scope = useWorkspaceStore(workbenchScopeKey);
  const terminalIndicators = useTerminalTabIndicators(folderKey);
  // The Changes pill's live All Changes net count — the same exact comparison
  // (and refresh bus) the default Changes list reads, so the two always agree.
  const refreshKey = useGitRefreshKey(folderKey, workspaceId);
  const changeCount = useWorkspaceChangeCount(refreshKey);
  React.useEffect(() => {
    const id = freshWorkspaceChangesSwitchTarget({ scope, tabs, activeId, changeCount });
    if (id) dispatch({ type: "ACTIVATE_WORKBENCH_TAB", id, scope });
  }, [scope, tabs, activeId, changeCount, dispatch]);
  const dirtyEditors = useWorkbenchDirtyEditorIds();
  const { workspace } = useActiveWorkspace();
  const gitRoot = workspace && isLocalMainWorkspace(workspace) ? workspace.repoRoot : workspace?.path;
  const gitStatus = useWorkspaceReviewStatus({ cwd: folderKey, workspaceId, active: tabs.some(tab => tab.type === "files" && !tab.fixed && !!tab.filePath && !tab.skillSource), refreshKey, read: statusForGeneration });
  const fileStatuses = React.useMemo(() => fileStatusesForFolder(gitStatus.data, folderKey, gitRoot), [gitStatus.data, folderKey, gitRoot]);

  const stripSessions = useAgentSessions();
  const strip = useStickyTabStrip({
    activeKey: activeId,
    resetKey: folderKey,
    tabCount: tabs.length,
    tabAttr: "data-workbench-tab",
  });

  const handleClose = (
    e: React.MouseEvent,
    tab: WorkbenchTab,
    browserSessionId?: string,
  ) => {
    e.stopPropagation();
    if (tab.type === "chat") {
      if (!tab.chatId) {
        dispatch({ type: "REMOVE_WORKBENCH_TAB", id: tab.id });
        return;
      }
      closeSideChat(dispatch, stripSessions, tab.id, tab.chatId);
      return;
    }
    if (tab.type === "terminal" && tab.terminalId) {
      closeWorkbenchTerminal(folderKey, tab.id, tab.terminalId, scope);
      return;
    }
    if (
      tab.type === "changes" ||
      tab.type === "review" ||
      tab.type === "agents" ||
      tab.type === "design"
    )
      return;
    if (tab.type === "browser") {
      const frameName = browserFrameName(tab.id, scope);
      // An agent's page closes with its session; a person's page may have
      // unsaved changes and is asked first.
      if (!browserSessionId && !tab.browserConversationId && tab.url && isElectron()) {
        closeBrowserFrame(
          frameName,
          () => {
            forgetBrowserTabFavicon(frameName);
            dispatch({ type: "REMOVE_WORKBENCH_TAB", id: tab.id, scope });
          },
          () => dispatch({ type: "ACTIVATE_WORKBENCH_TAB", id: tab.id, scope }),
          pagesOfAnotherComputer(scope),
        );
        return;
      }
      forgetBrowserTabFavicon(frameName);
      if (browserSessionId) {
        dismissBrowserSession(browserSessionId);
        void nativeInvoke("browser_session_close", {
          browserSessionId,
        }).catch(() => undefined);
      }
    }
    if (tab.type === "simulator") {
      // Marks drawn on the device's screen are asked about first.
      leaveSimulatorAnnotation(tab.id, () =>
        dispatch({ type: "REMOVE_WORKBENCH_TAB", id: tab.id, scope }),
      );
      return;
    }
    if (tab.type === "files") markWorkbenchEditorClosing(tab.id);
    dispatch({ type: "REMOVE_WORKBENCH_TAB", id: tab.id });
  };

  const handleActivate = (tab: WorkbenchTab) => {
    if (tab.id === activeId) onReselect?.(tab);
    else dispatch({ type: "ACTIVATE_WORKBENCH_TAB", id: tab.id });
  };

  return (
    <div className="flex h-full min-w-0 items-center pl-1">
      <div className={STICKY_TAB_VIEWPORT_CLS}>
        <div
          ref={strip.navRef}
          className={STICKY_TAB_NAV_CLS}
          role="tablist"
          aria-label="Workspace panels"
          {...strip.navProps}
        >
          <div className={STICKY_TAB_ROW_CLS}>
            {tabs.map((tab) => (
              <TabPill
                key={tab.id}
                tab={tab}
                folderKey={folderKey}
                scope={scope}
                active={tab.id === activeId}
                canClose={
                  tab.type === "terminal" ||
                  tab.type === "browser" ||
                  tab.type === "chat" ||
                  // Closing leaves the device running; idle shutdown stops
                  // one Zeros booted.
                  tab.type === "simulator" ||
                  // The fixed Files home never closes: it reads Files whatever
                  // it shows, so a ✕ there would only clear its file.
                  (tab.type === "files" && !tab.fixed)
                }
                badge={tab.type === "changes" ? changeCount : 0}
                fileStatus={tab.type === "files" && !tab.fixed && tab.filePath && !tab.skillSource ? fileStatuses.get(tab.filePath) : undefined}
                dirty={tab.type === "files" && dirtyEditors.has(tab.id)}
                terminalIndicator={
                  tab.terminalId
                    ? terminalIndicators[tab.terminalId]
                    : undefined
                }
                onIntent={() => {
                  if (tab.type === "design" && workspaceId && !isCloudWorkspace(folderKey)) warmDesignWorkspaceSnapshot(workspaceId);
                  if (tab.type === "simulator") void warmSimulatorTab(scope).catch(() => {});
                }}
                onActivate={() => handleActivate(tab)}
                onClose={(e, browserSessionId) =>
                  handleClose(e, tab, browserSessionId)
                }
                registerRef={(node) => strip.registerTab(tab.id, node)}
              />
            ))}
          </div>
        </div>
        <StickyTabStripFades fades={strip.fadeRefs} />
      </div>
      {/* The "+" sits OUTSIDE the scroll lane: it hugs the last tab while
          they fit, then stays put while only the tabs scroll. */}
      <div className="flex h-full shrink-0 items-center">
        <WorkbenchNewTabMenu
          key={scope}
          terminalFolder={folderKey}
          scope={scope}
        />
      </div>
      <div className="min-w-0 flex-1 self-stretch" aria-hidden="true" data-tauri-drag-region />
    </div>
  );
}

// ── Tab pill ───────────────────────────────────────────────

interface TabPillProps {
  folderKey: string;
  scope: string;
  tab: WorkbenchTab;
  active: boolean;
  canClose: boolean;
  /** Count rendered after the label (the Changes pill's live change count). */
  badge: number;
  fileStatus?: FileChangeStatus;
  dirty: boolean;
  terminalIndicator?: TerminalTabIndicator;
  onIntent: () => void;
  onActivate: () => void;
  onClose: (e: React.MouseEvent, browserSessionId?: string) => void;
  /** Registers the pill with the sticky strip (pin math + reveal). */
  registerRef: (node: HTMLDivElement | null) => void;
}

function TabPill({
  tab,
  folderKey,
  scope,
  active,
  canClose,
  badge,
  fileStatus,
  dirty,
  terminalIndicator,
  onIntent,
  onActivate,
  onClose,
  registerRef,
}: TabPillProps) {
  const meta = TAB_TYPE_META[tab.type];
  const Icon = meta.icon;
  const fixedTab = isFixedWorkbenchTab(tab);
  const label = workbenchTabStripLabel(tab);
  // Every tab has an explicit label, including the blank "Open file" and
  // "Browser" states.
  const showLabel = Boolean(label);
  // A File tab wears its file's own colored type glyph (same sprite as the tree
  // and the viewer breadcrumb); everything else keeps its type's lucide glyph.
  const iconPath = workbenchTabIconPath(tab);
  const browserActivity = useConversationBrowserActivity(
    tab.type === "browser" ? tab.browserConversationId : undefined,
  );
  const ordinaryBrowserFrame =
    tab.type === "browser" && !tab.browserConversationId
      ? browserFrameName(tab.id, scope)
      : undefined;
  const ordinaryBrowserFavicon = useBrowserTabFavicon(ordinaryBrowserFrame);
  const ordinaryBrowserLoading = useBrowserTabLoading(ordinaryBrowserFrame);
  const favicon =
    tab.type === "browser"
      ? (browserActivity?.faviconDataUrl ?? ordinaryBrowserFavicon ?? undefined)
      : undefined;
  const browserWorking =
    tab.type === "browser" && browserSessionIsAgentActive(browserActivity);
  const browserAgentDone = useBrowserAgentDone(
    tab.type === "browser" ? browserActivity : null,
  );
  const browserWaiting =
    tab.type === "browser" && browserSessionAwaitingApproval(browserActivity);
  const Label = browserWorking && !browserWaiting ? SweepText : "span";
  const browserMark =
    tab.type === "browser"
      ? browserTabPillMark({
          agentWorking: browserWorking,
          agentWaiting: browserWaiting,
          loading:
            ordinaryBrowserLoading ||
            (browserActivity?.status !== "closed" &&
              browserActivity?.loading === true),
          agentDone: browserAgentDone,
        })
      : null;
  const sessions = useAgentSessions();
  const sideChat = useWorkspaceStore((state) =>
    tab.type === "chat" && tab.chatId ? state.chats.find((chat) => chat.id === tab.chatId) : undefined);
  const [stoppingBrowser, setStoppingBrowser] = React.useState(false);
  const stopAgentBrowser = React.useCallback(
    (event: React.MouseEvent) => {
      event.stopPropagation();
      const browserSessionId = browserActivity?.browserSessionId;
      const conversationId =
        tab.type === "browser" ? tab.browserConversationId : undefined;
      if (!browserSessionId || !conversationId || stoppingBrowser) return;
      setStoppingBrowser(true);
      void sessions
        .stopBrowserUse(conversationId, browserSessionId)
        .catch(() => undefined)
        .finally(() => setStoppingBrowser(false));
    },
    [browserActivity?.browserSessionId, sessions, stoppingBrowser, tab],
  );
  const pill = (
    <div
      ref={registerRef}
      role="tab"
      aria-selected={active}
      aria-label={label}
      tabIndex={0}
      onPointerEnter={onIntent}
      onFocus={onIntent}
      onPointerDown={(e) => {
        if (e.button !== 0 || !e.isPrimary || e.ctrlKey) return;
        if (e.target instanceof Element && e.target.closest("button")) return;
        onActivate();
      }}
      onClick={onActivate}
      // Middle click closes only where the ✕ is offered (not on fixed tabs, or
      // while Stop replaces it on an agent-driven browser).
      onAuxClick={(e) => {
        if (e.button !== 1 || !canClose || browserWorking) return;
        onClose(e, browserActivity?.browserSessionId);
      }}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
          e.preventDefault();
          onActivate();
        }
      }}
      data-active={active}
      data-workbench-tab="true"
      className={[
        // Chrome-style tabs: rounded pills with a small gap between them and no
        // dividers. Only the active tab carries a background; inactive tabs are
        // transparent until hover. `overflow-hidden` keeps the close-button fade
        // inside the rounded corners. group/tab drives the close + fade on hover.
        "group/tab",
        WORKBENCH_TAB_PILL_BASE_CLS,
        // Labelled tabs fit their content up to a 180px cap (then
        // truncate); icon-only (empty) pills get a tighter square footprint.
        // The chat tab's 8px sides and gap; the label caps at 180px.
        showLabel ? "max-w-[180px] gap-2 px-2" : "px-2",
        browserWorking ? "pr-7" : "",
        active
          ? WORKBENCH_TAB_PILL_ACTIVE_CLS
          : WORKBENCH_TAB_PILL_INACTIVE_CLS,
      ].join(" ")}
    >
      {tab.type === "terminal" && <CloudTerminalIndicator folder={folderKey} terminalId={tab.terminalId} />}
      {/* One 14px glyph slot, so a running terminal's stream never shifts
          the label. The fixed tabs are text only. */}
      {!fixedTab && (
        <span className="inline-flex size-3.5 shrink-0 items-center justify-center">
        {tab.type === "terminal" ? (
          terminalIndicator?.running ? (
            <RunStream
              size={12}
              className={cn("shrink-0", active ? "text-fg1" : "text-fg2")}
            />
          ) : (
            <DynamicIcon
              name={terminalTabIconName(tab.terminalId, terminalIndicator?.icon)}
              className={cn(
                "size-3.5 shrink-0",
                active ? "text-fg1" : "text-fg2",
              )}
            />
          )
        ) : browserMark === "waiting" ? (
          // The same yellow "needs you" dot as the agent's PiP and deck cards.
          <span
            role="img"
            aria-label="Waiting for approval"
            className="bg-yellow-text size-1.5 shrink-0 rounded-full"
          />
        ) : browserMark === "agent" ? (
          <MousePointer2
            className="text-accent-text size-3.5 shrink-0 fill-current"
            aria-hidden="true"
          />
        ) : browserMark === "loading" ? (
          <RunStream
            size={12}
            className={cn("shrink-0", active ? "text-fg1" : "text-fg2")}
          />
        ) : browserMark === "done" ? (
          <Check className="text-green-text size-3.5 shrink-0" aria-hidden="true" />
        ) : favicon ? (
          <img src={favicon} alt="" className="size-3.5 shrink-0 rounded-[2px]" />
        ) : iconPath ? (
          // size 14 === the size-3.5 the lucide glyphs use, so swapping the glyph
          // never shifts the pill's label.
          <FileTypeIcon name={iconPath} size={14} className="shrink-0" />
        ) : (
          <Icon className="size-3.5 shrink-0" />
        )}
        </span>
      )}
      {showLabel && (
        // The name keeps the tab colour; only the status letter is tinted.
        <Label className={cn("truncate", Label === SweepText && "zeros-browser-tab-working")}>
          {label}
          {terminalIndicator?.exited && (
            <span className="ml-1 opacity-70">(exited)</span>
          )}
        </Label>
      )}
      <TabFileMarks fileStatus={fileStatus} dirty={dirty} />
      {terminalIndicator?.dot && (
        <span
          aria-hidden
          className={cn(
            "size-1.5 shrink-0 rounded-full",
            terminalIndicator.dot === "running" && "bg-yellow-text",
            terminalIndicator.dot === "passed" && "bg-green-text",
            (terminalIndicator.dot === "failed" ||
              terminalIndicator.dot === "stopped") &&
              "bg-red-text",
          )}
        />
      )}
      {badge > 0 && (
        // Bare count — no chip bg (saves space); the pill's gap spaces it.
        // Bare-count treatment (no chip) keeps the pill compact.
        <span className="text-fg2 text-3xxs leading-4 tabular-nums">{badge}</span>
      )}
      {browserWorking ? (
        <div className="from-(--tab-fill) pointer-events-none absolute inset-y-0 right-0 flex w-9 items-center justify-end bg-gradient-to-l from-55% to-transparent pr-1.5 pl-3">
          <Tooltip label="Stop browser">
            <IconButton
              type="button"
              onClick={stopAgentBrowser}
              disabled={stoppingBrowser}
              label="Stop agent browser work"
              className="pointer-events-auto shrink-0 disabled:opacity-50"
            >
              <CircleStop className="size-3.5" aria-hidden="true" />
            </IconButton>
          </Tooltip>
        </div>
      ) : canClose ? (
        // Reveal-on-hover close overlay — the same treatment as the chat tabs
        // (conversation/chat-tabs TAB_HOVER_OVERLAY_CLS): the wrapper carries a
        // gradient fade in the pill's own fill (--tab-fill) so a long
        // title bleeds behind the ✕ instead of being clipped by a hard edge.
        // `pointer-events-none` on the wrapper keeps the gradient from
        // stealing hover from the underlying tab; the button opts back in.
        // Pure overlay (absolute) → no flex-width change on hover, no layout
        // shift. focus-within keeps it visible for keyboard users. Reveal keys
        // off the strip-driven data-hovered, not :hover (sticky-strip rule).
        <div className="from-(--tab-fill) pointer-events-none absolute inset-y-0 right-0 flex w-10 items-center justify-end bg-gradient-to-l from-50% to-transparent pr-1 pl-4 opacity-0 transition-none group-data-[hovered=true]/tab:opacity-100 focus-within:opacity-100">
          <IconButton
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onClose(e, browserActivity?.browserSessionId);
            }}
            label={`Close ${tab.title}`}
            className="pointer-events-auto shrink-0 hover:bg-transparent"
          >
            <X className="size-3.5" />
          </IconButton>
        </div>
      ) : null}
    </div>
  );
  if (tab.type === "files" && !tab.fixed && tab.filePath && !tab.skillSource && !tab.fileGroup) {
    return (
      <FileItemContextMenu key={JSON.stringify([folderKey, tab.filePath])} cwd={folderKey} path={tab.filePath} deleted={fileStatus === "deleted"}>
        {pill}
      </FileItemContextMenu>
    );
  }
  // A side chat is a session: right-click copies its transcript or link.
  return sideChat ? <SessionContextMenu chat={sideChat}>{pill}</SessionContextMenu> : pill;
}
