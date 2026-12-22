import { createHash, randomUUID } from "node:crypto";
import { canonicalRemoteOperationInput, RemoteGrantSchema } from "@zeros/protocol/remote-host";
import { HostAdapter } from "../adapter";
import type { HostAccessDirectory } from "../workspace-access";
import { HostWorkspaceBindings } from "../bindings";
import { HostReceiptLedger } from "../receipt-ledger";
import { checkout } from "./host-checkout-fixture";

export const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export async function gitHost(access?: HostAccessDirectory) {
  const c = await checkout({ publishing: false });
  const { hostId, profileId, controllerId, workspaceId } = c.scope;
  const first = { hostId, profileId, controllerId, grantEpoch: 1 };
  const other = { ...first, controllerId: randomUUID() };
  const binding = { hostId, profileId, workspaceId, repositoryId: "web", nativeWorkspaceId: c.nativeWorkspaceId };
  new HostWorkspaceBindings(c.host.hostDb).create(binding);
  const destination = { kind: "workspace" as const, hostId, workspaceId };
  for (const device of [first, other]) {
    c.host.hostDb.prepare(`INSERT INTO host_controllers (controller_id, host_id, profile_id, credential_kind,
      secret_hash, grant_epoch, repositories, issued_at) VALUES (?, ?, ?, 'fixture', ?, 1, '{}', 1)`)
      .run(device.controllerId, hostId, profileId, digest(device.controllerId));
  }
  const consent = (device = first) => c.host.hostDb.prepare(
    "INSERT INTO host_device_consents VALUES (?, 'untracked-files', 1, 1)").run(device.controllerId);
  function connect() {
    const ledger = new HostReceiptLedger(c.host.hostDb, c.host.bootId);
    const adapter = new HostAdapter({
      hostId, profileId, ledger, access, port: c.port, bindings: new HostWorkspaceBindings(c.host.hostDb), digest,
      grant: id => RemoteGrantSchema.parse({ hostId, profileId, controllerId: id, epoch: 1, issuedAt: 1,
        repositories: { web: ["read", "edit", "commit-local", "create-workspace", "run-agent", "terminal"] } }),
      publish: () => {},
    });
    return { ledger, adapter };
  }
  let connection = connect();
  const restart = () => { c.reopen(); connection = connect(); };
  const run = (operation: string, params: unknown, principal = first, operationId: string = randomUUID()) => {
    const unsigned = { operationId, operation, principal, destination: operation === "workspace.createFromBranch"
      ? { kind: "repository" as const, hostId, repositoryId: "web" } : destination };
    const payloadDigest = digest(canonicalRemoteOperationInput(unsigned, params));
    return connection.adapter.operate(principal, { ...unsigned, payloadDigest }, params);
  };
  return { c, first, other, consent, run, restart, get adapter() { return connection.adapter; }, get ledger() { return connection.ledger; } };
}
