import { join } from "node:path";
import type Database from "better-sqlite3";
import type { RemoteDeviceSigner } from "@zeros/protocol/remote-pairing";
import { RemoteHostTransport, type ControllerListener } from "../transport/remote-host";
import { HostAdapter } from "./adapter";
import { HostAttachments } from "./attachments";
import { HostWorkspaceBindings } from "./bindings";
import { HostCheckoutAttachments } from "./checkout-attachments";
import { HostCheckoutUploads } from "./checkout-uploads";
import { controllerAuthority, type HostControllers } from "./controllers";
import { DirectoryRequests, type AskDirectory } from "./directory-requests";
import { diskFull } from "./file-problem";
import type { HostIdentity } from "./host-db";
import { HostDirectory } from "./host-directory";
import { MacEnginePort } from "./mac-engine-port";
import { HostPairings } from "./pairing";
import { SqlitePromptStore } from "./prompt-store";
import { HostReceiptLedger } from "./receipt-ledger";
import { recordMachinePayer } from "./transcript";
import { watchNames } from "./workspace-names";

type Options = Omit<ConstructorParameters<typeof MacEnginePort>[0], "emit"> & {
  db: Database.Database;
  identity: HostIdentity;
  bootId: string;
  /** This account's own folder on the Mac. */
  root: string;
  runtimeDir: string;
  recoveredHosts?: Set<string>;
  signer: RemoteDeviceSigner;
  askDirectory: AskDirectory;
  relay(controllers: HostControllers): ControllerListener;
  /** Zeros lets no device in here any more, or doesn't answer this Mac: its owner may have removed it. */
  doubted(): void;
  /** Every second while it serves. */
  swept?(): void;
};

/** Half-sent files of paired devices. */
export const macUploads = (root: string) => join(root, "uploads");

/** Attach to the existing profile writer. Only waiting messages need durable
 * text in the remote queue. Finished chats are read directly from Local. */
export function composeMacHost(options: Options) {
  const { db, identity, signer, bootId, root, runtimeDir, accountId } = options;
  const port = new MacEnginePort({ ...options, emit: event => adapter.onAgentEvent(event) });
  const controllers: HostControllers = port.controllers(db, identity, () => directory);
  const directory = HostDirectory.open({ db, identity, signer, devices: controllers });
  if (!directory) throw new Error("This Mac needs its own signed directory.");
  const bindings = new HostWorkspaceBindings(db);
  // A Mac takes no work from other places. Before it does, results there need two rules of the computers: the turn that one begins has the
  // rights of the work it belongs to, never the person's "Always allow", and what can't start is tried again by the minute's look.
  const adapter: HostAdapter = new HostAdapter({
    ...identity, bindings, port, access: directory, grant: id => controllers.grant(id),
    ledger: new HostReceiptLedger(db, bootId), promptStore: new SqlitePromptStore(db), diskFull: () => diskFull(root),
    attachments: new HostAttachments(db, new HostCheckoutAttachments({ uploads: new HostCheckoutUploads(macUploads(root)), proven: at => port.proven(at), ruleBeside: true }), bindings, Date.now, port.chatFiles),
    recordPayer: (turnId, provider) => recordMachinePayer(db, turnId, provider),
    macInterruptions: {
      record: (turnId, reason) => db.prepare("INSERT OR IGNORE INTO host_turn_interruptions (turn_id, reason) VALUES (?, ?)").run(turnId, reason),
      // Local uses the originating operation as the opening message id.
      read: operation => {
        const reason = db.prepare(`SELECT i.reason FROM host_prompt_states s
          JOIN host_turn_interruptions i ON i.turn_id = s.turn_id WHERE s.operation_id = ? AND i.reason <> 'stopped'`).pluck().get(operation);
        return reason === undefined || reason === "restart" || reason === "recovered" ? reason : "unknown";
      },
    },
    publish: (scope, event, routing) => transport.publish(scope, event, routing),
  });
  const transport = new RemoteHostTransport({
    ...identity, bootId, runtimeDir, adapter, directory, authority: controllerAuthority(controllers),
    repositoryApproved: id => port.repositoryApproved(id), binding: id => bindings.get(id),
    admission: { kind: "device", signer, pairings: new HostPairings({ controllers, hostKey: signer.publicKey }),
      relayOnly: true, relay: options.relay(controllers) },
  });

  const requests = new DirectoryRequests(directory, options.askDirectory, { chat: transport, problem: reason => { if (reason === "refused") options.doubted(); } });
  let scheduled = false;
  function observe() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (options.ports.ownerActivity !== observe) return;
      try { adapter.syncMacActivity(port.activity.view()); } catch { /* Retry on the next sweep without blocking Local. */ }
    });
  }
  let previous = "", published = "";
  function refresh() {
    const current = port.bindings();
    const revision = JSON.stringify(current);
    if (revision === previous) return;
    // A Local workspace can precede enrollment or arrive from the window.
    // Bind once and keep the generation across deselection and restart.
    const remember = db.prepare(`INSERT OR IGNORE INTO remote_workspace_access
      (workspace_id, creator_account, owner_account) VALUES (?, ?, ?)`);
    const ready = current.filter(row => {
      try {
        const existing = bindings.get(row.workspaceId);
        if (!existing) bindings.create({ ...identity, ...row });
        else if (existing.nativeWorkspaceId !== row.nativeWorkspaceId || existing.repositoryId !== row.repositoryId) return false;
        remember.run(row.workspaceId, accountId, accountId);
        return true;
      } catch {
        // A failed binding is retried independently at the next sweep.
        return false;
      }
    });
    previous = ready.length === current.length ? revision : "";
    const changed = JSON.stringify(ready);
    if (published === changed) return;
    published = changed;
    for (const id of controllers.activeControllerIds()) controllers.accessChanged(id);
  }

  const names = watchNames(() => port.names(), id => transport.workspaceChanged(id));

  let sweep: NodeJS.Timeout | undefined;
  let sweeping: Promise<unknown> | undefined;
  const checking = new Set<Promise<unknown>>();
  const unsubscribe = controllers.onChange(id => {
    const check = Promise.resolve().then(() => adapter.endTurnsWithoutAccess(id)).catch(() => undefined);
    checking.add(check);
    void check.finally(() => checking.delete(check));
  });
  let { unlisted } = directory;
  directory.onRenewed = () => {
    transport.accessRenewed();
    const before = unlisted;
    ({ unlisted } = directory);
    if (unlisted && !before) options.doubted();
  };
  directory.onChange = ids => { for (const id of ids) controllers.accessChanged(id); };
  return {
    adapter, port, controllers, directory, transport, refresh,
    async start() {
      refresh();
      options.ports.ownerActivity = observe;
      observe();
      adapter.recoverPrompts(!options.recoveredHosts?.has(identity.hostId));
      options.recoveredHosts?.add(identity.hostId);
      requests.start();
      await transport.start();
      sweep = setInterval(() => {
        if (sweeping) return;
        try { refresh(); names(); options.swept?.(); } catch { /* Approval expiry must still run when storage is unavailable. */ }
        observe();
        sweeping = adapter.expirePending()
          .catch(() => undefined).finally(() => { sweeping = undefined; });
      }, 1000);
      sweep.unref();
    },
    async stop() {
      if (options.ports.ownerActivity === observe) delete options.ports.ownerActivity;
      clearInterval(sweep);
      await sweeping;
      unsubscribe();
      adapter.stopQueuedTurns();
      await requests.stop();
      await transport.stop();
      await Promise.allSettled(checking);
    },
  };
}
