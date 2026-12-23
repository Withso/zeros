import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { HttpError } from "../../authz.js";
import { isDatabaseUnavailable } from "../../db.js";
import { rateLimit } from "../../ratelimit.js";
import { DEVICE_HELD_HEARTBEAT_HEADER, DEVICE_MAY_HAVE_RUN_HEADER, DEVICE_SYNC_HINTS_HEADER, LOCAL_DEVICE_HEADERS, LOCAL_MACHINE_HEADER, LocalDeviceBindingSchema, LocalMachineIdSchema, MAC_MACHINES_FEATURE, LocalDeviceRegistrationSchema, type LocalDeviceBinding } from "./contract.js";
import { LocalMacResultSchema } from "./contract.js";
import { WORKSPACE_COMMAND_APPROVALS_FEATURE } from "./workspace-contract.js";
import { DeviceCommandReceivedRequestSchema, DeviceMachineClaimRequestSchema } from "./machine-contract.js";
import { localUnavailable, type CloudLocalCommands } from "./requests.js";
import type { CloudLocalDevices } from "./devices.js";
import type { CloudLocalCommandSignals } from "./signals.js";
import type { CloudNotifyUser } from "../notify-user/store.js";
import { NOTIFY_USER_TURN_KEY_HEADER } from "../notify-user/contract.js";
import { openDeviceStream, runDeviceStream } from "./device-stream.js";
import type { ProcessLease } from "../process-lease.js";
import type { DeployDrain } from "../deploy-drain.js";
import { SYNC_HEADER, SYNC_WANTED_HEADER, SyncFlagSchema, SyncWantedFlagSchema } from "../workspace-sync/contract.js";

/** `push` (CLOUD_V2_DEVICE_EVENTS_PUSH): the events stream reads the database on hints, not on every heartbeat.
 * `renewPresence` (CLOUD_V2_DEVICE_PRESENCE_RENEW, with `push`): a heartbeat renews required presence with one keyed write.
 * `presenceLease` (CLOUD_V2_DEVICE_PRESENCE_LEASE): a stream is held by this process's lease, so its presence needs no
 * renewal at all. A lost lease is replaced and its holds moved, so the stream stays open. */
export type CloudLocalDeviceRoutes = { devices: CloudLocalDevices; signals: CloudLocalCommandSignals; requests?: CloudLocalCommands;
  notifications?: CloudNotifyUser; push?: boolean; renewPresence?: boolean; presenceLease?: ProcessLease;
  /** CLOUD_V2_DEVICE_TOKEN_HANDOFF: a lease-held stream that ends at its token's end leaves its row to the Mac's reopen. */
  tokenHandoff?: boolean;
  /** CLOUD_V2_DEPLOY_DRAIN: at SIGTERM each stream ends at its own point in the drain's window. A held stream only drops
   * its hold, as at token end: its row stays under this process's lease, which lives until the drain is over, so the
   * Mac stays reachable until it reopens on another process. */
  drain?: DeployDrain;
  /** CLOUD_V2_DEVICE_SYNC_HINTS: offer device-sync-hints-v1 to streams that opt in. */
  syncHints?: boolean;
  /** CLOUD_V2_DEVICE_HELD_HEARTBEAT: name DEVICE_HELD_HEARTBEAT_MS to an opted-in stream the lease holds. */
  heldHeartbeat?: boolean };
export const isLocalCommandResultPath = (path: string) => /^\/v1\/cloud-v2\/devices\/[0-9a-f-]{36}\/requests\/[0-9a-f-]{36}\/result$/i.test(path);
export function localRouteError(error: Error, c: Context): Response {
  // PostgreSQL errors may include a failing row, including encrypted material
  // or a device name. Keep unexpected failures inside this closed boundary.
  if (!(error instanceof HttpError) && !isDatabaseUnavailable(error)) console.error("[local-commands] request_failed");
  const failure = error instanceof HttpError ? error : localUnavailable();
  c.header("Cache-Control","no-store");
  if (failure.status === 429) c.header("Retry-After","60");
  return c.json({ error: { code: failure.code, message: failure.message } },failure.status);
}
const empty = z.object({}).strict();
export const localUuid = (value: string) => {
  if (!z.string().uuid().safeParse(value).success) throw new HttpError(404, "not_found", "Local command resource not found");
  return value;
};
export function localDeviceHeaders(c: Context, optional = false): LocalDeviceBinding | undefined {
  const [deviceId, registrationId, instanceId] = LOCAL_DEVICE_HEADERS.map(name => c.req.header(name));
  if (optional && [deviceId, registrationId, instanceId].every(value => value === undefined)) return undefined;
  const parsed = LocalDeviceBindingSchema.safeParse({ deviceId, registrationId, instanceId });
  if (!parsed.success) throw new HttpError(400, "invalid_request", "Invalid desktop registration headers");
  return parsed.data;
}
export async function localBody<T>(c: Context, schema: z.ZodType<T>, allowEmpty = false): Promise<T> {
  const bytes = await c.req.arrayBuffer();
  if (bytes.byteLength === 0 && allowEmpty) return schema.parse({});
  if ((c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase() !== "application/json")
    throw new HttpError(400, "invalid_request", "A JSON request body is required");
  let input: unknown;
  try { input = JSON.parse(Buffer.from(bytes).toString("utf8")); } catch { input = null; }
  const parsed = schema.safeParse(input);
  if (!parsed.success) throw new HttpError(400, "invalid_request", "Invalid local command request");
  return parsed.data;
}

export function createCloudLocalDeviceRoutes(deps: CloudLocalDeviceRoutes): Hono {
  const app = new Hono(), path = "/v1/cloud-v2/devices/:deviceId", macPath = "/v1/cloud-v2/workspaces/:id/macs";
  app.onError(localRouteError);
  const binding = (c: Context) => {
    const value = localDeviceHeaders(c)!;
    if (value.deviceId !== localUuid(c.req.param("deviceId")!)) throw new HttpError(404, "not_found", "Local command resource not found");
    return value;
  };
  for (const prefix of ["/v1/cloud-v2/devices/*", `${macPath}*`]) app.use(prefix, async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
    if (c.res.status === 429 && !c.res.headers.has("Retry-After")) c.header("Retry-After", "60");
  });
  const ordinaryLimit = bodyLimit({ maxSize: 256 * 1024, onError: c => c.json({ error: { code: "payload_too_large", message: "Request is too large" } }, 413) });
  const resultLimit = bodyLimit({ maxSize: 16 * 1024 * 1024, onError: c => c.json({ error: { code: "payload_too_large", message: "Request is too large" } }, 413) });
  app.use("/v1/cloud-v2/devices/*", async (c,next) => {
    if (c.req.method === "POST" && isLocalCommandResultPath(c.req.path)) return next();
    return ordinaryLimit(c,next);
  });
  app.use(`${path}/requests/:requestId/result`, async (c,next) => {
    await deps.devices.snapshot(c.get("user"),binding(c));
    return resultLimit(c,next);
  });
  app.put(path, rateLimit("local-device-registration", 30, 60_000), async c => {
    // A malformed machine id only costs this Mac its grouping, never its registration.
    const machineId = LocalMachineIdSchema.safeParse(c.req.header(LOCAL_MACHINE_HEADER)).data ?? null;
    return c.json(await deps.devices.register(c.get("user"), localUuid(c.req.param("deviceId")), await localBody(c, LocalDeviceRegistrationSchema), machineId,
      (c.req.header("X-Zeros-Client-Features") ?? "").split(",").some(value => value.trim() === WORKSPACE_COMMAND_APPROVALS_FEATURE)));
  });
  app.delete(path, async c => {
    await localBody(c, empty, true); await deps.devices.unregister(c.get("user"), binding(c)); return c.body(null, 204);
  });
  app.post(`${path}/heartbeat`, async c => {
    await localBody(c, empty, true); return c.json(await deps.devices.heartbeat(c.get("user"), binding(c)));
  });
  app.get(`${path}/connections`, rateLimit("cloud-sync-connections", 60, 60_000, c => `${c.get("user").id}:${binding(c).deviceId.toLowerCase()}`), async c => {
    if (c.req.header(SYNC_WANTED_HEADER) !== "1") throw new HttpError(400, "invalid_request", "Sync wanted opt-in is required");
    const cursors = c.req.queries("cursor");
    if (cursors && (cursors.length !== 1 || !z.string().uuid().safeParse(cursors[0]).success))
      throw new HttpError(400, "invalid_request", "Invalid connection cursor");
    return c.json(await deps.devices.connections(c.get("user"), binding(c), cursors?.[0] ?? null, c.req.header(SYNC_HEADER) === "1"));
  });
  app.get(macPath, async c => {
    const machines = (c.req.header("X-Zeros-Client-Features") ?? "").split(",").some(value => value.trim() === MAC_MACHINES_FEATURE);
    return c.json(await deps.devices.list(c.get("user"), localUuid(c.req.param("id")), c.req.header(SYNC_HEADER) === "1", c.req.header(SYNC_WANTED_HEADER) === "1", machines));
  });
  app.post(`${macPath}/:deviceId/connect`, async c => {
    await localBody(c, empty, true);
    return c.json(await deps.devices.connect(c.get("user"), localUuid(c.req.param("id")), localUuid(c.req.param("deviceId")), localDeviceHeaders(c)!, c.req.header(SYNC_HEADER) === "1", c.req.header(SYNC_WANTED_HEADER) === "1"));
  });
  app.post(`${macPath}/:deviceId/disconnect`, async c => {
    await localBody(c, empty, true);
    return c.json(await deps.devices.disconnect(c.get("user"), localUuid(c.req.param("id")), localUuid(c.req.param("deviceId")), localDeviceHeaders(c)!, c.req.header(SYNC_HEADER) === "1", c.req.header(SYNC_WANTED_HEADER) === "1"));
  });
  app.put(`${macPath}/:deviceId/sync`, ordinaryLimit, rateLimit("cloud-sync-flag", 60, 60_000), async c => {
    const includeWanted = c.req.header(SYNC_WANTED_HEADER) === "1";
    const input = includeWanted ? await localBody(c, SyncWantedFlagSchema) : await localBody(c, SyncFlagSchema);
    return c.json(await deps.devices.setSync(c.get("user"), localUuid(c.req.param("id")), localUuid(c.req.param("deviceId")), localDeviceHeaders(c)!, input, includeWanted));
  });
  if (deps.requests) {
    const requests = deps.requests, requestPath = `${path}/requests/:requestId`;
    const settingPath = "/v1/cloud-v2/organizations/:org/local-commands";
    app.use(settingPath,async (c,next) => { c.header("Cache-Control","no-store"); await next(); });
    app.use(settingPath,ordinaryLimit,rateLimit("local-command-setting",90,60_000));
    app.get(settingPath,async c => c.json(await requests.setting(c.get("user"),localUuid(c.req.param("org")))));
    app.put(settingPath,async c => {
      const input = await localBody(c,z.object({ localCommandsEnabled: z.boolean() }).strict());
      return c.json(await requests.setting(c.get("user"),localUuid(c.req.param("org")),input.localCommandsEnabled));
    });
    app.get(requestPath, async c => c.json(await requests.deviceRead(c.get("user"),binding(c),localUuid(c.req.param("requestId")))));
    // A paired machine's `received` names its challenge for the request (CLOUD_V2_DEVICE_COMMANDS); off, the body is empty as always.
    const receivedBody = requests.machineTargets ? z.union([DeviceCommandReceivedRequestSchema, empty]) : empty;
    app.post(`${requestPath}/received`, async c => {
      const input: { challenge?: string } = await localBody(c,receivedBody,true);
      return c.json(await requests.received(c.get("user"),binding(c),localUuid(c.req.param("requestId")),input.challenge));
    });
    // A paired machine's claim carries its key's signature (CLOUD_V2_DEVICE_COMMANDS); without that flag both bodies
    // are exactly what they always were.
    const claimBody = requests.machineTargets ? z.union([DeviceMachineClaimRequestSchema, z.object({ decision: z.enum(["approve","deny"]) }).strict()])
      : z.object({ decision: z.enum(["approve","deny"]) }).strict();
    const resultBody = z.object({ result: requests.machineTargets ? LocalMacResultSchema : LocalMacResultSchema.refine(value => value.mayHaveRun === undefined) }).strict();
    app.post(`${requestPath}/claim`, async c => {
      const input: { decision: "approve" | "deny"; signature?: string; approvedVia?: "terminal" | "app" | "always" } = await localBody(c,claimBody);
      return c.json(await requests.claim(c.get("user"),binding(c),localUuid(c.req.param("requestId")),input.decision,input.signature,input.approvedVia));
    });
    app.post(`${requestPath}/result`, async c => {
      const input = await localBody(c,resultBody);
      return c.json(await requests.result(c.get("user"),binding(c),localUuid(c.req.param("requestId")),input.result));
    });
    app.post(`${requestPath}/ack`, async c => {
      await localBody(c,empty,true); await requests.deviceAck(c.get("user"),binding(c),localUuid(c.req.param("requestId"))); return c.body(null,204);
    });
  }
  app.get(`${path}/events`, async c => {
    const user = c.get("user"), identity = binding(c);
    // A stream opened with a paired machine's pass carries that machine's commands and nothing else.
    const passed = !!user.authentication.machinePass, { notifications, ...commands } = deps;
    const opened = await openDeviceStream(deps, user, identity);
    // Keyed by the person and the device their registration was just checked for. A stream opened while the process
    // drains is taken and ends with the window; the drain counts a Mac it already ended that comes back.
    const key = `device:${user.id}:${identity.deviceId.toLowerCase()}`;
    return streamSSE(c, async stream => {
      const controller = new AbortController(); stream.onAbort(() => controller.abort());
      let drained = false;
      const leaveDrain = deps.drain?.enroll(() => { drained = true; controller.abort(); }, key);
      const signal = AbortSignal.any([controller.signal, c.req.raw.signal]);
      // An access token lives minutes and the session outlives it. The channel
      // ends cleanly just before its token does, so the Mac reconnects with a
      // fresh one; "revoked" is kept for a session that is really gone.
      const expiresAt = user.authentication.tokenExpiresAt, tokenEnd = expiresAt ? expiresAt*1000 : Number.POSITIVE_INFINITY;
      try {
        const ended = await runDeviceStream({ ...commands, ...(notifications && !passed ? { notifications } : {}) }, opened, { user: () => user, identity, tokenEnd, signal, aborted: () => stream.aborted || signal.aborted,
          abortedAs: () => drained ? "deploy_drain" : undefined, write: (event, data) => stream.writeSSE({ event, data }),
          options: { notifyTurnKey: c.req.header(NOTIFY_USER_TURN_KEY_HEADER) === "1", syncWanted: !passed && c.req.header(SYNC_WANTED_HEADER) === "1",
            syncHints: c.req.header(DEVICE_SYNC_HINTS_HEADER) === "1", heldHeartbeat: c.req.header(DEVICE_HELD_HEARTBEAT_HEADER) === "1",
            mayHaveRun: c.req.header(DEVICE_MAY_HAVE_RUN_HEADER) === "1" } });
        // A clean end names its reason, so the Mac's log says why; the Mac reopens as for any clean end.
        if ((ended === "deploy_drain" || ended === "token_end") && !stream.aborted && !c.req.raw.signal.aborted)
          await stream.writeSSE({ event: "ending", data: JSON.stringify({ reason: ended }) }).catch(() => {});
      } finally { controller.abort(); leaveDrain?.(); }
    });
  });
  return app;
}
