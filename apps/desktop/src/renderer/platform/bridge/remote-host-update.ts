import type { HostUpdate, HostUpdateChange } from "@zeros/protocol/remote-host-update";
import { OperationCatalogSchema } from "@zeros/protocol/remote-operation-catalog";
import { RemoteRefusedError } from "./remote-unavailable";

interface Host {
  catalog(hostId: string): Promise<{ ok: boolean; reason?: string; result?: unknown }>;
  show(hostId: string): Promise<HostUpdate>;
  change(hostId: string, operation: HostUpdateChange): Promise<void>;
}

/** Whether the computer that gave this catalogue answers `operation`. */
export function listsHostRead(listed: Awaited<ReturnType<Host["catalog"]>>, operation: string): boolean {
  if (!listed.ok && listed.reason !== "not-available") throw new RemoteRefusedError(listed.reason ?? "refused");
  return listed.ok && OperationCatalogSchema.parse(listed.result).operations.some(row => row.operation === operation && row.state === "available");
}

/** Zeros itself on another computer, for whoever may manage its agents. */
export class RemoteHostUpdate {
  constructor(private readonly host: Host) {}

  /** "none": nothing there says or installs it, as on a Mac opened through its own app or with an older Zeros. */
  async show(hostId: string): Promise<HostUpdate | "none"> {
    return listsHostRead(await this.host.catalog(hostId), "hostUpdate.show") ? this.host.show(hostId) : "none";
  }

  start(hostId: string): Promise<void> { return this.host.change(hostId, "hostUpdate.start"); }
  cancel(hostId: string): Promise<void> { return this.host.change(hostId, "hostUpdate.cancel"); }
}
