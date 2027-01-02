import { ACCOUNT_STREAM_IDLE, ACCOUNT_STREAM_LIVE_EVENT, ACCOUNT_STREAM_LIVE_IDLE, ACCOUNT_STREAM_NOTICE_EVENT, ACCOUNT_STREAM_STATE_EVENT,
  accountStreamProvesHistory, accountStreamProvesTurns, accountStreamQueueRevision, type AccountStreamLiveSnapshot, type AccountStreamNotice,
  type AccountStreamState } from "../../../shared/cloud-account-stream";
import { canReadCloudWorkspace, cloudWorkspaceCatalogConfirmed, getCloudWorkspaceDocuments, subscribeCloudWorkspaceRefresh,
  subscribeCloudWorkspaces } from "./cloud-workspace-catalog";

/** Follow-set changes reach main at most this often; main spaces its own requests further. */
export const ACCOUNT_STREAM_FOLLOW_DEBOUNCE_MS = 1_000;

type Workspaces = Array<{ organizationId: string; workspaceId: string }>;
type Native = {
  listen<T>(event: string, handler: (payload: T) => void): Promise<() => void>;
  /** `cloud_account_stream_follow` and `cloud_account_stream_state`. */
  follow(workspaces: Workspaces): Promise<unknown>;
  state(): Promise<AccountStreamState>;
  /** `cloud_account_stream_behind`. */
  behind(target: { organizationId: string; workspaceId: string }, chatId: string): Promise<boolean>;
  /** `cloud_account_stream_live`. */
  live?(): Promise<AccountStreamLiveSnapshot>;
  /** A followed workspace's chat began a turn (live-v1), at `at`: the workspace's recency moves, as for a send here. */
  began?(target: { organizationId: string; workspaceId: string }, at: number): void;
};
type Listener = { state?(state: AccountStreamState): void; notice?(notice: AccountStreamNotice): void };

let current: AccountStreamState = ACCOUNT_STREAM_IDLE;
let native: Native | null = null;
const listeners = new Set<Listener>();
let currentLive: AccountStreamLiveSnapshot = ACCOUNT_STREAM_LIVE_IDLE;
const liveListeners = new Set<() => void>();

/** live-v1: every followed chat that is not idle, from main's socket; empty while it proves nothing. */
export function accountStreamLive(): AccountStreamLiveSnapshot { return currentLive; }
export function subscribeAccountStreamLive(listener: () => void): () => void {
  liveListeners.add(listener);
  return () => { liveListeners.delete(listener); };
}
/** A workspace's turn state across its chats on any Mac, or that of one chat: a turn waiting on a person outranks one that runs. */
export function accountStreamLiveTurn(snapshot: AccountStreamLiveSnapshot, workspaceId: string, only?: string): "waiting" | "working" | null {
  let turn: "waiting" | "working" | null = null;
  for (const [chatId, chat] of Object.entries(snapshot[workspaceId.toLowerCase()] ?? {})) {
    if (only !== undefined && chatId !== only) continue;
    if (chat.state === "waiting") return "waiting";
    if (chat.state === "queued" || chat.state === "working" || chat.state === "stopping") turn = "working";
  }
  return turn;
}

/** What main's account stream proves right now; idle until main says otherwise. */
export function accountStreamState(): AccountStreamState { return current; }
/** The queue revision a chat's receipt polls may rely on now, or undefined where they must run. */
export function accountStreamQueueRevisionFor(workspaceId: string, chatId: string): number | undefined {
  return accountStreamQueueRevision(current, workspaceId, chatId);
}
/** Every history change of the workspace arrives as a notice now, so the stored-progress clock may rest. */
export function accountStreamProvesHistoryFor(workspaceId: string): boolean { return accountStreamProvesHistory(current, workspaceId); }
/** Each turn of the workspace on any Mac is in the live snapshot now, so one without a turn is idle. */
export function accountStreamProvesTurnsFor(workspaceId: string): boolean { return accountStreamProvesTurns(current, workspaceId); }
/** The last baseline names a history for this chat above revision 0, and this Mac stores none of it. */
export function accountStreamBehind(target: { organizationId: string; workspaceId: string }, chatId: string): Promise<boolean> {
  return native ? native.behind(target, chatId) : Promise.resolve(false);
}
export function subscribeAccountStream(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function publish(state: AccountStreamState): void {
  current = state;
  for (const listener of [...listeners]) listener.state?.(state);
}

/** Non-archived cloud workspaces this account can read; an archived one joins once the catalog shows it active again. */
export function accountStreamFollowSet(): Array<{ organizationId: string; workspaceId: string }> {
  return getCloudWorkspaceDocuments().filter(doc => canReadCloudWorkspace(doc) && doc.status !== "archived")
    .map(doc => ({ organizationId: doc.organizationId, workspaceId: doc.id }));
}

function publishLive(snapshot: AccountStreamLiveSnapshot, began?: Native["began"], organizations?: ReadonlyMap<string, string>): void {
  const previous = currentLive;
  currentLive = snapshot;
  if (began && organizations) {
    for (const [workspaceId, chats] of Object.entries(snapshot)) {
      const organizationId = organizations.get(workspaceId);
      if (!organizationId) continue;
      let at: number | undefined;
      for (const [chatId, chat] of Object.entries(chats)) {
        const before = previous[workspaceId]?.[chatId];
        // A chat that just left idle, or a newer turn: once per turn, at the server's start time where it names one.
        if (before && (before.startedAt === chat.startedAt || chat.startedAt === undefined)) continue;
        at = Math.max(at ?? 0, chat.startedAt ?? Date.now());
      }
      if (at !== undefined) began({ organizationId, workspaceId }, at);
    }
  }
  for (const listener of [...liveListeners]) listener();
}

/** Listens to main's stream and keeps its follow set equal to the catalog. Returns a stop function. */
export function startAccountStream(bound: Native, follow: () => Workspaces = accountStreamFollowSet,
  confirmed: () => boolean = cloudWorkspaceCatalogConfirmed): () => void {
  native = bound;
  let alive = true, timer: ReturnType<typeof setTimeout> | undefined, sent = "", ready = false;
  const organizations = new Map<string, string>();
  const offs: Array<() => void> = [];
  const send = () => {
    timer = undefined;
    // Main's cache waits for a follow set before proving a restored chat current. Until the first list read confirms
    // it, the catalog is empty or partial, and a set sent from it would tell main to prove nothing. Later clears
    // (sign-out) still send, so main stops following the previous account's workspaces.
    if (!ready && !(ready = confirmed())) return;
    const workspaces = follow(), key = JSON.stringify(workspaces);
    organizations.clear();
    for (const { organizationId, workspaceId } of workspaces) organizations.set(workspaceId.toLowerCase(), organizationId);
    if (!alive || key === sent) return;
    sent = key;
    void bound.follow(workspaces).catch(() => { sent = ""; });
  };
  const schedule = () => { if (alive && timer === undefined) timer = setTimeout(send, ACCOUNT_STREAM_FOLLOW_DEBOUNCE_MS); };
  // Main announces only changes; the startup reply fills in only until the first announcement, which is newer.
  let announced = false;
  void bound.listen<AccountStreamState>(ACCOUNT_STREAM_STATE_EVENT, state => { if (alive) { announced = true; publish(state); } })
    .then(off => { if (alive) offs.push(off); else off(); });
  void bound.listen<AccountStreamNotice>(ACCOUNT_STREAM_NOTICE_EVENT, notice => {
    if (alive) for (const listener of [...listeners]) listener.notice?.(notice);
  }).then(off => { if (alive) offs.push(off); else off(); });
  void bound.state().then(state => { if (alive && !announced && state) publish(state); }).catch(() => {});
  let liveAnnounced = false;
  void bound.listen<AccountStreamLiveSnapshot>(ACCOUNT_STREAM_LIVE_EVENT, snapshot => {
    if (alive) { liveAnnounced = true; publishLive(snapshot, bound.began, organizations); }
  }).then(off => { if (alive) offs.push(off); else off(); });
  // Turns already running when this renderer started are not new activity: the startup reply sets no recency.
  void bound.live?.().then(snapshot => { if (alive && !liveAnnounced && snapshot) publishLive(snapshot); }).catch(() => {});
  offs.push(subscribeCloudWorkspaces(schedule));
  offs.push(subscribeCloudWorkspaceRefresh((_organizations, catalogConfirmed) => { if (catalogConfirmed) schedule(); }));
  send();
  return () => {
    alive = false;
    if (timer !== undefined) clearTimeout(timer);
    for (const off of offs.splice(0)) off();
    if (native === bound) native = null;
    publish(ACCOUNT_STREAM_IDLE);
    publishLive(ACCOUNT_STREAM_LIVE_IDLE);
  };
}
