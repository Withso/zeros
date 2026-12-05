import type pg from "pg";
import { createRequestAuthenticator } from "../auth.js";
import { HttpError } from "../authz.js";
import type { Config } from "../config.js";
import { ACCOUNT_STREAM_PATH } from "./account-stream-contract.js";
import { AccountStreamStore } from "./account-stream-authority.js";
import { readAccountStreamDelta } from "./account-stream-delta.js";
import { AccountStream } from "./account-stream.js";
import type { CloudTeamAuthority } from "./team-sharing/authority.js";

/** The stream as a realtime replica serves it: admitted by the API's own bearer authentication. */
export function createAccountStream(config: Config, pool: pg.Pool, team: Pick<CloudTeamAuthority, "snapshots">,
  options: { receipts: boolean; delta?: boolean; live?: boolean }): AccountStream {
  const authenticate = createRequestAuthenticator(config, pool);
  return new AccountStream({
    authenticate: async request => {
      const header = request.headers.authorization;
      try {
        const result = await authenticate({ authorization: typeof header === "string" ? header : undefined, method: "GET", path: ACCOUNT_STREAM_PATH });
        return "status" in result ? { status: result.status } : { user: result.user };
      } catch (error) {
        if (error instanceof HttpError) return { status: error.status };
        throw error;
      }
    },
    authority: new AccountStreamStore(pool, team, { receipts: options.receipts, live: options.live === true && options.receipts }),
    ...(options.live && options.receipts ? { live: true } : {}),
    ...(options.delta ? { delta: { read: (workspaceId, chatId, from, senders) => readAccountStreamDelta(pool, workspaceId, chatId, from, senders) } } : {}),
    log: line => console.log(line),
  });
}
