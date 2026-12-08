import { randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { HttpError } from "../../authz.js";
import { isDatabaseUnavailable } from "../../db.js";
import { rateLimit } from "../../ratelimit.js";
import { DEVICE_HELD_HEARTBEAT_HEADER, DEVICE_LIVENESS_FEATURE, DEVICE_SYNC_HINTS_FEATURE, DEVICE_SYNC_HINTS_HEADER, LOCAL_DEVICE_HEADERS, LOCAL_MACHINE_HEADER, LocalDeviceBindingSchema, LocalMachineIdSchema, MAC_MACHINES_FEATURE, LocalDeviceRegistrationSchema, type LocalDeviceBinding } from "./contract.js";
import { LocalMacResultSchema } from "./contract.js";
import { localUnavailable, type CloudLocalCommands } from "./requests.js";
import { CloudLocalDevices, DEVICE_HEARTBEAT_MS, DEVICE_HELD_HEARTBEAT_MS, DEVICE_LIVENESS_HEARTBEAT_MS } from "./devices.js";
import { CloudLocalCommandSignals, deviceSignal } from "./signals.js";
import type { CloudNotifyUser, NotificationHint } from "../notify-user/store.js";
import { NOTIFY_USER_TURN_KEY_HEADER } from "../notify-user/contract.js";
import { localCommandDiagnostic, type LocalChannelCloseReason } from "./diagnostics.js";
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
const TOKEN_END_MARGIN_MS = 2_000, TOKEN_END_SKEW_MS = 10_000;
const STREAM_FALLBACK_MS = 60_000;
/** With pushes, a stream without required presence rereads at least this often, for inputs no hint covers (a
 * connection's 12-hour window, Hold and entitlement clocks). A stream usually ends at its token's end sooner. */
const STREAM_SAFETY_MS = 10 * 60_000;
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
    return c.json(await deps.devices.register(c.get("user"), localUuid(c.req.param("deviceId")), await localBody(c, LocalDeviceRegistrationSchema), machineId));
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
    app.post(`${requestPath}/received`, async c => {
      await localBody(c,empty,true); return c.json(await requests.received(c.get("user"),binding(c),localUuid(c.req.param("requestId"))));
    });
    app.post(`${requestPath}/claim`, async c => {
      const input = await localBody(c,z.object({ decision: z.enum(["approve","deny"]) }).strict());
      return c.json(await requests.claim(c.get("user"),binding(c),localUuid(c.req.param("requestId")),input.decision));
    });
    app.post(`${requestPath}/result`, async c => {
      const input = await localBody(c,z.object({ result: LocalMacResultSchema }).strict());
      return c.json(await requests.result(c.get("user"),binding(c),localUuid(c.req.param("requestId")),input.result));
    });
    app.post(`${requestPath}/ack`, async c => {
      await localBody(c,empty,true); await requests.deviceAck(c.get("user"),binding(c),localUuid(c.req.param("requestId"))); return c.body(null,204);
    });
  }
  app.get(`${path}/events`, async c => {
    const user = c.get("user"), identity = binding(c);
    const includeNotificationTurnKey = c.req.header(NOTIFY_USER_TURN_KEY_HEADER) === "1";
    // The hold is registered before the stream's row is written, so this process's reconciliation never clears it.
    // Without a lease (none configured, or none can be written) the stream renews its presence as before.
    const lease = deps.presenceLease, candidate = randomUUID(), hold = lease?.hold(candidate);
    const processId = lease ? await lease.acquire().catch(() => null) : null;
    let initial: Awaited<ReturnType<CloudLocalDevices["openStream"]>>;
    try { initial = await deps.devices.openStream(user, identity, processId, candidate); }
    catch (error) { hold?.release(); throw error; }
    const held = Boolean(initial.leased && initial.streamId);
    // Only a confirmed hold is moved to a new lease or repaired by reconciliation; an unleased open is never adopted.
    if (held) hold!.confirm(); else hold?.release();
    // A held row whose close fails is cleared by the lease's next reconciliation.
    const close = async (streamId: string) => {
      if (held) hold!.release();
      try { await deps.devices.closeStream(user, identity, streamId); }
      catch (error) { if (held) lease!.orphan(); throw error; }
    };
    try { await deps.signals.start(); }
    catch (error) {
      if (initial.streamId) await close(initial.streamId);
      throw error;
    }
    return streamSSE(c, async stream => {
      const openedAt = performance.now();
      let closeReason: LocalChannelCloseReason = "client_closed";
      localCommandDiagnostic({ event: "channel_opened", userId: user.id, ...identity });
      const controller = new AbortController(); stream.onAbort(() => controller.abort());
      let drained = false;
      const leaveDrain = deps.drain?.enroll(() => { drained = true; controller.abort(); });
      const signal = AbortSignal.any([controller.signal, c.req.raw.signal]);
      let first = true, previousPresence = "", lastHeartbeat = Date.now(), deviceChanged = false, woken = false, beatsSinceRead = 0;
      let snapshot: Awaited<ReturnType<CloudLocalDevices["snapshot"]>> | undefined;
      const unsubscribeDevice = c.req.header(SYNC_WANTED_HEADER) === "1"
        ? deps.signals.deviceChanges(user.id, identity.deviceId, () => { deviceChanged = true; }) : undefined;
      // device-sync-hints-v1: each forwarded change is also a `sync` event, so the Mac reads its connections only then.
      // A NOTIFY can be lost while LISTEN reconnects, so a LISTEN session change counts as one.
      const syncHints = !!unsubscribeDevice && deps.syncHints === true && c.req.header(DEVICE_SYNC_HINTS_HEADER) === "1";
      const unsubscribeSession = syncHints ? deps.signals.sessionChanged(() => { deviceChanged = true; }) : undefined;
      // An access token lives minutes and the session outlives it. The channel
      // ends cleanly just before its token does, so the Mac reconnects with a
      // fresh one; "revoked" is kept for a session that is really gone.
      const expiresAt = user.authentication.tokenExpiresAt, tokenEnd = expiresAt ? expiresAt*1000 : Number.POSITIVE_INFINITY;
      const sent = new Map<string,string>();
      // Only hints observed by this open stream are queued. The database clock
      // also excludes an older hint delayed across a listener/channel reconnect.
      const pendingNotifications = new Map<string,NotificationHint>();
      const unsubscribe = deps.notifications ? deps.signals.notifications(user.id,identity,hint => {
        if (pendingNotifications.size >= 128) pendingNotifications.delete(pendingNotifications.keys().next().value!);
        pendingNotifications.set(`${hint.workspaceId}:${hint.notificationId}`,hint);
      }) : undefined;
      try {
        while (!stream.aborted && !signal.aborted && Date.now() < tokenEnd-TOKEN_END_MARGIN_MS) {
          const heartbeat = Date.now()-lastHeartbeat >= STREAM_FALLBACK_MS;
          if (heartbeat) lastHeartbeat = Date.now();
          const waiter = deps.signals.wait(deviceSignal(user.id, identity.deviceId),
            Math.max(0, Math.min(STREAM_FALLBACK_MS-(Date.now()-lastHeartbeat), tokenEnd-TOKEN_END_MARGIN_MS-Date.now())), signal);
          try {
            const observedChange = deviceChanged; deviceChanged = false;
            // With pushes, every input of the snapshot that a hint covers (device and session fences, connected Macs,
            // requests, notifications, security events, a LISTEN reconnect) wakes this stream, so it reads only then.
            // Required presence is renewed by this read, or by the keyed renewal, so it keeps the heartbeat cadence; a
            // stream held by the process lease needs neither. A LISTEN session that is up but not proven to deliver
            // (deliveryProof) reads at every heartbeat, as without pushes.
            const due = heartbeat && ++beatsSinceRead >= STREAM_SAFETY_MS/STREAM_FALLBACK_MS;
            const renew = !held && deps.push && deps.renewPresence && initial.streamId && heartbeat && snapshot?.presence.presenceRequired;
            let read = !deps.push || !deps.signals.delivering() || !snapshot || woken || observedChange || pendingNotifications.size > 0 || due
              || heartbeat && snapshot.presence.presenceRequired && !renew && !held;
            woken = false;
            if (!read && renew) {
              const reachableUntil = await deps.devices.renewPresence(user, identity, initial.streamId!);
              if (reachableUntil) snapshot = { ...snapshot!, presence: { ...snapshot!.presence, reachableUntil } };
              else read = true;
            }
            if (read) { snapshot = await deps.devices.snapshot(user, identity, initial.streamId ?? undefined); beatsSinceRead = 0; }
            if (!snapshot) throw new Error("device_snapshot_missing");
            const encodedPresence = JSON.stringify(snapshot.presence);
            if (first) {
              await stream.writeSSE({ event: "ready", data: JSON.stringify({ ...identity, presence: snapshot.presence,
                heartbeatIntervalMs: !initial.streamId ? DEVICE_HEARTBEAT_MS
                  : held && deps.heldHeartbeat && c.req.header(DEVICE_HELD_HEARTBEAT_HEADER) === "1" ? DEVICE_HELD_HEARTBEAT_MS : DEVICE_LIVENESS_HEARTBEAT_MS,
                ...(initial.streamId || syncHints ? { features: [...(initial.streamId ? [DEVICE_LIVENESS_FEATURE] : []),
                  ...(syncHints ? [DEVICE_SYNC_HINTS_FEATURE] : [])] } : {}) }) });
              first = false;
            } else if (observedChange || encodedPresence !== previousPresence) await stream.writeSSE({ event: "presence", data: encodedPresence });
            if (syncHints && observedChange) await stream.writeSSE({ event: "sync", data: "{}" });
            previousPresence = encodedPresence;
            if (deps.requests && read) {
              const notices = snapshot.hasRequests ? await deps.requests.notices(user,identity) : [], retained = new Set(notices.map(value => value.requestId));
              for (const [key,prior] of sent) if (!retained.has(key)) {
                if (JSON.parse(prior).state !== "terminal") {
                  let terminal;
                  try { terminal = await deps.requests.deviceRead(user,identity,key); }
                  catch (error) {
                    if (!(error instanceof HttpError) || error.status !== 404) throw error;
                    terminal = { requestId: key, state: "terminal", outcome: "cancelled" };
                  }
                  await stream.writeSSE({ event: "request", data: JSON.stringify(terminal) });
                }
                sent.delete(key);
              }
              for (const notice of notices) {
                const data = JSON.stringify(notice);
                if (sent.get(notice.requestId) === data) continue;
                await stream.writeSSE({ event: "request", data }); sent.set(notice.requestId,data);
              }
            } else if (!deps.requests) sent.clear();
            if (deps.notifications && pendingNotifications.size) {
              const hints = [...pendingNotifications.values()]; pendingNotifications.clear();
              const notifications = await deps.notifications.read(user,identity,hints,initial.checkedAt,includeNotificationTurnKey);
              for (const notification of notifications) await stream.writeSSE({ event: "notify",data: JSON.stringify(notification) });
            }
            if (heartbeat) {
              await stream.writeSSE({ event: "heartbeat", data: JSON.stringify({ at: new Date().toISOString(), presence: snapshot.presence }) });
            }
            if (!deps.signals.healthy()) { closeReason = "signals_unhealthy"; break; }
            await waiter.wait;
            woken = waiter.woken();
          } finally { waiter.dispose(); }
        }
        if (stream.aborted || signal.aborted) closeReason = drained ? "deploy_drain" : "client_closed";
        else if (Date.now() >= tokenEnd-TOKEN_END_MARGIN_MS) closeReason = "token_end";
      } catch (error) {
        // The database clock may pass the token's end before this one does.
        const tokenEnded = error instanceof HttpError && error.status === 401 && Date.now() >= tokenEnd-TOKEN_END_SKEW_MS;
        closeReason = stream.aborted || signal.aborted ? drained ? "deploy_drain" : "client_closed" : tokenEnded ? "token_end" : "error";
        if (!tokenEnded && !stream.aborted && !signal.aborted && error instanceof HttpError && [401,404,409].includes(error.status)) {
          const code = error.status === 401 ? "session_revoked" : "device_registration_changed";
          closeReason = `revoked:${code}`;
          try { await stream.writeSSE({ event: "revoked", data: JSON.stringify({ code }) }); }
          catch { closeReason = stream.aborted || signal.aborted ? "client_closed" : "error"; }
        }
      } finally {
        unsubscribe?.(); unsubscribeDevice?.(); unsubscribeSession?.(); controller.abort();
        // The Mac reopens a token_end stream at once, and its open rewrites the row, so a held stream only drops its hold
        // here. If the Mac never returns, the lease's next reconciliation clears the row it no longer holds.
        if (initial.streamId && held && (deps.tokenHandoff && closeReason === "token_end" || closeReason === "deploy_drain")) hold!.release();
        else if (initial.streamId) {
          try { await close(initial.streamId); }
          catch { closeReason = "error"; }
        }
        localCommandDiagnostic({ event: "channel_closed", userId: user.id, ...identity, reason: closeReason, secondsOpen: (performance.now()-openedAt)/1000 });
        leaveDrain?.();
      }
    });
  });
  return app;
}
