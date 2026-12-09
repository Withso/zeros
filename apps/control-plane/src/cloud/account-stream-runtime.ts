import type pg from "pg";
import { createRequestAuthenticator } from "../auth.js";
import type { SignInVerdicts } from "../sign-in-verdicts.js";
import type { SessionVerdicts } from "../session-verdicts.js";
import { HttpError } from "../authz.js";
import type { Config } from "../config.js";
import { ACCOUNT_STREAM_PATH } from "./account-stream-contract.js";
import { AccountStreamStore } from "./account-stream-authority.js";
import { readAccountStreamDelta } from "./account-stream-delta.js";
import { AccountStream, type AccountStreamTopic } from "./account-stream.js";
import type { DeployDrain } from "./deploy-drain.js";
import { createDeviceTopic } from "./local-commands/device-topic.js";
import type { CloudLocalDeviceRoutes } from "./local-commands/routes.js";
import type { CloudTeamAuthority } from "./team-sharing/authority.js";
import { createSecurityEventTopic, type PostgresSecurityEventBroker } from "../security-events.js";

/** AUTH_EVENTS_TOPIC's kill switch: the `security` topic only while it, AUTH_EVENTS_PUSH and topics-v1 are all on. Its
 * ready restates what /v1/auth/events offers (app.ts), so a desktop on the topic keeps the same offers. */
export function accountStreamSecurityTopic(config: Config, pool: pg.Pool, broker: PostgresSecurityEventBroker | undefined) {
  const v2 = config.cloudV2;
  if (!v2?.accountStream || !v2.accountStreamTopics || !config.authEventsTopic || !config.authEventsPush || !broker) return undefined;
  return createSecurityEventTopic(pool, broker, { accountStreamUrl: `${v2.realtimeUrl.replace(/\/+$/, "")}${ACCOUNT_STREAM_PATH}`,
    ...(config.authEventsResume ? { resume: true } : {}), ...(config.authEventsCatalogDelivery ? { delivery: true } : {}),
    ...(config.authEventsCatalogScope ? { catalogScope: true } : {}), ...(config.authEventsTopicQuietRenewal ? { quietRenewal: true } : {}) });
}

/** The stream as a realtime replica serves it: admitted by the API's own bearer authentication. */
export function createAccountStream(config: Config, pool: pg.Pool, team: Pick<CloudTeamAuthority, "snapshots">,
  options: { receipts: boolean; delta?: boolean; live?: boolean; renew?: boolean; reauth?: boolean; topics?: boolean; wakes?: "off" | "shadow" | "on"; drain?: DeployDrain;
    /** AUTH_EVENTS_TOPIC (accountStreamSecurityTopic): the `security` topic, served only while topics-v1 is offered. */
    security?: AccountStreamTopic<{ topic: "security"; afterOffset?: number | undefined }> | undefined },
  verdicts?: SignInVerdicts, sessions?: SessionVerdicts,
  /** CLOUD_V2_DEVICE_TOPIC, with topics-v1: the device events route's dependencies, served as the device topic;
   * `heartbeat`: CLOUD_V2_DEVICE_TOPIC_HEARTBEAT. */
  device?: CloudLocalDeviceRoutes, deviceOptions: { heartbeat?: boolean } = {}): AccountStream {
  // The upgrade and an in-band renewal share one verification: the same authenticator, method and path. reauth-v1's
  // also serves this process's kept session verdicts (AUTH_SESSION_VERDICTS), which the upgrade never does.
  const verify = (authenticate: ReturnType<typeof createRequestAuthenticator>) => async (authorization: string | undefined) => {
    try {
      const result = await authenticate({ authorization, method: "GET", path: ACCOUNT_STREAM_PATH });
      return "status" in result ? { status: result.status } : { user: result.user };
    } catch (error) {
      if (error instanceof HttpError) return { status: error.status };
      throw error;
    }
  };
  const bearer = verify(createRequestAuthenticator(config, pool, verdicts));
  return new AccountStream({
    authenticate: request => {
      const header = request.headers.authorization;
      return bearer(typeof header === "string" ? header : undefined);
    },
    ...(options.renew ? { renew: (authorization: string) => bearer(authorization) } : {}),
    ...(options.reauth ? { reauth: verify(createRequestAuthenticator(config, pool, verdicts, sessions)) } : {}),
    authority: new AccountStreamStore(pool, team, { receipts: options.receipts, live: options.live === true && options.receipts }),
    ...(options.live && options.receipts ? { live: true } : {}),
    ...(options.delta ? { delta: { read: (workspaceId, chatId, from, senders) => readAccountStreamDelta(pool, workspaceId, chatId, from, senders) } } : {}),
    ...(options.wakes === "shadow" || options.wakes === "on" ? { wakes: options.wakes } : {}),
    // topics-v1: a topic not served here ends `unavailable` and the desktop reads its own route.
    ...(options.topics ? { topics: { ...(options.security ? { security: options.security } : {}),
      ...(device ? { device: createDeviceTopic(device, deviceOptions.heartbeat ? { heartbeat: true } : {}) } : {}) } } : {}),
    ...(options.drain ? { drain: options.drain } : {}),
    log: line => console.log(line),
  });
}
