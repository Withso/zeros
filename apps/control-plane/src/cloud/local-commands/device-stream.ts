import { randomUUID } from "node:crypto";
import type { AuthedUser } from "../../auth.js";
import { HttpError } from "../../authz.js";
import type { NotificationHint } from "../notify-user/store.js";
import { DEVICE_LIVENESS_FEATURE, DEVICE_MAY_HAVE_RUN_FEATURE, DEVICE_SYNC_HINTS_FEATURE, type LocalDeviceBinding } from "./contract.js";
import { DEVICE_HEARTBEAT_MS, DEVICE_HELD_HEARTBEAT_MS, DEVICE_LIVENESS_HEARTBEAT_MS, type CloudLocalDevices } from "./devices.js";
import { localCommandDiagnostic, type LocalChannelCloseReason } from "./diagnostics.js";
import type { CloudLocalDeviceRoutes } from "./routes.js";
import { deviceSignal } from "./signals.js";

const TOKEN_END_MARGIN_MS = 2_000, TOKEN_END_SKEW_MS = 10_000;
const STREAM_FALLBACK_MS = 60_000;
/** With pushes, a stream without required presence rereads at least this often, for inputs no hint covers (a
 * connection's 12-hour window, Hold and entitlement clocks). A stream usually ends at its token's end sooner. */
const STREAM_SAFETY_MS = 10 * 60_000;

/** The route's opt-in headers, or the device topic's options. */
export type DeviceStreamOptions = { notifyTurnKey: boolean; syncWanted: boolean; syncHints: boolean; heldHeartbeat: boolean; mayHaveRun?: boolean };
export type OpenedDeviceStream = { initial: Awaited<ReturnType<CloudLocalDevices["openStream"]>>; held: boolean;
  hold: ReturnType<NonNullable<CloudLocalDeviceRoutes["presenceLease"]>["hold"]> | undefined;
  /** `user`: the stream's person now, where the topic's socket was reauthenticated since the open. */
  close(streamId: string, user?: AuthedUser): Promise<void> };
export type DeviceGateUse = { priority?: boolean; urgent?: (promote: () => void) => void; closing?: boolean };
/** Why a device topic's socket stopped it: its token's end (4002, 4004), its session refused (4001), a deploy's drain,
 * or no answer to its pings. */
export type DeviceStreamStop = "token_end" | "revoked" | "deploy_drain" | "missed_pong";
/** A process lease is configured but could not be written now: a failure that may pass, never a refusal. */
export class DeviceLeaseUnavailable extends Error { constructor() { super("presence_lease_unavailable"); } }

/** The close reason of a stream its device topic's socket stopped, or that the client closed. */
export function stoppedReason(stop: DeviceStreamStop | undefined): LocalChannelCloseReason {
  return stop === "revoked" ? "revoked:session_revoked" : stop ?? "client_closed";
}

/** Writes the device's stream row and takes this process's hold on it, before any event: the route and the device
 * topic open a device's stream alike. A failure (a refused session or registration) is thrown before anything is sent.
 * `signal`: aborted before the row is written, nothing is written. `requireLease`: a lease that cannot be written now
 * throws `DeviceLeaseUnavailable` instead of opening an unheld stream. */
export async function openDeviceStream(deps: CloudLocalDeviceRoutes, user: AuthedUser, identity: LocalDeviceBinding,
  options: { signal?: AbortSignal; requireLease?: boolean } = {}): Promise<OpenedDeviceStream> {
  // The hold is registered before the stream's row is written, so this process's reconciliation never clears it.
  // Without a lease (none configured, or none can be written) the stream renews its presence as before.
  const lease = deps.presenceLease, candidate = randomUUID(), hold = lease?.hold(candidate);
  const processId = lease ? await lease.acquire().catch(() => null) : null;
  if (options.signal?.aborted || lease && !processId && options.requireLease) {
    hold?.release();
    options.signal?.throwIfAborted();
    throw new DeviceLeaseUnavailable();
  }
  let initial: OpenedDeviceStream["initial"];
  const signal = options.signal;
  try { initial = await (signal ? deps.devices.openStream(user, identity, processId, candidate, () => signal.aborted)
    : deps.devices.openStream(user, identity, processId, candidate)); }
  catch (error) { hold?.release(); throw error; }
  const held = Boolean(initial.leased && initial.streamId);
  // Only a confirmed hold is moved to a new lease or repaired by reconciliation; an unleased open is never adopted.
  if (held) hold!.confirm(); else hold?.release();
  // A held row whose close fails is cleared by the lease's next reconciliation.
  const close = async (streamId: string, current = user) => {
    if (held) hold!.release();
    try { await deps.devices.closeStream(current, identity, streamId); }
    catch (error) { if (held) lease!.orphan(); throw error; }
  };
  try { await deps.signals.start(); }
  catch (error) {
    if (initial.streamId) await close(initial.streamId);
    throw error;
  }
  return { initial, held, hold, close };
}

/**
 * A stream's end, after its events or instead of them. `refused`: its socket was refused its session (4001).
 * `run`: the database work, through a device topic's gate.
 */
export async function endDeviceStream(deps: CloudLocalDeviceRoutes, opened: OpenedDeviceStream, reason: LocalChannelCloseReason,
  refused: boolean, user: AuthedUser, run: (work: () => Promise<void>) => Promise<void> = work => work()): Promise<LocalChannelCloseReason> {
  const { initial, held, hold, close } = opened;
  if (!initial.streamId) return reason;
  // The Mac reopens at once, at its token's end or on another replica after a deploy's drain, and its open rewrites the
  // row, so a held stream only drops its hold: the row stays reachable meanwhile. If the Mac never returns, the lease's
  // next reconciliation clears the row's presence, which no hold names any more.
  if (held && (deps.tokenHandoff && reason === "token_end" || reason === "deploy_drain")) { hold!.release(); return reason; }
  // A close as a refused session is refused too, so the lease's reconciliation clears the row's presence instead of
  // one failing write per socket.
  if (held && refused && reason === "revoked:session_revoked") { hold!.release(); deps.presenceLease!.orphan(); return reason; }
  try { await run(() => close(initial.streamId!, user)); return reason; }
  catch { return "error"; }
}

/**
 * The device's events, from `ready` until the stream ends, then its close (or, at a token's end with a held row, the
 * handoff to the Mac's reopen). `user` is read at each use: a device topic's socket may be reauthenticated meanwhile.
 * `tokenEnd` is where the route's stream ends cleanly; a device topic has none, as its socket ends at its own token's.
 */
export async function runDeviceStream(deps: CloudLocalDeviceRoutes, opened: OpenedDeviceStream, input: {
  user(): AuthedUser; identity: LocalDeviceBinding; options: DeviceStreamOptions; tokenEnd: number; signal: AbortSignal;
  aborted(): boolean; write(event: string, data: string): Promise<void>;
  /** A device topic's: its socket's token end now (ms), which moves at each reauthentication. Only a refusal near it is
   * read as that end rather than as a revocation; the socket, not this loop, ends there. */
  tokenEndNow?(): number;
  /** Why an aborted stream ended, where it is not the client's close (DeviceStreamStop). */
  abortedAs?(): DeviceStreamStop | undefined;
  /** How often a stream with pushes rereads for inputs no hint covers; STREAM_SAFETY_MS unless a device topic's says. */
  safetyMs?: number;
  /** A device topic's: database work through the replica's gate (device-gate.ts). `priority`: a delivery to a stream
   * woken by its own device's hint; `urgent` makes it one if that hint arrives while it waits. `closing`: the close,
   * which an abort does not cancel. */
  gate?<T>(work: () => Promise<T>, how?: DeviceGateUse): Promise<T>;
  /** A device topic's: how long to wait before reading again after a failure that may pass, or undefined to end. The
   * route ends instead, and its Mac reconnects. */
  retry?(error: unknown, attempt: number, ready: boolean): number | undefined;
}): Promise<LocalChannelCloseReason> {
  const { initial, held } = opened, { identity, options, tokenEnd, signal, aborted, write } = input, user = input.user;
  const db = <T>(work: () => Promise<T>, how?: DeviceGateUse) => input.gate ? input.gate(work, how) : work();
  const abortedReason = () => stoppedReason(input.abortedAs?.());
  const userId = user().id;
  const openedAt = performance.now();
  let closeReason: LocalChannelCloseReason = "client_closed";
  localCommandDiagnostic({ event: "channel_opened", userId, ...identity });
  let first = true, previousPresence = "", lastHeartbeat = Date.now(), deviceChanged = false, woken = false, targeted = false, askedEachTime = false, waiting = "";
  let beatsSinceRead = 0, failures = 0;
  let snapshot: Awaited<ReturnType<CloudLocalDevices["snapshot"]>> | undefined;
  const unsubscribeDevice = options.syncWanted
    ? deps.signals.deviceChanges(userId, identity.deviceId, () => { deviceChanged = true; }) : undefined;
  // device-sync-hints-v1: each forwarded change is also a `sync` event, so the Mac reads its connections only then.
  // A NOTIFY can be lost while LISTEN reconnects, so a LISTEN session change counts as one.
  const syncHints = !!unsubscribeDevice && deps.syncHints === true && options.syncHints;
  const mayHaveRun = options.mayHaveRun === true && deps.requests?.machineTargets === true;
  const unsubscribeSession = syncHints ? deps.signals.sessionChanged(() => { deviceChanged = true; }) : undefined;
  const sent = new Map<string,string>();
  // Only hints observed by this open stream are queued. The database clock
  // also excludes an older hint delayed across a listener/channel reconnect.
  const pendingNotifications = new Map<string,NotificationHint>();
  const unsubscribe = deps.notifications ? deps.signals.notifications(userId,identity,hint => {
    if (pendingNotifications.size >= 128) pendingNotifications.delete(pendingNotifications.keys().next().value!);
    pendingNotifications.set(`${hint.workspaceId}:${hint.notificationId}`,hint);
  }) : undefined;
  try {
    while (!aborted() && Date.now() < tokenEnd-TOKEN_END_MARGIN_MS) {
      // A heartbeat counts once written: a failed iteration that is retried still sends it.
      const at = Date.now(), heartbeat = at-lastHeartbeat >= STREAM_FALLBACK_MS;
      const waiter = deps.signals.wait(deviceSignal(userId, identity.deviceId),
        Math.max(0, Math.min(STREAM_FALLBACK_MS-(heartbeat ? 0 : at-lastHeartbeat), tokenEnd-TOKEN_END_MARGIN_MS-at)), signal);
      let observedChange = false;
      try {
        observedChange = deviceChanged; deviceChanged = false;
        // With pushes, every input of the snapshot that a hint covers (device and session fences, connected Macs,
        // requests, notifications, security events, a LISTEN reconnect) wakes this stream, so it reads only then.
        // Required presence is renewed by this read, or by the keyed renewal, so it keeps the heartbeat cadence; a
        // stream held by the process lease needs neither. A LISTEN session that is up but not proven to deliver
        // (deliveryProof) reads at every heartbeat, as without pushes.
        const due = heartbeat && beatsSinceRead+1 >= (input.safetyMs ?? STREAM_SAFETY_MS)/STREAM_FALLBACK_MS;
        const renew = !held && deps.push && deps.renewPresence && initial.streamId && heartbeat && snapshot?.presence.presenceRequired;
        let read = !deps.push || !deps.signals.delivering() || !snapshot || woken || observedChange || pendingNotifications.size > 0 || due
          || heartbeat && snapshot.presence.presenceRequired && !renew && !held;
        woken = false;
        // One unit of the topic's gate per delivery: its reads and writes together.
        await db(async () => {
          if (!read && renew) {
            const reachableUntil = await deps.devices.renewPresence(user(), identity, initial.streamId!);
            if (reachableUntil) snapshot = { ...snapshot!, presence: { ...snapshot!.presence, reachableUntil } };
            else read = true;
          }
          if (read) snapshot = await deps.devices.snapshot(user(), identity, initial.streamId ?? undefined, deps.requests?.machineTargets);
          if (!snapshot) throw new Error("device_snapshot_missing");
          const encodedPresence = JSON.stringify(snapshot.presence);
          if (first) {
            await write("ready", JSON.stringify({ ...identity, presence: snapshot.presence,
              heartbeatIntervalMs: !initial.streamId ? DEVICE_HEARTBEAT_MS
                : held && deps.heldHeartbeat && options.heldHeartbeat ? DEVICE_HELD_HEARTBEAT_MS : DEVICE_LIVENESS_HEARTBEAT_MS,
              ...(initial.streamId || syncHints || mayHaveRun ? { features: [...(initial.streamId ? [DEVICE_LIVENESS_FEATURE] : []),
                ...(syncHints ? [DEVICE_SYNC_HINTS_FEATURE] : []), ...(mayHaveRun ? [DEVICE_MAY_HAVE_RUN_FEATURE] : [])] } : {}) }));
            first = false;
          } else if (observedChange || encodedPresence !== previousPresence) await write("presence", encodedPresence);
          if (syncHints && observedChange) await write("sync", "{}");
          previousPresence = encodedPresence;
          if (snapshot.askEachTime && !askedEachTime) await write("ask-each-time", "{}");
          askedEachTime = snapshot.askEachTime;
          if (snapshot.waiting !== waiting) await write("approvals", "{}");
          waiting = snapshot.waiting;
          if (deps.requests && read) {
            const notices = snapshot.hasRequests ? await deps.requests.notices(user(),identity) : [], retained = new Set(notices.map(value => value.requestId));
            for (const [key,prior] of sent) if (!retained.has(key)) {
              if (JSON.parse(prior).state !== "terminal") {
                let terminal;
                try { terminal = await deps.requests.deviceRead(user(),identity,key); }
                catch (error) {
                  if (!(error instanceof HttpError) || error.status !== 404) throw error;
                  terminal = { requestId: key, state: "terminal", outcome: "cancelled" };
                }
                await write("request", JSON.stringify(terminal));
              }
              sent.delete(key);
            }
            for (const notice of notices) {
              const data = JSON.stringify(notice);
              if (sent.get(notice.requestId) === data) continue;
              await write("request", data); sent.set(notice.requestId,data);
            }
          } else if (!deps.requests) sent.clear();
          if (deps.notifications && pendingNotifications.size) {
            // Cleared once read: a failed read that is retried keeps them.
            const hints = [...pendingNotifications.entries()];
            const notifications = await deps.notifications.read(user(),identity,hints.map(([,hint]) => hint),initial.checkedAt,options.notifyTurnKey);
            for (const [key] of hints) pendingNotifications.delete(key);
            for (const notification of notifications) await write("notify", JSON.stringify(notification));
          }
          if (heartbeat) {
            await write("heartbeat", JSON.stringify({ at: new Date().toISOString(), presence: snapshot.presence }));
            lastHeartbeat = at;
          }
          beatsSinceRead = read ? 0 : beatsSinceRead + (heartbeat ? 1 : 0);
        }, { priority: targeted, urgent: promote => { void waiter.wait.then(() => { if (waiter.targeted()) promote(); }); } });
        targeted = false;
        if (!deps.signals.healthy()) { closeReason = "signals_unhealthy"; break; }
        failures = 0;
        await waiter.wait;
        woken = waiter.woken(); targeted = waiter.targeted();
      } catch (error) {
        // A device topic reads again after a failure that may pass (no pool connection in time) instead of ending,
        // which would send its Mac to resubscribe with every other stream that failed alongside it.
        const delay = aborted() || !input.retry ? undefined : input.retry(error, ++failures, !first);
        if (delay === undefined) throw error;
        deviceChanged ||= observedChange;
        await new Promise<void>(resolve => { const timer = setTimeout(resolve, delay); signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true }); });
        woken = true;
      } finally { waiter.dispose(); }
    }
    if (aborted()) closeReason = abortedReason();
    else if (Date.now() >= tokenEnd-TOKEN_END_MARGIN_MS) closeReason = "token_end";
  } catch (error) {
    // The database clock may pass the token's end before this one does.
    const tokenEnded = error instanceof HttpError && error.status === 401 && Date.now() >= (input.tokenEndNow?.() ?? tokenEnd)-TOKEN_END_SKEW_MS;
    // An abort can reject a read waiting for the topic's gate.
    closeReason = aborted() ? abortedReason() : tokenEnded ? "token_end" : "error";
    if (!tokenEnded && !aborted() && error instanceof HttpError && [401,404,409].includes(error.status)) {
      const code = error.status === 401 ? "session_revoked" : "device_registration_changed";
      closeReason = `revoked:${code}`;
      try { await write("revoked", JSON.stringify({ code })); }
      catch { closeReason = aborted() ? "client_closed" : "error"; }
    }
  } finally {
    unsubscribe?.(); unsubscribeDevice?.(); unsubscribeSession?.();
    closeReason = await endDeviceStream(deps, opened, closeReason, aborted(), user(), work => db(work, { closing: true }));
    localCommandDiagnostic({ event: "channel_closed", userId, ...identity, reason: closeReason, secondsOpen: (performance.now()-openedAt)/1000 });
  }
  return closeReason;
}
