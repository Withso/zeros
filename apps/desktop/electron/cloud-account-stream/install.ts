import { z } from "zod";
import { WebSocket } from "ws";
import { ACCOUNT_STREAM_PROTOCOL } from "@zeros/protocol/cloud-v2-account-stream";
import { ACCOUNT_STREAM_IDLE, ACCOUNT_STREAM_LIVE_EVENT, ACCOUNT_STREAM_LIVE_IDLE, ACCOUNT_STREAM_NOTICE_EVENT, ACCOUNT_STREAM_STATE_EVENT,
  AccountStreamFollowSchema, type AccountStreamFollow, type AccountStreamLiveSnapshot, type AccountStreamState } from "../../shared/cloud-account-stream";
import { AccountStreamClient, type AccountStreamClientDeps, type AccountStreamSocket, type AccountStreamTarget } from "./client";
import type { AccountStreamTopicHandler } from "./topics";

/** The same dial as workspace sync: bearer header, the stream's subprotocol, no redirects, a bounded handshake. A
 * refused upgrade is reported with its HTTP status, so the client can tell a refused token from a malformed request. */
export function dialAccountStream(url: string, token: string): AccountStreamSocket {
  const ws = new WebSocket(url, ACCOUNT_STREAM_PROTOCOL, { headers: { authorization: `Bearer ${token}` },
    maxPayload: 2 * 1024 * 1024, perMessageDeflate: false, followRedirects: false, handshakeTimeout: 15_000 });
  ws.on("unexpected-response", (request, response) => {
    ws.emit("refused", response.statusCode ?? 0);
    response.resume();
    request.destroy();
  });
  return ws as unknown as AccountStreamSocket;
}

type Install = Pick<AccountStreamClientDeps, "token" | "stored"> & { emit(name: string, payload: unknown): void; dial?: AccountStreamClientDeps["dial"] };
let client: AccountStreamClient | null = null;
let current: AccountStreamState = ACCOUNT_STREAM_IDLE;
let currentLive: AccountStreamLiveSnapshot = ACCOUNT_STREAM_LIVE_IDLE;

/** One client per app instance. The account events monitor starts and stops it; the renderer sets what it follows. */
export function installAccountStream(deps: Install): AccountStreamClient {
  client?.close();
  current = ACCOUNT_STREAM_IDLE; currentLive = ACCOUNT_STREAM_LIVE_IDLE; followSets.clear();
  client = new AccountStreamClient({
    dial: deps.dial ?? dialAccountStream, token: deps.token, stored: deps.stored,
    state: state => { current = state; deps.emit(ACCOUNT_STREAM_STATE_EVENT, state); },
    notice: notice => deps.emit(ACCOUNT_STREAM_NOTICE_EVENT, notice),
    live: snapshot => { currentLive = snapshot; deps.emit(ACCOUNT_STREAM_LIVE_EVENT, snapshot); },
    log: line => console.info(line),
  });
  return client;
}

/** The monitor's ready frame offered `url`, or the offer ended (null). */
export function accountStreamOffer(url: string | null): void {
  if (!client) return;
  if (url) client.start(url); else client.stop();
}
/** topics-v1: carries an event stream on the socket while the server offers it; without a client, its own route. */
export function accountStreamTopic(name: Parameters<AccountStreamClient["topic"]>[0], handler: AccountStreamTopicHandler,
  options?: Parameters<AccountStreamClient["topic"]>[2]): { close(): void } {
  if (client) return client.topic(name, handler, options);
  handler.fallback("stopped");
  return { close: () => {} };
}
/** A different account or session: what the socket proved belonged to the previous one. */
export function accountStreamSessionChanged(): void { client?.stop(); }
export function accountStreamResumed(): void { client?.resumed(); }
/** The history revision the stream proves current for a chat of the signed-in account, for the cache's refresh. */
export function accountStreamProven(target: AccountStreamTarget & { chatId: string }): Promise<number | undefined> {
  return client ? client.proven(target) : Promise.resolve(undefined);
}
/** The cache service answered a stream revision hint: it read (caused) or found it stored or in flight. */
export function accountStreamHinted(caused: boolean): void { client?.noteRead(caused); }

/** The window that sent a follow set; its set is dropped when it is destroyed. */
export type AccountStreamFollower = { id: number; once(event: "destroyed", listener: () => void): unknown };
const followSets = new Map<number, AccountStreamFollow["workspaces"]>();

function followUnion(): void {
  const union = new Map<string, AccountStreamTarget>();
  for (const workspaces of followSets.values())
    for (const target of workspaces) if (!union.has(target.workspaceId.toLowerCase())) union.set(target.workspaceId.toLowerCase(), target);
  client?.follow([...union.values()]);
}

/** `cloud_account_stream_follow`: one window's non-archived cloud workspaces. The socket follows every window's union. */
export function accountStreamFollowCommand(args: unknown, sender: AccountStreamFollower): boolean {
  const parsed = AccountStreamFollowSchema.safeParse(args);
  if (!parsed.success) return false;
  if (!followSets.has(sender.id)) sender.once("destroyed", () => { if (followSets.delete(sender.id)) followUnion(); });
  followSets.set(sender.id, parsed.data.workspaces);
  followUnion();
  return true;
}
const BehindSchema = z.object({ organizationId: z.string().uuid(), workspaceId: z.string().uuid(), chatId: z.string().min(1).max(256) }).strict();
/** `cloud_account_stream_behind`: whether the chat on screen should read once for a new baseline. */
export function accountStreamBehindCommand(args: unknown): boolean {
  const parsed = BehindSchema.safeParse(args);
  return parsed.success && (client?.behind(parsed.data) ?? false);
}
/** `cloud_account_stream_state`: the current proof, for a renderer that subscribes late. */
export function accountStreamStateCommand(): AccountStreamState { return current; }
/** `cloud_account_stream_live`: every followed chat that is not idle, for a renderer that subscribes late. */
export function accountStreamLiveCommand(): AccountStreamLiveSnapshot { return currentLive; }
