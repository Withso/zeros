import { ACCOUNT_STREAM_IDLE, ACCOUNT_STREAM_NOTICE_EVENT, ACCOUNT_STREAM_STATE_EVENT, accountStreamProvesHistory, accountStreamQueueRevision,
  type AccountStreamNotice, type AccountStreamState } from "../../../shared/cloud-account-stream";
import { canReadCloudWorkspace, getCloudWorkspaceDocuments, subscribeCloudWorkspaces } from "./cloud-workspace-catalog";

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
};
type Listener = { state?(state: AccountStreamState): void; notice?(notice: AccountStreamNotice): void };

let current: AccountStreamState = ACCOUNT_STREAM_IDLE;
let native: Native | null = null;
const listeners = new Set<Listener>();

/** What main's account stream proves right now; idle until main says otherwise. */
export function accountStreamState(): AccountStreamState { return current; }
/** The queue revision a chat's receipt polls may rely on now, or undefined where they must run. */
export function accountStreamQueueRevisionFor(workspaceId: string, chatId: string): number | undefined {
  return accountStreamQueueRevision(current, workspaceId, chatId);
}
/** Every history change of the workspace arrives as a notice now, so the stored-progress clock may rest. */
export function accountStreamProvesHistoryFor(workspaceId: string): boolean { return accountStreamProvesHistory(current, workspaceId); }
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

/** Listens to main's stream and keeps its follow set equal to the catalog. Returns a stop function. */
export function startAccountStream(bound: Native, follow: () => Workspaces = accountStreamFollowSet): () => void {
  native = bound;
  let alive = true, timer: ReturnType<typeof setTimeout> | undefined, sent = "";
  const offs: Array<() => void> = [];
  const send = () => {
    timer = undefined;
    const workspaces = follow(), key = JSON.stringify(workspaces);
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
  offs.push(subscribeCloudWorkspaces(schedule));
  send();
  return () => {
    alive = false;
    if (timer !== undefined) clearTimeout(timer);
    for (const off of offs.splice(0)) off();
    if (native === bound) native = null;
    publish(ACCOUNT_STREAM_IDLE);
  };
}
