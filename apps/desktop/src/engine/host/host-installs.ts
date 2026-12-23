import type { HostAgentInstallOutcome, HostAgentRow } from "@zeros/protocol/remote-host-agents";
import type { RemoteAgentProvider, RemoteAgentRow } from "@zeros/protocol/remote-agents";
import { installHostAgent } from "./agent-cli";
import { AgentInstallError, managedAgent } from "./agent-install";
import type { HostAgentInventory } from "./agent-inventory";
import { agentReleases, isInstallableAgent, type InstallableAgent } from "./agent-releases";

type Shown = Pick<HostAgentRow, "installable" | "installing" | "newer" | "lastInstall">;
type Running = { stop: AbortController; percent: number | null; over: Promise<void> };

/** Zeros' own copies of the agents on this computer: one installation per agent at a time, whichever device asked for it. */
export class HostInstalls {
  private readonly running = new Map<InstallableAgent, Running>();
  private readonly last = new Map<InstallableAgent, NonNullable<HostAgentRow["lastInstall"]>>();
  private stopped = false;

  constructor(
    private readonly inventory: Pick<HostAgentInventory, "home" | "invalidate" | "list">,
    private readonly options: { install?: typeof installHostAgent; now?(): number; log?(line: string): void; releases?: typeof agentReleases } = {},
  ) {}

  private releases(provider: InstallableAgent) { return (this.options.releases ?? agentReleases)(provider); }

  /** Starts it, or joins the one that runs. It ends when `allowed` does. False: Zeros has nothing for this system. */
  start(provider: RemoteAgentProvider, allowed: () => boolean): boolean {
    if (this.stopped || !isInstallableAgent(provider) || !this.releases(provider).length) return false;
    if (this.running.has(provider)) return true;
    const stop = new AbortController(), entry: Running = { stop, percent: null, over: Promise.resolve() };
    this.running.set(provider, entry);
    const monitor = setInterval(() => { if (!allowed()) stop.abort(); }, 1_000);
    monitor.unref();
    entry.over = this.run(provider, entry).finally(() => {
      clearInterval(monitor);
      this.running.delete(provider);
    });
    return true;
  }

  private async run(provider: InstallableAgent, entry: Running): Promise<void> {
    let outcome: HostAgentInstallOutcome | "cancelled";
    try {
      const { replaced } = await (this.options.install ?? installHostAgent)(provider, { home: this.inventory.home, signal: entry.stop.signal, progress: percent => { entry.percent = percent; } });
      outcome = replaced ? "updated" : "installed";
    } catch (error) { outcome = error instanceof AgentInstallError ? error.failure : "failed"; }
    entry.percent = null;
    (this.options.log ?? console.error)(`Host agent ${provider}: installation ended, ${outcome}`);
    this.inventory.invalidate();
    // Whoever reads the outcome finds the agent as it is now.
    if (!this.stopped) await this.inventory.list().catch(() => undefined);
    if (outcome !== "cancelled") this.last.set(provider, { outcome, at: (this.options.now ?? Date.now)() });
  }

  cancel(provider: RemoteAgentProvider): boolean {
    const entry = isInstallableAgent(provider) ? this.running.get(provider) : undefined;
    entry?.stop.abort();
    return !!entry;
  }

  /** What an app that asks about installations is told beside `row`. */
  async shown({ provider, runtime }: RemoteAgentRow): Promise<Shown> {
    if (!isInstallableAgent(provider)) return { installable: false };
    const [newest] = this.releases(provider), entry = this.running.get(provider), lastInstall = this.last.get(provider);
    // A program the owner chose by hand stays in use whatever is installed beside it.
    const installable = !!newest && runtime?.source !== "override";
    const own = installable && runtime?.source === "managed" ? await managedAgent(this.inventory.home, provider) : undefined;
    return { installable, ...(entry && !entry.stop.signal.aborted && { installing: { percent: entry.percent } }),
      ...(own && own.release.version !== newest!.version && { newer: newest!.version }), ...(lastInstall && { lastInstall }) };
  }

  get activeForUpdate(): boolean { return this.running.size > 0; }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const { stop } of this.running.values()) stop.abort();
    await Promise.all([...this.running.values()].map(({ over }) => over));
  }
}
