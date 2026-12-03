import { WebSocket } from "ws";
import { ACCOUNT_STREAM_PROTOCOL } from "@zeros/protocol/cloud-v2-account-stream";
import { ACCOUNT_STREAM_IDLE, ACCOUNT_STREAM_NOTICE_EVENT, ACCOUNT_STREAM_STATE_EVENT, AccountStreamFollowSchema, type AccountStreamState } from "../../shared/cloud-account-stream";
import { AccountStreamClient, type AccountStreamClientDeps, type AccountStreamSocket } from "./client";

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

/** One client per app instance. The account events monitor starts and stops it; the renderer sets what it follows. */
export function installAccountStream(deps: Install): AccountStreamClient {
  client?.close();
  current = ACCOUNT_STREAM_IDLE;
  client = new AccountStreamClient({
    dial: deps.dial ?? dialAccountStream, token: deps.token, stored: deps.stored,
    state: state => { current = state; deps.emit(ACCOUNT_STREAM_STATE_EVENT, state); },
    notice: notice => deps.emit(ACCOUNT_STREAM_NOTICE_EVENT, notice),
    log: line => console.info(line),
  });
  return client;
}

/** The monitor's ready frame offered `url`, or the offer ended (null). */
export function accountStreamOffer(url: string | null): void {
  if (!client) return;
  if (url) client.start(url); else client.stop();
}
/** A different account or session: what the socket proved belonged to the previous one. */
export function accountStreamSessionChanged(): void { client?.stop(); }
export function accountStreamResumed(): void { client?.resumed(); }
/** The cache service answered a stream revision hint: it read (caused) or found it stored or in flight. */
export function accountStreamHinted(caused: boolean): void { client?.noteRead(caused); }

/** `cloud_account_stream_follow`: the renderer's non-archived cloud workspaces. */
export function accountStreamFollowCommand(args: unknown): boolean {
  const parsed = AccountStreamFollowSchema.safeParse(args);
  if (!parsed.success) return false;
  client?.follow(parsed.data.workspaces);
  return true;
}
/** `cloud_account_stream_state`: the current proof, for a renderer that subscribes late. */
export function accountStreamStateCommand(): AccountStreamState { return current; }
