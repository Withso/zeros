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
import { composeMacHost } from "./mac-host";
import { openMacLedger } from "./mac-ledger";
import type { ProjectSelection } from "./mac-workspaces";
import { hostProfileLayout } from "./profile";
import { HostRepositories } from "./repositories";

type Options = {
  data: string; profileKey: Buffer; ports: LocalEnginePorts;
  accountId: string; base: string; origin: string; signal: AbortSignal;
  projects(): ProjectSelection;
  request(path: string, body: unknown): Promise<{ status: number; data: unknown }>;
};

const machines = "/v1/remote-hosts/machines";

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
    tripwire.addHostKeys(keys);
    tripwire.useRuntime(runtimeDir);
    const enrolled = new HostDirectoryStore(db).read();
    if (!enrolled) {
      await enrollHost(db, identity, signer, {
        accountId, base, machineRequest(method, path, body) {
          if (!current() || method !== "POST" || path !== machines) throw new Error("Enrollment unavailable");
          return options.request(path, body);
        },
      }, { organizationId: null, name: hostname().replace(/[^\p{L}\p{N} ._-]/gu, "").trim().slice(0, 64) || "Mac" });
    } else if (enrolled.origin !== base ||
      (enrolled.directory && (enrolled.directory.machine.kind !== "personal" || enrolled.directory.machine.ownerId !== accountId))) {
      throw new Error("This Mac belongs to another account.");
    }
    signal.throwIfAborted();
    const saved = ledger.room();
    if (saved) tripwire.add("room key", saved.key);
    let accept!: () => void, reject!: (reason: Error) => void;
    const ready = new Promise<void>((yes, no) => { accept = yes; reject = no; });
    const connector = connect({
      signal, origin, directoryOrigin: base, saved,
      ready: accept,
      issuer: (action, body) => {
        signal.throwIfAborted();
        return options.request("/v1/remote-hosts/relay/" + action, body);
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
          db, identity, signer, bootId, runtimeDir, accountId, ports, tripwire, askDirectory,
          currentAccount: () => current() ? accountId : null, projects: () => options.projects(),
          relay: controllers => ingress = new RelayIngress({
            db, controllers, link, token, roomId, roomKey, invitationKey: keys.invitationKey, enabled: true, environment: "staging",
          }),
        });
        await host.start();
      },
      async publish() {
        if (!host || !ingress || !current()) throw new Error("Not serving");
        await ingress.publish();
        if (channel || !current()) return;
        for (let n = 0; !active() && n < 100; ++n) await wait(100, undefined, { signal });
        requireLive();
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
        if (current()) unregister = registerMacHost(data, identity);
      },
    });
    const ended = connector.ended.finally(async () => {
      reject(new Error("The connector stopped"));
      await close();
    });
    return { ready, ended, refresh: () => host?.refresh() };
  } catch (error) {
    await close();
    throw error;
  }
}
