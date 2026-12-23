import type { HostUpdate, HostUpdateChange } from "@zeros/protocol/remote-host-update";
import { OperationCatalogSchema } from "@zeros/protocol/remote-operation-catalog";
import { RemoteRefusedError } from "./remote-unavailable";

interface Host {
  catalog(hostId: string): Promise<{ ok: boolean; reason?: string; result?: unknown }>;
  show(hostId: string): Promise<HostUpdate>;
  change(hostId: string, operation: HostUpdateChange): Promise<void>;
}

/** Zeros itself on another computer, for whoever may manage its agents. */
export class RemoteHostUpdate {
  constructor(private readonly host: Host) {}

  /** "none": nothing there says or installs it, as on a Mac opened through its own app or with an older Zeros. */
  async show(hostId: string): Promise<HostUpdate | "none"> {
    const listed = await this.host.catalog(hostId);
    if (!listed.ok && listed.reason !== "not-available") throw new RemoteRefusedError(listed.reason ?? "refused");
    const operations = listed.ok ? OperationCatalogSchema.parse(listed.result).operations : [];
    return operations.some(({ operation, state }) => operation === "hostUpdate.show" && state === "available") ? this.host.show(hostId) : "none";
  }

  start(hostId: string): Promise<void> { return this.host.change(hostId, "hostUpdate.start"); }
  cancel(hostId: string): Promise<void> { return this.host.change(hostId, "hostUpdate.cancel"); }
}
