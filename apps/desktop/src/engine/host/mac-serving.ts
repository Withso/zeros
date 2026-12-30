import { rmSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { hostname } from "node:os";
import type { LocalEnginePorts } from "../local-orchestration/engine-ports";
import { RelayIngress } from "../transport/relay-ingress";
import { createHostAdmin, type RelayPairingAdmin } from "./admin";
import { HostAdminChannel } from "./admin-channel";
import { HostCredentialTripwire } from "./credential-sources";
import { macAdminRoot, prepareMacAdmin, registerMacHost } from "./direct-registration";
import { HostDirectoryStore } from "./directory-store";
import { enrollHost } from "./enrollment";
import { openMacConnector } from "./mac-connector";
import { macDevices } from "./mac-devices";
import { composeMacHost, macUploads } from "./mac-host";
import { macProfile, openMacLedger } from "./mac-ledger";
import { MacRefusedError, type MacRefusal } from "../../../shared/mac-access";
import type { ProjectSelection } from "./mac-workspaces";
import { MachineRemovedError, nameRoom, NamedRoom } from "./named-room";
import { hostProfileLayout } from "./profile";
import { promptQueueKey } from "./prompt-queue";
import { SqlitePromptStore } from "./prompt-store";
import { issuerPost } from "./issuer-post";
import { signedRequest } from "./relay-room";
import { ACCOUNT_RELAY } from "../../cli-place";
import { HostRepositories } from "./repositories";

type Options = {
  data: string; profileKey: Buffer; ports: LocalEnginePorts;
  accountId: string; base: string; origin: string; signal: AbortSignal;
  recoveredHosts?: Set<string>;
  projects(): ProjectSelection;
  /** The switch was pressed: only then is this Mac added to the account. */
  pressed: boolean;
  /** The account's owner removed this Mac while it was serving. */
  removed(): void;
  /** Who may open it, from here until it has ended. */
  opened?(devices: ReturnType<typeof macDevices>): void;
  devicesChanged?(): void;
  request(path: string, body: unknown): Promise<{ status: number; data: unknown; code?: string }>;
};

const machines = "/v1/remote-hosts/machines";
/** Without any answer for this long, whoever turned remote access on is told that this Mac isn't reachable yet. */
const SILENT_MS = 30_000;

/** This account's Mac as Zeros lists it, while nothing here serves. Null: it never had remote access on. */
export function readMacHostId({ data, profileKey, accountId }: Pick<Options, "data" | "profileKey" | "accountId">) {
  if (!macProfile(data, accountId).exists) return null;
  const ledger = openMacLedger(data, accountId, profileKey);
  try { return ledger.identity.hostId; } finally { ledger.close(); }
}

export function readMacDevices({ data, profileKey, accountId }: Pick<Options, "data" | "profileKey" | "accountId">, remove?: string) {
  if (!macProfile(data, accountId).exists) return { machineId: null, devices: [] };
  const ledger = openMacLedger(data, accountId, profileKey);
  try { return macDevices(ledger.db, ledger.identity)(remove); } finally { ledger.close(); }
}

/**
 * Gives this Mac's Relay room back, once it serves nothing any more. The
 * room's id and key stay, so paired devices find it again under both, unless
 * the Mac was `removed`: then their access ends here too.
 */
export async function releaseMacRoom({ data, profileKey, accountId, request, signal, removed }: Pick<Options, "data" | "profileKey" | "accountId" | "request" | "signal"> & { removed: boolean }) {
  if (!macProfile(data, accountId).exists) return;
  const ledger = openMacLedger(data, accountId, profileKey);
  try {
    if (removed) new HostDirectoryStore(ledger.db).release(Date.now());
    // Nobody can finish them now. A device that comes back sends such a file from the start.
    try { rmSync(macUploads(ledger.layout.root), { recursive: true, force: true }); } catch { /* The next start clears them after a day. */ }
    // Switching access off leaves running replies with Local. A plain
    // shutdown keeps the room and the queue rows for restart recovery.
    try {
      const prompts = new SqlitePromptStore(ledger.db);
      for (const chat of prompts.load()) {
        if (chat.active) prompts.save(promptQueueKey(chat), chat.waiting.length ? { ...chat, active: undefined } : null, []);
      }
    } catch { /* An unavailable queue must not prevent releasing the room. */ }
    const room = ledger.room();
    if (!room || room.expired) return;
    const { roomId, slot, origin } = room;
    // Only a recovery pass outlives the room: a device without one would have to be paired again.
    const now = Date.now();
    if (ledger.db.prepare(`SELECT 1 FROM host_controllers c WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)
      AND NOT EXISTS (SELECT 1 FROM host_relay_routes r WHERE r.controller_id = c.controller_id AND r.room_id = ?
        AND r.scope = 'recovery' AND r.revoked = 0 AND r.expires_at > ?)`).get(now, roomId, now)) return;
    const reply = await request("/v1/remote-hosts/relay/remove", { roomId, slot });
    if (reply.status !== 200) return;
    const signed = signedRequest.parse(reply.data).request;
    signal.throwIfAborted();
    // Without an answer Relay may or may not hold it: switching on asks first, which costs nothing while it does.
    ledger.saveRoom({ ...room, registered: false });
    const { status, body } = await issuerPost(origin, "/issuer/remove", signed, signal);
    await body?.cancel().catch(() => {});
    ledger.saveRoom(status === 204 || status === 404 ? { ...room, registered: false, expired: true } : room);
  } finally { ledger.close(); }
}

/** Tells `zeros host invite` that this Mac isn't reachable yet while nothing serves. The result takes that back. */
export function listUnreachableMac({ data, profileKey, accountId }: Pick<Options, "data" | "profileKey" | "accountId">) {
  const ledger = openMacLedger(data, accountId, profileKey);
  try { return registerMacHost(data, ledger.identity, ledger.layout.root, "other"); } finally { ledger.close(); }
}

export async function startMacServing(options: Options, connect = openMacConnector) {
  const { data, signal, accountId, base, origin, ports } = options;
  signal.throwIfAborted();
  const ledger = openMacLedger(data, accountId, options.profileKey);
  const { db, bootId, identity, signer, layout, keys } = ledger;
  const { root, runtimeDir } = layout;
  const tripwire = new HostCredentialTripwire();
  let host: ReturnType<typeof composeMacHost> | undefined;
  let ingress: RelayIngress | undefined;
  let channel: HostAdminChannel | undefined;
  let cleanup: (() => void) | undefined;
  let unregister: (() => void) | undefined;
  let closed = false;
  let reachableSince: number | undefined;
  let known: string | undefined;
  const devices = macDevices(db, identity, () => host);
  const close = async () => {
    closed = true;
    try { unregister?.(); }
    finally {
      try { await channel?.stop(); }
      finally {
        cleanup?.();
        try { await host?.stop(); }
        finally { tripwire.zero(); ledger.close(); }
      }
    }
  };
  const current = () => !closed && !signal.aborted;
  const active = () => current() && host?.directory.machine?.kind === "personal" && host.directory.machine.id === accountId;
  const requireLive = () => {
    if (!active() || !ingress?.connected) throw new Error("This Mac isn't available.");
    return ingress;
  };
  try {
    options.opened?.(devices);
    unregister = registerMacHost(data, identity, root, "other");
    tripwire.addHostKeys(keys);
    tripwire.useRuntime(runtimeDir);
    const store = new HostDirectoryStore(db), enrolled = store.read();
    if (enrolled && enrolled.origin !== base) throw new Error("This Mac is enrolled elsewhere.");
    let serving = false;
    const named = new NamedRoom({
      signal, removed: () => { if (serving) options.removed(); },
      name() {
        const held = ledger.room();
        return nameRoom({ origin: base, identity, signer, signal, room: held && !held.expired ? held : null });
      },
    });
    if (!enrolled || await named.tell() === "removed") {
      signal.throwIfAborted();
      // Started by itself, a lost Mac would undo its own removal.
      if (!options.pressed) throw new MachineRemovedError();
      if (enrolled) store.release(Date.now());
      await enrollHost(db, identity, signer, {
        accountId, base, async machineRequest(method, path, body) {
          if (!current() || method !== "POST" || path !== machines) throw new Error("Enrollment unavailable");
          const reply = await options.request(path, body);
          if (reply.code === "machine_limit") throw new MacRefusedError("machine-limit");
          return reply;
        },
      }, { organizationId: null, name: hostname().replace(/[^\p{L}\p{N} ._-]/gu, "").trim().slice(0, 64) || "Mac" });
      await named.tell();
    }
    serving = true;
    signal.throwIfAborted();
    const saved = ledger.room();
    if (saved) tripwire.add("room key", saved.key);
    let accept!: () => void, reject!: (reason: Error) => void;
    const ready = new Promise<void>((yes, no) => { accept = yes; reject = no; });
    let settle!: (reason: MacRefusal | null) => void;
    const outcome = new Promise<MacRefusal | null>(resolve => { settle = resolve; });
    const silent = setTimeout(() => settle("other"), SILENT_MS);
    silent.unref();
    void outcome.then(() => clearTimeout(silent));
    const connector = connect({
      signal, origin, directoryOrigin: base, saved,
      ready: accept,
      issuer: async (action, body) => {
        signal.throwIfAborted();
        // The connector's process refuses an answer with anything else in it.
        const machine = named.kept && action !== "remove" ? { machine: { hostId: identity.hostId, profileId: identity.profileId } } : {};
        const { status, data, code } = await options.request("/v1/remote-hosts/relay/" + action, { ...body as object, ...machine });
        if (status === 410 && code === "machine_released") options.removed();
        return { status, data };
      },
      save(record) {
        signal.throwIfAborted();
        tripwire.add("room key", record.key);
        ledger.saveRoom(record);
      },
      async start({ link, token, roomId, roomKey, askDirectory }) {
        signal.throwIfAborted();
        if (host) throw new Error("Already serving");
        tripwire.add("connector token", token);
        host = composeMacHost({
          db, identity, signer, bootId, root, runtimeDir, accountId, ports, tripwire, askDirectory, doubted: () => { void named.tell(); },
          recoveredHosts: options.recoveredHosts,
          currentAccount: () => current() ? accountId : null, projects: () => options.projects(),
          swept: () => {
            const now = JSON.stringify(devices());
            if (now !== known) options.devicesChanged?.();
            known = now;
          },
          relay: controllers => ingress = new RelayIngress({
            db, controllers, link, token, roomId, roomKey, invitationKey: keys.invitationKey, enabled: true, environment: ACCOUNT_RELAY,
          }),
        });
        await host.start();
      },
      async publish() {
        if (!host || !ingress || !current()) throw new Error("Not serving");
        try { await ingress.publish(); } catch { return false; }
        if (channel) return true;
        for (let n = 0; !active() && ingress.connected && n < 100; ++n) await wait(100, undefined, { signal });
        if (!active() || !ingress.connected) return false;
        const relay: RelayPairingAdmin = {
          invite: async () => requireLive().authority.invite(await requireLive().publish()),
          inviting: id => requireLive().authority.inviting(id),
          review: () => requireLive().authority.review(),
          refuse: id => requireLive().authority.cancel(id),
          approve(id, code, approval) {
            const auth = requireLive().authority;
            const offer = auth.review();
            if (offer?.state !== "connected" || !offer.confirmed || offer.pairingId !== id) return "not-confirmed";
            try { return auth.approve(id, code, approval); }
            catch { auth.cancel(offer.invitationId); return "refused"; }
          },
        };
        const repositories = new HostRepositories(db, { profileRoot: root, desktopRoots: [data] });
        cleanup = prepareMacAdmin(root);
        const profileRoot = macAdminRoot(root);
        channel = new HostAdminChannel({
          profileRoot, runtimeDir: hostProfileLayout(profileRoot).runtimeDir, admin: { ...createHostAdmin({ controllers: host.controllers, repositories }), relay },
          macProjects: () => active() && host ? host.port.projectIds() : null,
          status: () => { throw new Error("No desktop access"); },
        });
        await channel.start();
        if (!current()) return false;
        unregister = registerMacHost(data, identity, root);
        reachableSince = performance.now();
        settle(null);
        return true;
      },
      refused(reason) {
        signal.throwIfAborted();
        // A connection that worked once is only lost.
        if (channel) return;
        unregister = registerMacHost(data, identity, root, reason);
        settle(reason);
      },
    });
    const ended = connector.ended.finally(async () => {
      reject(new Error("The connector stopped"));
      settle(null);
      await close();
    });
    return { hostId: identity.hostId, ready, ended, outcome, reachableSince: () => reachableSince, refresh: () => host?.refresh() };
  } catch (error) {
    await close();
    throw error;
  }
}
