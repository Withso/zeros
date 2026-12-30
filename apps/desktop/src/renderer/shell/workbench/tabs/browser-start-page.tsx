import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
} from "react";
import { Eye, Globe, History, MoreHorizontal, RotateCw } from "lucide-react";

import {
  useLocalDevServers,
  type LocalDevServerRow,
  type LocalDevServerStatus,
} from "../../../features/browser/local-dev-servers";
import { offlineWords, rightWords } from "../../../features/browser/remote-page-words";
import { useRemoteServers } from "../../../features/browser/remote-servers";
import { usePageComputer } from "../../../features/browser/use-remote-page";
import { useBrowserOriginFavicon } from "../../../features/browser/browser-tab-favicon-store";
import { BrowserBottomCard, BrowserBottomCardLayer } from "../../../features/browser/browser-bottom-card";
import { useBrowserTabNoticeHost } from "../../../features/browser/browser-frame-notices";
import { useBrowserNotice } from "../../../features/browser/browser-notice-store";
import { previewUnavailable, usePagesElsewhere } from "../../../platform/cloud-workspace-access";
import { useWorkspaceStore } from "../../../state/store";
import { workbenchScopeKey } from "../../../state/workspace-store";
import { cn } from "../../../shared/ui/cn";
import { EmptyState } from "../../../shared/ui/layout/empty-state";
import {
  Button,
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  IconButton,
  Kbd,
  ListRow,
  Tooltip,
} from "../../../shared/ui/primitives";
import { SkeletonLine } from "../../../shared/ui/primitives/skeleton";
import { canonicalBrowsableHttpUrl, createBrowserTab, defaultScopeFor, type WorkbenchTab } from "../tab-model";

/** The address field drives the server list while it is empty (frame 02):
 * ↑ ↓ move the highlighted row and ↵ opens it. */
export interface BrowserStartPageNav {
  /** Moves the highlight; false when there is no row to move to. */
  move: (delta: 1 | -1) => boolean;
  /** Opens the highlighted row; false when there is none. */
  openHighlighted: () => boolean;
}

export interface BrowserStartPageProps {
  /** Workbench scope: a local folder path or a `cloud://` workspace key. */
  scope: string;
  active: boolean;
  onOpen: (url: string) => void;
  /** Filled while the server list shows, for the tab's address field. */
  navRef?: MutableRefObject<BrowserStartPageNav | null>;
  /** The empty agent tab: its own intro, and rows that open elsewhere. */
  agent?: {
    /** The chat's agent, such as "Claude Code". */
    name?: string;
    /** The tab's address field can open a page while it has none. */
    addressAvailable: boolean;
  };
}

/** The empty state of every Browser tab: the workspace's local servers. */
export function BrowserStartPage({ scope, active, onOpen, agent, navRef }: BrowserStartPageProps) {
  const elsewhere = usePagesElsewhere(scope);
  const unavailable = previewUnavailable(scope);
  return (
    <div className="bg-bg1 absolute inset-0">
      {unavailable ? (
        <StartPageColumn intro={<StartPageIntro agent={agent} />}>
          <EmptyCard
            title={unavailable}
            description="Open the workspace on your Mac to preview localhost."
          />
        </StartPageColumn>
      ) : elsewhere ? (
        <RemoteServers scope={scope} active={active} onOpen={onOpen} navRef={navRef} />
      ) : (
        <LocalServers scope={scope} active={active} onOpen={onOpen} agent={agent} navRef={navRef} />
      )}
    </div>
  );
}

/** The empty agent tab's start page. A row opens a new preview tab in the
 * same workspace: the agent's page uses its own isolated session, so the
 * person's server opens where their own cookies are. */
export function AgentBrowserStartPage({
  conversationId,
  scope,
  active,
  addressAvailable,
}: {
  conversationId: string;
  /** The tab's workbench scope; the active workspace's when omitted. */
  scope?: string;
  active: boolean;
  addressAvailable: boolean;
}) {
  const activeScope = useWorkspaceStore(workbenchScopeKey);
  const owner = scope ?? activeScope;
  const agentName = useWorkspaceStore(
    (state) => state.chats.find((chat) => chat.id === conversationId)?.agentName ?? undefined,
  );
  const onOpen = useCallback(
    (url: string) => {
      const state = useWorkspaceStore.getState();
      const current = state.workbenchByScope[owner] ?? defaultScopeFor(owner);
      const action = planServerPreviewOpen(current.tabs, url);
      if (action) state.dispatch({ ...action, scope: owner });
    },
    [owner],
  );
  return (
    <BrowserStartPage
      scope={owner}
      active={active}
      onOpen={onOpen}
      agent={{ name: agentName, addressAvailable }}
    />
  );
}

/** Reuse a preview tab already showing exactly this server; never an agent's
 * tab, whose page belongs to its conversation. */
export function planServerPreviewOpen(
  tabs: readonly WorkbenchTab[],
  url: string,
):
  | { type: "ACTIVATE_WORKBENCH_TAB"; id: string }
  | { type: "ADD_WORKBENCH_TAB"; tab: WorkbenchTab }
  | null {
  const target = canonicalBrowsableHttpUrl(url);
  if (!target) return null;
  const existing = tabs.find(
    (tab) =>
      tab.type === "browser" && !tab.browserConversationId && !tab.previewSource && tab.url === target,
  );
  if (existing) return { type: "ACTIVATE_WORKBENCH_TAB", id: existing.id };
  return { type: "ADD_WORKBENCH_TAB", tab: createBrowserTab({ url: target }) };
}

function possessive(name: string): string {
  return `${name}’s`;
}

function StartPageIntro({ agent }: { agent?: BrowserStartPageProps["agent"] }) {
  if (agent) {
    const owner = agent.name ? possessive(agent.name) : "The agent’s";
    return (
      <p className="text-fg2 m-0 text-xs leading-4.5">
        {`${owner} browser opens here when it visits a page.`}
        {agent.addressAvailable ? " Meanwhile, open a server or enter an address." : null}
      </p>
    );
  }
  return (
    <p className="text-fg2 m-0 flex items-center gap-2 text-xs leading-4.5">
      <Globe className="text-fg3 size-4 shrink-0" aria-hidden />
      <span className="min-w-0">Open a site, or pick a server running in this workspace.</span>
    </p>
  );
}

/** One top-aligned 520px column; `footer` floats over the tab body. */
function StartPageColumn({
  intro,
  children,
  footer,
  cardRoom = false,
  focus,
}: {
  intro: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  /** The tab's card stack shows a card over the column. */
  cardRoom?: boolean;
  /** Watches focus across the column and its bottom card. */
  focus?: StartPageFocusHandlers;
}) {
  return (
    <div className="contents" {...focus}>
      <div className="absolute inset-0 overflow-y-auto px-6 pt-12 pb-6">
        <div className="mx-auto flex w-full max-w-130 flex-col gap-5">
          {intro}
          {children}
          {/* Room to scroll the last row clear of the bottom card. */}
          {footer || cardRoom ? <div aria-hidden className="h-16 shrink-0" /> : null}
        </div>
      </div>
      {footer ? <BrowserBottomCardLayer>{footer}</BrowserBottomCardLayer> : null}
    </div>
  );
}

const CARD = "border-border1 bg-bg1 m-0 list-none overflow-hidden rounded-xl border p-0";

function EmptyCard({ title, description }: { title: string; description?: string }) {
  return (
    <div className={cn(CARD, "flex flex-col gap-0.5 px-3 py-3.5 text-xs leading-4.5")}>
      <p className="text-fg1 m-0">{title}</p>
      {description ? <p className="text-fg2 m-0">{description}</p> : null}
    </div>
  );
}

const STATUS: Record<LocalDevServerStatus, { label: string; dot: string }> = {
  online: { label: "Running", dot: "bg-green-text" },
  offline: { label: "Stopped", dot: "bg-red-text" },
  unknown: { label: "Unknown", dot: "bg-fg3" },
};

/** The folder a server runs in, relative to the workspace, or its process
 * when it runs at the workspace root. */
export function localRowFolder(row: LocalDevServerRow, root: string | null): string | undefined {
  const base = root && root.length > 1 ? root.replace(/\/+$/, "") : null;
  const subfolder =
    base && row.cwd?.startsWith(`${base}/`) ? row.cwd.slice(base.length + 1) : undefined;
  return subfolder || row.processName || undefined;
}

const ROW_SELECTOR = "[data-server-row]";

/** ↑/↓ (and Home/End) move between every row of both lists. From the list
 * itself (where focus stays after its rows went away) ↓ and Home enter at the
 * top, ↑ and End at the bottom. */
function moveRowFocus(event: KeyboardEvent<HTMLElement>) {
  const keys = ["ArrowDown", "ArrowUp", "Home", "End"];
  if (!keys.includes(event.key)) return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>(ROW_SELECTOR)];
  if (rows.length === 0) return;
  const fromList = document.activeElement === event.currentTarget;
  const index = rows.findIndex((row) => row === document.activeElement);
  if (index < 0 && !fromList) return;
  event.preventDefault();
  const next =
    event.key === "Home" || (fromList && event.key === "ArrowDown")
      ? 0
      : event.key === "End" || fromList
        ? rows.length - 1
        : Math.min(rows.length - 1, Math.max(0, index + (event.key === "ArrowDown" ? 1 : -1)));
  rows[next]?.focus();
}

interface StartPageFocusHandlers {
  onFocus: (event: FocusEvent<HTMLElement>) => void;
  onBlur: (event: FocusEvent<HTMLElement>) => void;
}

interface FocusedInPage {
  element: HTMLElement;
  /** Set when the element is a server row. */
  url?: string;
  index: number;
}

/** Polls rebuild the lists under the person's focus: a server that stops moves
 * to the Stopped group (a new element), one that is hidden or cleared goes
 * away, and the failure card unmounts when it closes or a check succeeds.
 * When the focused element leaves the page this way, focus moves to the same
 * server's row, else the row that took its place, else the list itself, so it
 * never falls to the document. Focus the person moved elsewhere stays there. */
function useKeepStartPageFocus(list: RefObject<HTMLElement | null>): StartPageFocusHandlers {
  const focused = useRef<FocusedInPage | null>(null);
  const onFocus = useCallback(
    (event: FocusEvent<HTMLElement>) => {
      const element = event.target as HTMLElement;
      // A menu portalled out of the page restores its own trigger's focus.
      if (!event.currentTarget.contains(element)) {
        focused.current = null;
        return;
      }
      const rows = list.current ? [...list.current.querySelectorAll<HTMLElement>(ROW_SELECTOR)] : [];
      const index = rows.indexOf(element);
      focused.current = { element, url: index >= 0 ? element.dataset.serverUrl : undefined, index: Math.max(0, index) };
    },
    [list],
  );
  const onBlur = useCallback((event: FocusEvent<HTMLElement>) => {
    const element = event.target as HTMLElement;
    // Removal can blur too; only a blur that leaves the element in place and
    // focusable means the person moved on.
    queueMicrotask(() => {
      if (focused.current?.element === element && element.isConnected && !(element as HTMLButtonElement).disabled)
        focused.current = null;
    });
  }, []);
  useLayoutEffect(() => {
    const last = focused.current;
    if (!last) return;
    const active = document.activeElement;
    if (active && active !== document.body) {
      if (active !== focused.current?.element) focused.current = null;
      return;
    }
    if (last.element.isConnected) {
      // A busy button that dropped focus gets it back once it is enabled.
      if (!(last.element as HTMLButtonElement).disabled) last.element.focus();
      return;
    }
    const root = list.current;
    if (!root) {
      focused.current = null;
      return;
    }
    const rows = [...root.querySelectorAll<HTMLElement>(ROW_SELECTOR)];
    const next =
      (last.url ? rows.find((row) => row.dataset.serverUrl === last.url) : undefined) ??
      rows[Math.min(last.index, rows.length - 1)] ??
      root;
    next.focus();
  });
  return { onFocus, onBlur };
}

function ServerRow({
  row,
  folder,
  elsewhere,
  dim,
  opensNewTab,
  highlighted,
  onOpen,
  onHighlight,
}: {
  row: Pick<LocalDevServerRow, "port" | "url" | "title" | "cwd" | "status">;
  folder: string | undefined;
  /** It runs on another computer: an icon from here would be another site's. */
  elsewhere?: boolean;
  dim?: boolean;
  opensNewTab: boolean;
  /** ↵ in the empty address field opens this row (frame 02). */
  highlighted: boolean;
  onOpen: (url: string) => void;
  onHighlight: (url: string) => void;
}) {
  const host = `localhost:${row.port}`;
  const title = row.title || host;
  const status = STATUS[row.status];
  const favicon = useBrowserOriginFavicon(elsewhere ? undefined : row.url);
  return (
    <li className="border-border1 border-t first:border-t-0">
      <ListRow
        variant="card"
        data-server-row=""
        data-server-url={row.url}
        data-highlighted={highlighted || undefined}
        className="group data-highlighted:bg-bg1-hover"
        aria-label={`Open ${title}${opensNewTab ? " in a new tab" : ""}, ${status.label}`}
        onClick={() => onOpen(row.url)}
        // Keyboard focus carries the highlight, so ↵ and the mark agree.
        onFocus={() => onHighlight(row.url)}
      >
        <span className="bg-bg2 text-fg3 flex size-5 shrink-0 items-center justify-center rounded-md">
          {favicon ? (
            <img src={favicon} alt="" className="size-3.5 rounded-sm" draggable={false} />
          ) : (
            <Globe className="size-3" aria-hidden />
          )}
        </span>
        <span className={cn("min-w-0 shrink truncate", dim ? "text-fg2" : "text-fg1")}>{title}</span>
        {/* When narrow, the host gives way before the server's name. */}
        {title !== host ? <span className="text-fg3 min-w-0 shrink-4 truncate">{host}</span> : null}
        {folder ? (
          <span className="text-fg3 min-w-0 flex-1 truncate" title={row.cwd}>
            {folder}
          </span>
        ) : (
          <span className="flex-1" />
        )}
        <span className="text-fg3 flex shrink-0 items-center gap-1.5 text-3xxs leading-4">
          <span className={cn("size-1.5 shrink-0 rounded-full", status.dot)} aria-hidden />
          {status.label}
        </span>
        <Kbd aria-hidden className="hidden group-focus-visible:inline-flex group-data-highlighted:inline-flex">
          ↵
        </Kbd>
      </ListRow>
    </li>
  );
}

function SkeletonRows({ label = "Checking for local servers" }: { label?: string }) {
  return (
    <ul className={CARD} aria-busy="true" aria-label={label}>
      {[0, 1].map((index) => (
        <li key={index} className="border-border1 flex h-11 items-center gap-2.5 border-t pr-2.5 pl-3 first:border-t-0">
          <SkeletonLine className="size-5 rounded-md" />
          <SkeletonLine className={index === 0 ? "w-28" : "w-20"} />
          <SkeletonLine className="w-18" />
        </li>
      ))}
    </ul>
  );
}

/** The highlighted row, by address so a poll that reorders rows keeps it. It
 * falls back to the first row, so ↵ opens the top server at rest. Only a tab
 * whose address field drives the list shows it. */
function useServerHighlight(
  listed: readonly { url: string }[],
  onOpen: (url: string) => void,
  navRef: BrowserStartPageProps["navRef"],
): { highlighted: string | null; highlight: (url: string) => void } {
  const [highlightUrl, setHighlightUrl] = useState<string | null>(null);
  const highlighted = navRef
    ? (listed.find((row) => row.url === highlightUrl)?.url ?? listed[0]?.url ?? null)
    : null;
  const navState = useRef({ listed, highlighted, onOpen });
  navState.current = { listed, highlighted, onOpen };
  useEffect(() => {
    if (!navRef) return;
    navRef.current = {
      move: (delta) => {
        const { listed: rows, highlighted: current } = navState.current;
        if (rows.length === 0) return false;
        const index = rows.findIndex((row) => row.url === current);
        const next = Math.min(rows.length - 1, Math.max(0, index + delta));
        setHighlightUrl(rows[next]!.url);
        return true;
      },
      openHighlighted: () => {
        const { highlighted: current, onOpen: open } = navState.current;
        if (!current) return false;
        open(current);
        return true;
      },
    };
    return () => {
      navRef.current = null;
    };
  }, [navRef]);
  return { highlighted, highlight: setHighlightUrl };
}

const NOTHING_RUNS = {
  title: "No servers running in this workspace",
  description: "Start your dev server and it shows up here on its own.",
};

const CHECK_FAILED_TITLE = "Couldn’t check for local servers";
const CHECK_FAILED_DESCRIPTION = "Zeros will keep checking every few seconds.";

function LocalServers({ scope, active, onOpen, agent, navRef }: BrowserStartPageProps) {
  const {
    available,
    nativeReady,
    state,
    list,
    checking,
    showStopped,
    hasOffline,
    clearHistory,
    setShowStopped,
    checkNow,
  } = useLocalDevServers({ scope, active });
  const headingId = useId();
  const stoppedHeadingId = useId();
  const [menuOpen, setMenuOpen] = useState(false);
  const [dismissedError, setDismissedError] = useState<Error | null>(null);
  const [retrying, setRetrying] = useState(false);
  const retryingRef = useRef(false);
  const retry = useCallback(() => {
    if (retryingRef.current) return;
    retryingRef.current = true;
    setRetrying(true);
    void checkNow().finally(() => {
      retryingRef.current = false;
      setRetrying(false);
    });
  }, [checkNow]);
  const listRef = useRef<HTMLDivElement>(null);
  const keepFocus = useKeepStartPageFocus(listRef);
  const listed = !nativeReady || checking || !available ? [] : [...list.running, ...list.stopped];
  const { highlighted, highlight } = useServerHighlight(listed, onOpen, navRef);
  const intro = <StartPageIntro agent={agent} />;
  const error = available && state.error && state.error !== dismissedError ? state.error : null;
  // In a Browser tab the failure joins the tab's card stack; elsewhere the
  // page shows its own card.
  const noticeHost = useBrowserTabNoticeHost();
  useBrowserNotice(
    noticeHost,
    error
      ? {
          id: "local-servers-check",
          tone: "error",
          title: CHECK_FAILED_TITLE,
          description: CHECK_FAILED_DESCRIPTION,
          actions: [{ label: "Try again", onClick: retry, loading: retrying }],
          onClose: () => setDismissedError(error),
        }
      : null,
  );

  if (!available) {
    return (
      <StartPageColumn intro={intro}>
        <section aria-labelledby={headingId} className="flex flex-col gap-2">
          <SectionHeading id={headingId} label="Local servers" />
          <EmptyCard title="Open a workspace to see its local servers." />
        </section>
      </StartPageColumn>
    );
  }

  const root = state.probe?.root ?? scope;
  const running = list.running.filter((row) => row.status === "online").length;
  const rows = (items: LocalDevServerRow[], dim?: boolean) => (
    <ul className={CARD}>
      {items.map((row) => (
        <ServerRow
          key={row.url}
          row={row}
          folder={localRowFolder(row, root)}
          dim={dim}
          opensNewTab={agent !== undefined}
          highlighted={row.url === highlighted}
          onOpen={onOpen}
          onHighlight={highlight}
        />
      ))}
    </ul>
  );
  // A failed check keeps the last known rows; the card says what happened.
  let body: ReactNode;
  if (!nativeReady || checking) body = <SkeletonRows />;
  else if (list.running.length > 0) body = rows(list.running);
  else if (state.error && !state.probe) body = null;
  else
    body = (
      <EmptyCard {...NOTHING_RUNS} />
    );

  return (
    <StartPageColumn
      intro={intro}
      focus={keepFocus}
      cardRoom={Boolean(error && noticeHost)}
      footer={
        error && !noticeHost ? (
          <BrowserBottomCard
            tone="error"
            title={CHECK_FAILED_TITLE}
            description={CHECK_FAILED_DESCRIPTION}
            actions={[{ label: "Try again", onClick: retry, loading: retrying }]}
            onClose={() => setDismissedError(state.error)}
          />
        ) : null
      }
    >
      <div ref={listRef} tabIndex={-1} className="flex flex-col gap-5 outline-none" onKeyDown={moveRowFocus}>
        <section aria-labelledby={headingId} className="flex flex-col gap-2">
          <SectionHeading
            id={headingId}
            label="Local servers"
            count={nativeReady && !checking && !state.error && running > 0 ? running : undefined}
            actions={
              nativeReady ? (
                <>
                  <Tooltip label="Check again">
                    <IconButton
                      size="compact"
                      label="Check again"
                      // aria-disabled, not disabled: a disabled button drops
                      // keyboard focus. A press while busy does nothing.
                      aria-disabled={retrying || undefined}
                      onClick={retry}
                    >
                      <RotateCw />
                    </IconButton>
                  </Tooltip>
                  <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
                    <Tooltip label="Server options" disabled={menuOpen}>
                      <DropdownMenuTrigger asChild>
                        <IconButton size="compact" label="Server options">
                          <MoreHorizontal />
                        </IconButton>
                      </DropdownMenuTrigger>
                    </Tooltip>
                    <DropdownMenuContent align="end">
                      <DropdownMenuCheckboxItem
                        indicator="end"
                        checked={showStopped}
                        onCheckedChange={(checked) => setShowStopped(checked === true)}
                      >
                        <Eye />
                        Show stopped servers
                      </DropdownMenuCheckboxItem>
                      <DropdownMenuItem disabled={!hasOffline} onSelect={clearHistory}>
                        <History />
                        Clear history
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </>
              ) : undefined
            }
          />
          {body}
        </section>
        {nativeReady && !checking && list.stopped.length > 0 ? (
          <section aria-labelledby={stoppedHeadingId} className="flex flex-col gap-2">
            <SectionHeading id={stoppedHeadingId} label="Stopped" />
            {rows(list.stopped, true)}
          </section>
        ) : null}
      </div>
    </StartPageColumn>
  );
}

/** The same list for a workspace on another computer, as that computer tells it. */
function RemoteServers({ scope, active, onOpen, navRef }: Omit<BrowserStartPageProps, "agent">) {
  const computer = usePageComputer(scope);
  const { servers, refused, failed, look } = useRemoteServers({ folder: scope, reach: computer.reach, active });
  const headingId = useId();
  const [retrying, setRetrying] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const keepFocus = useKeepStartPageFocus(listRef);
  const away = computer.reach === "away";
  const rows = (away ? [] : (servers ?? [])).map((server) => ({ ...server, url: `http://localhost:${server.port}/`, status: "online" as const }));
  const { highlighted, highlight } = useServerHighlight(rows, onOpen, navRef);
  // Servers it knew stay in the list when a later look fails: it looks again by itself.
  const unknown = !away && !refused && failed !== null && rows.length === 0;
  const instead = away ? offlineWords(computer, false) : refused ? rightWords(refused, computer.name) : unknown ? `Couldn’t check for servers on ${computer.name}.` : null;
  if (instead)
    return (
      <div ref={listRef} tabIndex={-1} className="absolute inset-0 flex flex-col outline-none" {...keepFocus}>
        <EmptyState
          icon={Globe}
          role="status"
          action={unknown ? (
            <Button variant="secondary" loading={retrying} onClick={() => { setRetrying(true); void look().finally(() => setRetrying(false)); }}>
              Try again
            </Button>
          ) : undefined}
        >
          {instead}
        </EmptyState>
      </div>
    );
  let body: ReactNode;
  if (rows.length > 0)
    body = (
      <ul className={CARD}>
        {rows.map((row) => (
          <ServerRow key={row.url} row={row} folder={row.folder ?? row.program} elsewhere opensNewTab={false} highlighted={row.url === highlighted} onOpen={onOpen} onHighlight={highlight} />
        ))}
      </ul>
    );
  else if (servers) body = <EmptyCard {...NOTHING_RUNS} />;
  else body = <SkeletonRows label={`Checking for servers on ${computer.name}`} />;
  return (
    <StartPageColumn intro={<StartPageIntro />} focus={keepFocus}>
      <div ref={listRef} tabIndex={-1} className="flex flex-col gap-5 outline-none" onKeyDown={moveRowFocus}>
        <section aria-labelledby={headingId} className="flex flex-col gap-2">
          <SectionHeading id={headingId} label={`Servers on ${computer.name}`} />
          {body}
        </section>
      </div>
    </StartPageColumn>
  );
}

function SectionHeading({
  id,
  label,
  count,
  actions,
}: {
  id: string;
  label: string;
  count?: number;
  actions?: ReactNode;
}) {
  return (
    <div className="flex h-6 items-center gap-2">
      <h2 id={id} className="text-fg2 m-0 text-3xxs leading-4 font-medium">
        {label}
      </h2>
      {count !== undefined ? (
        <span className="text-fg3 text-3xxs leading-4 tabular-nums">{count}</span>
      ) : null}
      {actions ? <div className="ml-auto flex items-center gap-0.5">{actions}</div> : null}
    </div>
  );
}
