import { EmptyState } from "@/renderer/shared/ui/layout/empty-state";
import React, {
  createContext,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { CircleAlert, Info } from "lucide-react";
import { Button } from "../../shared/ui/primitives/button";
import { cn } from "../../shared/ui/cn";
import {
  reconnectWorkbenchWorkspace,
  registerWorkbenchFrameVisibility,
  useWorkbenchAvailability,
} from "../../state/workbench-availability";
import {
  describeWorkbenchFailure,
  describeCloudNotReady,
  describeWorkbenchEmptyState,
  WORKBENCH_STATUS_ADAPTERS,
  workbenchSourcesFor,
  workbenchStatusKey,
  workbenchTabUsesWorkspaceRuntime,
  type WorkbenchStatusSources,
  type WorkbenchSource,
  type WorkbenchStatus,
  type WorkbenchNotice,
} from "./tab-status-model";
import type { WorkbenchTab, WorkbenchTabType } from "./tab-model";
import { ActivityScope } from "../../shared/ui/loading/activity-scope";
import { ZerosSpinner } from "../../shared/ui/loading/zeros-spinner";
import { WorkspaceLinkFolder } from "../../platform/workspace-link-origin";
import { isCloudWorkspace } from "../../platform/bridge/cloud-workspace-key";
import { useCloudWake } from "../../state/use-cloud-wake";
import { CloudWakeTab } from "../cloud-wake";
import { useRemoteComputerOffline, useRemoteOfflineLine } from "../../features/remote-hosts/remote-computer-expired";
import { CHANGES_OFFLINE, FILE_OFFLINE, FILES_OFFLINE, PANEL_OFFLINE } from "../../features/remote-hosts/remote-chat-words";
import {
  BrowserFrameStatusCard,
  BrowserNoticeHostContext,
} from "../../features/browser/browser-frame-notices";

interface TabStatusContext {
  sources: WorkbenchStatusSources;
  toolbar: HTMLDivElement | null;
  active: boolean;
  connected: boolean;
  type: WorkbenchTabType;
}
const StatusContext = createContext<TabStatusContext | null>(null);
export function useWorkbenchTabActive(): boolean {
  return useContext(StatusContext)?.active ?? true;
}
export function useWorkbenchStatusManaged(): boolean {
  return useContext(StatusContext) !== null;
}

function WorkbenchEmptyStateContent({
  type,
  message,
}: {
  type: WorkbenchTabType;
  message?: string;
}) {
  const adapter = WORKBENCH_STATUS_ADAPTERS[type];
  return (
    <EmptyState icon={adapter.icon} data-workbench-empty="">
      {message ?? adapter.empty.retryable}
    </EmptyState>
  );
}

export function WorkbenchEmptyState(props: {
  type: WorkbenchTabType;
  message?: string;
}) {
  // A managed frame owns the only fallback, including portal-owned Setup.
  // Raw child failures must not insert an icon during the silent retry or
  // displace retained content; the frame centres persistent fallbacks itself.
  return useWorkbenchStatusManaged() ? null : <WorkbenchEmptyStateContent {...props} />;
}

export function WorkbenchTabBanner({
  status,
  active,
  busy,
  retry,
  type,
  singleFile = false,
  noticeAction,
}: {
  status: WorkbenchStatus | null;
  active: boolean;
  busy: boolean;
  retry: () => void;
  type: WorkbenchTabType;
  singleFile?: boolean;
  noticeAction?: WorkbenchNotice["action"];
}) {
  // Keep this element (and its live region) mounted through recovery, retry,
  // and tone changes. Only message text mutations trigger announcements.
  // One 32px row on the panel's own background, like the Diff viewer's
  // message rows: the 16px icon alone carries the tone.
  const Icon = status?.tone === "neutral" ? Info : CircleAlert;
  return (
    <div
      data-workbench-banner=""
      data-tone={status?.tone}
      hidden={!status}
      className={cn(
        "border-border1 text-fg2 flex h-8 shrink-0 items-center gap-2 border-b pr-1.5 pl-3 text-xs leading-4.5",
        !status && "hidden",
      )}
    >
      {status?.tone === "pending" ? (
        <ZerosSpinner size={16} label="Loading" />
      ) : (
        <Icon
          aria-hidden
          className={cn(
            "size-4 shrink-0",
            status?.tone === "error" ? "text-red-text" : "text-fg3",
          )}
        />
      )}
      <span
        role="status"
        aria-live={active ? "polite" : "off"}
        aria-atomic="true"
        className="min-w-0 flex-1"
      >
        <span
          className="block truncate"
          title={
            status
              ? `${status.message}${status.diagnostic ? `\n${status.diagnostic}` : ""}`
              : undefined
          }
        >
          {status?.message}
        </span>
      </span>
      {status?.action === "Retry" && status.command && (
        <Button
          variant="ghost"
          size="compact"
          className="shrink-0 font-normal"
          disabled={busy || !active}
          aria-busy={busy || undefined}
          aria-label={`Retry loading ${type === "files" && singleFile ? "this file" : WORKBENCH_STATUS_ADAPTERS[type].noun}`}
          onClick={retry}
        >
          {busy ? "Retrying…" : "Retry"}
        </Button>
      )}
      {(status?.action || noticeAction) && (
        <Button
          variant="ghost"
          size="compact"
          className="shrink-0 font-normal"
          disabled={busy || !active}
          aria-busy={busy || undefined}
          aria-label={
            noticeAction?.label ?? (status?.action === "Retry"
              ? `Retry loading ${type === "files" && singleFile ? "this file" : WORKBENCH_STATUS_ADAPTERS[type].noun}`
              : "Open workspace Setup")
          }
          onClick={noticeAction ? () => { void noticeAction.run(); } : retry}
        >
          {busy ? noticeAction?.busyLabel ?? "Retrying…" : noticeAction?.label ?? status?.action}
        </Button>
      )}
    </div>
  );
}

/** Every tab body, including retained Design/terminal decks, enters this
 * frame. Toolbars portal into its first row; persistent status owns row two. */
export function WorkbenchTabFrame({
  tab,
  folder,
  active,
  statusTarget,
  terminalWorkbench,
  children,
}: {
  tab: WorkbenchTab;
  folder: string;
  active: boolean;
  statusTarget?: string;
  terminalWorkbench?: boolean;
  children: React.ReactNode;
}) {
  const key = workbenchStatusKey(folder, tab, statusTarget);
  const cloud = isCloudWorkspace(folder);
  const sources = useMemo(() => workbenchSourcesFor(key, folder), [key, folder]);
  const snapshot = useSyncExternalStore(
    sources.subscribe,
    sources.snapshot,
    sources.snapshot,
  );
  const {
    status: workspaceStatus,
    availability,
    visible,
  } = useWorkbenchAvailability(folder, active);
  const usesRuntime = workbenchTabUsesWorkspaceRuntime(tab);
  const offline = useRemoteComputerOffline(usesRuntime ? folder : null), offlineLine = useRemoteOfflineLine(usesRuntime ? folder : null);
  const availabilityStatus = usesRuntime ? workspaceStatus : null;
  useLayoutEffect(() => {
    if (visible && !cloud) return registerWorkbenchFrameVisibility(folder);
  }, [cloud, folder, visible]);
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  // A tab that doesn't use the runtime reports and retries its own reads
  // whatever the connection does.
  const connected = !usesRuntime || availability.connection === "connected";
  const context = useMemo(
    () => ({ sources, toolbar, active: visible, connected, type: tab.type }),
    [sources, toolbar, visible, connected, tab.type],
  );
  const nextStatus =
    (cloud ? null : availabilityStatus) ??
    (connected && snapshot.failure
      ? describeWorkbenchFailure(tab.type, snapshot.failure, !!tab.filePath)
      : null);
  const lastStatus = useRef<{ key: string; status: WorkbenchStatus | null }>({
    key,
    status: null,
  });
  const status =
    nextStatus ??
    ((snapshot.busy ||
      (snapshot.pending && lastStatus.current.status?.tone === "error")) &&
    lastStatus.current.key === key
      ? lastStatus.current.status
      : null);
  lastStatus.current = { key, status };
  const notice = !status && !availabilityStatus && connected ? snapshot.notice : null;
  // Cloud lifecycle/connection status belongs to workspace details and the
  // existing connection toast. Keep a cold tab's quiet fallback, without
  // directing users to a Retry button that this frame no longer displays.
  const emptyStatus = status ?? (availabilityStatus && { ...availabilityStatus, action: undefined });
  // Another computer is offline: what was read stays, and a tab with nothing to show says so in its one line.
  const blocked = (emptyStatus !== null || offline) && !snapshot.hasContent;
  const wake = useCloudWake(cloud && visible && blocked && !status ? folder : null);
  // A Browser tab has no top banner: its status is one of its bottom cards,
  // and a tab with nothing to show says it in the page area instead.
  const browser = tab.type === "browser";
  const shownStatus =
    status ?? (notice ? { tone: notice.tone, message: notice.message } : null);
  const retry = useCallback(() => {
    if (!visible) return;
    void sources.retry(
      !connected || availabilityStatus?.action === "Retry"
        ? () => reconnectWorkbenchWorkspace(folder)
        : undefined,
    );
  }, [
    visible,
    connected,
    availabilityStatus?.action,
    folder,
    sources,
  ]);
  return (
    <StatusContext.Provider value={context}>
      <ActivityScope.Provider value={folder && !isCloudWorkspace(folder) ? visible : undefined}>
      <div
        data-workbench-frame={tab.type}
        data-workspace-use="tab"
        data-terminal-workbench={terminalWorkbench ? "" : undefined}
        data-workbench-key={key}
        className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
      >
        <div ref={setToolbar} data-workbench-toolbar="" className="shrink-0" />
        {!browser && <WorkbenchTabBanner
          status={status ?? (notice ? { tone: notice.tone, message: notice.message } : null)}
          active={visible}
          busy={snapshot.busy || notice?.action?.busy === true}
          noticeAction={
            status?.command
              ? { ...status.command, busyLabel: status.command.label, busy: false }
              : notice?.action
          }
          retry={retry}
          type={tab.type}
          singleFile={!!tab.filePath}
        />}
        <BrowserNoticeHostContext.Provider value={browser ? { scope: folder, tabId: tab.id } : null}>
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <div
            className={cn(
              "flex h-full min-h-0 min-w-0 flex-1 flex-col",
              blocked && "invisible",
            )}
            {...(blocked ? { inert: "", "aria-hidden": true } : {})}
          >
            <WorkspaceLinkFolder.Provider value={folder}>{children}</WorkspaceLinkFolder.Provider>
          </div>
          {browser && (
            <BrowserFrameStatusCard
              scope={folder}
              tab={tab}
              status={shownStatus}
              blocked={blocked}
              visible={visible}
              busy={snapshot.busy || notice?.action?.busy === true}
              action={
                status?.command
                  ? { label: status.command.label, run: status.command.run }
                  : notice?.action
                    ? { label: notice.action.label, run: () => void notice.action?.run() }
                    : status?.action === "Retry"
                      ? { label: "Try again", run: retry }
                      : null
              }
            />
          )}
          {/* A quiet cloud fallback has no status to show as a card. */}
          {blocked && (!browser || !shownStatus) && (
            <div className="absolute inset-0 flex min-h-0 flex-col">
              {wake ? <CloudWakeTab icon={WORKBENCH_STATUS_ADAPTERS[tab.type].icon} folder={folder} state={wake} /> : <WorkbenchEmptyStateContent
                type={tab.type}
                message={offline
                  ? offlineLine(tab.type === "files" ? tab.filePath ? FILE_OFFLINE : FILES_OFFLINE : tab.type === "changes" ? CHANGES_OFFLINE : PANEL_OFFLINE)
                  : cloud && !status
                  ? describeCloudNotReady(tab.type, !!tab.filePath)
                  : describeWorkbenchEmptyState(
                    tab.type,
                    emptyStatus,
                    !!tab.filePath,
                  )}
              />}
            </div>
          )}
        </div>
        </BrowserNoticeHostContext.Provider>
      </div>
      </ActivityScope.Provider>
    </StatusContext.Provider>
  );
}

export function WorkbenchTabToolbar({
  children,
}: {
  children: React.ReactNode;
}) {
  const context = useContext(StatusContext);
  return context ? (
    context.toolbar && context.active ? (
      createPortal(children, context.toolbar)
    ) : null
  ) : (
    <>{children}</>
  );
}

/** A retained child view shares its tab's store and toolbar slot, but cannot
 * publish an old target's errors or toolbar while hidden. */
export function WorkbenchTabStatusScope({
  active,
  children,
}: {
  active: boolean;
  children: React.ReactNode;
}) {
  const context = useContext(StatusContext);
  const value = useMemo(
    () => (context ? { ...context, active: context.active && active } : null),
    [context, active],
  );
  return value ? (
    <StatusContext.Provider value={value}>{children}</StatusContext.Provider>
  ) : (
    <>{children}</>
  );
}

/** Portal children inherit their React owner, not the destination's context.
 * Give retained terminal/setup sources the same store as either placement's
 * frame without moving xterm nodes or mounting a second banner. */
export function WorkbenchTabStatusProvider({
  tab,
  folder,
  active,
  children,
}: {
  tab: WorkbenchTab;
  folder: string;
  active: boolean;
  children: React.ReactNode;
}) {
  const key = workbenchStatusKey(folder, tab);
  const sources = useMemo(() => workbenchSourcesFor(key, folder), [key, folder]);
  const { availability, visible } = useWorkbenchAvailability(folder, active);
  const connected = availability.connection === "connected";
  const value = useMemo(
    () => ({ sources, toolbar: null, active: visible, connected, type: tab.type }),
    [sources, visible, connected, tab.type],
  );
  return (
    <StatusContext.Provider value={value}>{children}</StatusContext.Provider>
  );
}

/** Publish persistent read failures or optional neutral notices. Action errors
 * keep their existing toasts. Provide an awaitable retry when possible. */
export function useWorkbenchStatusSource(
  source: WorkbenchSource,
  owner?: string,
): boolean {
  const context = useContext(StatusContext);
  const id = useId() + (owner ?? "");
  const retry = useMemo(
    () => ({
      owner: context?.sources,
      id,
      current: undefined as WorkbenchSource["retry"],
    }),
    [context?.sources, id],
  );
  retry.current = source.retry;
  const retrySource = useCallback((request?: { explicit: boolean }) => retry.current?.(request), [retry]);
  const { error, pending, primary, hasContent, active, notice } = source;
  const canRetry = !!source.retry;
  useLayoutEffect(() => {
    if (!context) return;
    context.sources.update(id, {
      error,
      pending,
      active: context.active && active !== false,
      primary,
      hasContent,
      retry: canRetry ? retrySource : undefined,
      retryKey: owner ?? id,
      notice,
      retryAvailable: context.connected,
    });
  }, [context, id, owner, error, pending, primary, hasContent, retrySource, active, canRetry, notice]);
  useLayoutEffect(
    () => () => context?.sources.remove(id),
    [context?.sources, id],
  );
  return context !== null;
}
