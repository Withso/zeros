import type { HostUpdate } from "@zeros/protocol/remote-host-update";

export interface ComputersFollowDeps {
  hosts: {
    connected(): string[];
    /** Zeros on the person's own computer. Null: not theirs, or it takes no request without a press. */
    show(hostId: string): Promise<HostUpdate | null>;
    follow(hostId: string): Promise<void>;
  };
  /** This app's version. */
  app(): string;
  newer(candidate: string, baseline: string): boolean;
}

/** A computer that heard it looks for its new version for a while. Then it hears it again. */
const LOOK_MS = 60 * 60_000;

/** Tells the person's own computers when this app is newer than they are, so that nobody has to press Update there. Each decides for itself when, and whether at all. */
export class ComputersFollow {
  private hourly: NodeJS.Timeout | undefined;

  constructor(private readonly deps: ComputersFollowDeps) {}

  /** That computer connected, or said whose it is. */
  async connected(hostId: string): Promise<void> {
    this.hourly ??= setInterval(() => { for (const id of this.deps.hosts.connected()) void this.look(id); }, LOOK_MS).unref();
    await this.look(hostId);
  }

  private async look(hostId: string): Promise<void> {
    try {
      const there = await this.deps.hosts.show(hostId);
      if (there?.state === "idle" && this.deps.newer(this.deps.app(), there.version)) await this.deps.hosts.follow(hostId);
    } catch { /* The next look asks again. */ }
  }
}
