import type { RemoteAgentsList } from "@zeros/protocol/remote-agents";

interface Host {
  listeners: Set<() => void>;
  list?: RemoteAgentsList;
  reading?: Promise<void>;
  again?: boolean;
}

/** The agents of each computer with their permission modes and models, read once for every chat that shows them. */
export class RemoteAgentLists {
  private readonly hosts = new Map<string, Host>();

  constructor(private readonly deps: {
    connected(hostId: string): boolean;
    read(hostId: string): Promise<RemoteAgentsList>;
  }) {}

  subscribe(hostId: string, listener: () => void): () => void {
    const host = this.of(hostId);
    host.listeners.add(listener);
    if (!host.list) void this.refresh(hostId);
    return () => host.listeners.delete(listener);
  }

  view(hostId: string): RemoteAgentsList | undefined {
    return this.hosts.get(hostId)?.list;
  }

  /** Keeps the last list when no newer one comes. */
  refresh(hostId: string): Promise<void> {
    const host = this.of(hostId);
    if (!this.deps.connected(hostId)) return Promise.resolve();
    host.again = false;
    return host.reading ??= this.deps.read(hostId).then(list => {
      if (this.hosts.get(hostId) !== host) return;
      host.list = list;
      for (const listener of [...host.listeners]) listener();
    }, () => {}).finally(() => {
      host.reading = undefined;
      if (host.again && this.hosts.get(hostId) === host) return this.refresh(hostId);
    });
  }

  /** Its connection or what it allows changed. */
  changed(hostId: string): void {
    const host = this.hosts.get(hostId);
    // An open read belongs to the access before this change, and comes back empty.
    if (host?.reading) host.again = true;
    else if (host?.listeners.size) void this.refresh(hostId);
  }

  forget(hostId: string): void {
    this.hosts.delete(hostId);
  }

  private of(hostId: string): Host {
    let host = this.hosts.get(hostId);
    if (!host) this.hosts.set(hostId, host = { listeners: new Set() });
    return host;
  }
}
