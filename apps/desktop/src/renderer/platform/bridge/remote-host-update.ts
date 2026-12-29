import type { HostUpdate, HostUpdateChange } from "@zeros/protocol/remote-host-update";
import { OperationCatalogSchema } from "@zeros/protocol/remote-operation-catalog";
import { RemoteRefusedError } from "./remote-unavailable";

interface Host {
  catalog(hostId: string): Promise<{ ok: boolean; reason?: string; result?: unknown }>;
  show(hostId: string, includeBlockers: boolean): Promise<HostUpdate>;
  change(hostId: string, operation: HostUpdateChange): Promise<void>;
}

/** What the computer that gave this catalogue announces. One from before there was a catalogue announces nothing. */
export function hostOffers(listed: Awaited<ReturnType<Host["catalog"]>>): ReadonlySet<string> {
  if (!listed.ok && listed.reason !== "not-available") throw new RemoteRefusedError(listed.reason ?? "refused");
  return new Set(listed.ok ? OperationCatalogSchema.parse(listed.result).operations.flatMap(row => row.state === "available" ? [row.operation] : []) : []);
}

/** Whether that computer takes this operation in this revision or a later one. */
export function takesRevision(listed: Awaited<ReturnType<Host["catalog"]>>, operation: string, revision: number): boolean {
  const catalog = listed.ok ? OperationCatalogSchema.safeParse(listed.result).data : undefined;
  return !!catalog?.operations.some(row => row.operation === operation && row.state === "available" && row.revision >= revision);
}

export const listsHostRead = (listed: Awaited<ReturnType<Host["catalog"]>>, operation: string): boolean => hostOffers(listed).has(operation);

/** Zeros itself on another computer, for whoever may manage its agents. */
export class RemoteHostUpdate {
  constructor(private readonly host: Host) {}

  /** "none": nothing there says or installs it, as on a Mac opened through its own app or with an older Zeros. */
  async show(hostId: string, details = false): Promise<HostUpdate | "none"> {
    const listed = await this.host.catalog(hostId);
    if (!listsHostRead(listed, "hostUpdate.show")) return "none";
    return this.host.show(hostId, details && takesRevision(listed, "hostUpdate.show", 2));
  }

  start(hostId: string): Promise<void> { return this.host.change(hostId, "hostUpdate.start"); }
  cancel(hostId: string): Promise<void> { return this.host.change(hostId, "hostUpdate.cancel"); }
}
