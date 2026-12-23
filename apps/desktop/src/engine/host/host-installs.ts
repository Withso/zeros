import { readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { HostAgentInstallOutcome, HostAgentRow } from "@zeros/protocol/remote-host-agents";
import type { RemoteAgentProvider, RemoteAgentRow } from "@zeros/protocol/remote-agents";
import { installHostAgent } from "./agent-cli";
import { AgentInstallError, agentFolder, managedAgent } from "./agent-install";
import type { HostAgentInventory } from "./agent-inventory";
import { agentReleases, INSTALLABLE_AGENTS, isInstallableAgent, type InstallableAgent } from "./agent-releases";

type Shown = Pick<HostAgentRow, "installable" | "installing" | "newer" | "lastInstall">;
/** How often it looks for a newer version of its own copies: they come with Zeros, so mostly right after it started. */
const LOOK_FIRST_MS = 60_000, LOOK_MS = 60 * 60_000;
/** After a download that failed by itself. */
const AGAIN_MS = 24 * 60 * 60_000;
type Running = { stop: AbortController; percent: number | null; over: Promise<void> };

/** Zeros' own copies of the agents on this computer: one installation per agent at a time, whichever device asked for it. */
export class HostInstalls {
  private readonly running = new Map<InstallableAgent, Running>();
  private readonly last = new Map<InstallableAgent, NonNullable<HostAgentRow["lastInstall"]>>();
  private readonly failedAt = new Map<InstallableAgent, number>();
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly inventory: Pick<HostAgentInventory, "home" | "invalidate" | "list" | "ownerAllows">,
    private readonly options: { install?: typeof installHostAgent; now?(): number; log?(line: string): void } = {},
  ) {}

  /** Starts it, or joins the one that runs. It ends when `allowed` does. False: Zeros has nothing for this system. */
  start(provider: RemoteAgentProvider, allowed: () => boolean): boolean {
    if (this.stopped || !isInstallableAgent(provider) || !agentReleases(provider).length) return false;
    const before = this.running.get(provider);
    if (!before || before.stop.signal.aborted) void this.begin(provider, allowed, true, before?.over);
    return true;
  }

  private begin(provider: InstallableAgent, allowed: () => boolean, asked: boolean, before?: Promise<void>): Promise<void> {
    const stop = new AbortController(), entry: Running = { stop, percent: null, over: Promise.resolve() };
    this.running.set(provider, entry);
    const monitor = setInterval(() => { if (!allowed()) stop.abort(); }, 1_000);
    monitor.unref();
    entry.over = (before ? before.then(() => this.run(provider, entry, asked)) : this.run(provider, entry, asked)).finally(() => {
      clearInterval(monitor);
      if (this.running.get(provider) === entry) this.running.delete(provider);
    });
    return entry.over;
  }

  private async run(provider: InstallableAgent, entry: Running, asked: boolean): Promise<void> {
    let outcome: HostAgentInstallOutcome | "cancelled";
    try {
      const { replaced } = await (this.options.install ?? installHostAgent)(provider, { home: this.inventory.home, signal: entry.stop.signal, progress: percent => { entry.percent = percent; } });
      outcome = replaced ? "updated" : "installed";
    } catch (error) { outcome = error instanceof AgentInstallError ? error.failure : "failed"; }
    entry.percent = null;
    // Taken back once, it isn't tried again by itself, also after a restart. A press still tries.
    if (outcome === "not-started") await writeFile(this.refused(provider), agentReleases(provider)[0]!.version, { mode: 0o600 }).catch(() => undefined);
    else if (outcome === "installed" || outcome === "updated") await rm(this.refused(provider), { force: true }).catch(() => undefined);
    if (!asked && outcome !== "updated") this.failedAt.set(provider, this.now());
    (this.options.log ?? console.error)(`Host agent ${provider}: installation ended, ${outcome}`);
    this.inventory.invalidate();
    // Whoever reads the outcome finds the agent as it is now.
    if (!this.stopped) await this.inventory.list().catch(() => undefined);
    if (asked && outcome !== "cancelled") this.last.set(provider, { outcome, at: this.now() });
  }

  private now() { return (this.options.now ?? Date.now)(); }
  private refused(provider: InstallableAgent) { return join(dirname(dirname(dirname(agentFolder(this.inventory.home, provider, agentReleases(provider)[0]!)))), `${provider}.refused`); }

  /** Updates Zeros' own copies by itself, for as long as this host runs. `works`: a turn of that agent runs. */
  keepCurrent(works: (provider: InstallableAgent) => boolean): void {
    const look = (after: number) => {
      this.timer = setTimeout(() => void this.updateIdle(works).catch(() => undefined).finally(() => { if (!this.stopped) look(LOOK_MS); }), after);
      this.timer.unref();
    };
    look(LOOK_FIRST_MS);
  }

  /** One after the other, only copies of Zeros' own that the owner allows and nobody uses now. */
  async updateIdle(works: (provider: InstallableAgent) => boolean): Promise<void> {
    for (const provider of INSTALLABLE_AGENTS) {
      const allowed = () => !this.stopped && this.inventory.ownerAllows(provider);
      const row = this.stopped ? undefined : (await this.inventory.list()).agents.find(agent => agent.provider === provider);
      const newer = row && (await this.shown(row)).newer;
      if (!newer || !allowed() || works(provider) || this.running.has(provider)) continue;
      if (this.now() - (this.failedAt.get(provider) ?? -Infinity) < AGAIN_MS || await readFile(this.refused(provider), "utf8").catch(() => null) === newer) continue;
      await this.begin(provider, allowed, false);
    }
  }

  cancel(provider: RemoteAgentProvider): boolean {
    const entry = isInstallableAgent(provider) ? this.running.get(provider) : undefined;
    entry?.stop.abort();
    return !!entry;
  }

  /** What an app that asks about installations is told beside `row`. */
  async shown({ provider, runtime }: RemoteAgentRow): Promise<Shown> {
    if (!isInstallableAgent(provider)) return { installable: null };
    const [newest] = agentReleases(provider), entry = this.running.get(provider), lastInstall = this.last.get(provider);
    // A program the owner chose by hand stays in use whatever is installed beside it.
    const installable = newest && runtime?.source !== "override" ? newest.version : null;
    const own = installable && runtime?.source === "managed" ? await managedAgent(this.inventory.home, provider) : undefined;
    return { installable, ...(entry && !entry.stop.signal.aborted && { installing: { percent: entry.percent } }),
      ...(own && installable && own.release.version !== installable && { newer: installable }), ...(lastInstall && { lastInstall }) };
  }

  get activeForUpdate(): boolean { return this.running.size > 0; }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const { stop } of this.running.values()) stop.abort();
    await Promise.all([...this.running.values()].map(({ over }) => over));
  }
}
