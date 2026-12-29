import { readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { HostAgentInstallOutcome, HostAgentRow } from "@zeros/protocol/remote-host-agents";
import type { RemoteAgentProvider, RemoteAgentRow } from "@zeros/protocol/remote-agents";
import { installHostAgent } from "./agent-cli";
import { AgentInstallError, agentFolder, managedAgent } from "./agent-install";
import type { HostAgentInventory } from "./agent-inventory";
import { agentReleases, INSTALLABLE_AGENTS, isInstallableAgent, type InstallableAgent } from "./agent-releases";

type Shown = Pick<HostAgentRow, "installable" | "installing" | "newer" | "lastInstall">;
/** How often it looks for what to install by itself. The versions come with Zeros, so mostly right after it started, and again soon when an agent was at work. */
const LOOK_FIRST_MS = 60_000, LOOK_MS = 60 * 60_000;
/** After a download that failed by itself. While a message waits for it sooner, each time after twice as long. */
const AGAIN_MS = 24 * 60 * 60_000, WAITED_FOR_MS = 5 * 60_000;
/** No program is here that Zeros can run. One that somebody changed isn't among them: a person decides about that. */
const NO_PROGRAM: readonly RemoteAgentRow["unavailable"][number][] = ["not-installed", "untrusted-location", "unsupported-version"];
type Failure = Exclude<HostAgentInstallOutcome, "installed" | "updated">;
type Running = { stop: AbortController; percent: number | null; over: Promise<void> };

/** Zeros' own copies of the agents on this computer: one installation per agent at a time, whichever device asked for it. */
export class HostInstalls {
  private readonly running = new Map<InstallableAgent, Running>();
  private readonly last = new Map<InstallableAgent, NonNullable<HostAgentRow["lastInstall"]>>();
  /** What failed here last. Without `outcome` somebody cancelled it. */
  private readonly failed = new Map<InstallableAgent, { at: number; tries: number; outcome?: Failure }>();
  private timer?: NodeJS.Timeout;
  private stopped = false;

  constructor(
    private readonly inventory: Pick<HostAgentInventory, "home" | "invalidate" | "list" | "ownerAllows">,
    /** `opens`: a turn of that agent is being prepared, which ends when its program becomes another. */
    private readonly options: { install?: typeof installHostAgent; opens?(provider: InstallableAgent): boolean; now?(): number; log?(line: string): void } = {},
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
      const { replaced } = await (this.options.install ?? installHostAgent)(provider, { home: this.inventory.home, signal: entry.stop.signal, progress: percent => { entry.percent = percent; },
        settled: () => this.settled(provider, entry) });
      await this.settled(provider);
      outcome = replaced ? "updated" : "installed";
    } catch (error) { outcome = error instanceof AgentInstallError ? error.failure : "failed"; }
    entry.percent = null;
    // Taken back once, it isn't tried again by itself, also after a restart. A press still tries.
    if (outcome === "not-started") await writeFile(this.refused(provider), agentReleases(provider)[0]!.version, { mode: 0o600 }).catch(() => undefined);
    else if (outcome === "installed" || outcome === "updated") await rm(this.refused(provider), { force: true }).catch(() => undefined);
    if (outcome === "installed" || outcome === "updated") this.failed.delete(provider);
    else this.failed.set(provider, { at: this.now(), tries: (this.failed.get(provider)?.tries ?? 0) + 1, ...(outcome !== "cancelled" && { outcome }) });
    (this.options.log ?? console.error)(`Host agent ${provider}: installation ended, ${outcome}`);
    this.inventory.invalidate();
    // Whoever reads the outcome finds the agent as it is now.
    if (!this.stopped) await this.inventory.list().catch(() => undefined);
    if (asked && outcome !== "cancelled") this.last.set(provider, { outcome, at: this.now() });
  }

  /** A turn takes the program it began with to its end, and the next one the new copy. So this waits until none is just beginning. */
  private async settled(provider: InstallableAgent, entry?: Running): Promise<void> {
    while (!this.stopped && !entry?.stop.signal.aborted && this.options.opens?.(provider)) await sleep(50);
  }

  private now() { return (this.options.now ?? Date.now)(); }
  /** Whether the newest version couldn't take over here before. */
  private async refuses(provider: InstallableAgent): Promise<boolean> { return await readFile(this.refused(provider), "utf8").catch(() => null) === agentReleases(provider)[0]?.version; }
  private refused(provider: InstallableAgent) { return join(dirname(dirname(dirname(agentFolder(this.inventory.home, provider, agentReleases(provider)[0]!)))), `${provider}.refused`); }

  /** Installs and updates Zeros' own copies by itself, for as long as this host runs. `works`: a turn of that agent runs. */
  keepCurrent(works: (provider: InstallableAgent) => boolean): void {
    const look = (after: number) => {
      this.timer = setTimeout(() => void this.updateIdle(works).catch(() => false).then(soon => { if (!this.stopped) look(soon ? LOOK_FIRST_MS : LOOK_MS); }), after);
      this.timer.unref();
    };
    look(LOOK_FIRST_MS);
  }

  /**
   * One after the other, only for agents that the owner allows and that nobody uses now: a newer version of Zeros' own copy, or
   * the first one where the account's own program is signed in. True: one was at work.
   */
  async updateIdle(works: (provider: InstallableAgent) => boolean): Promise<boolean> {
    let busy = false;
    for (const provider of INSTALLABLE_AGENTS) {
      const allowed = () => !this.stopped && this.inventory.ownerAllows(provider);
      const row = this.stopped ? undefined : (await this.inventory.list()).agents.find(agent => agent.provider === provider);
      if (!row || !agentReleases(provider).length || !allowed() || this.running.has(provider)) continue;
      if (!(row.runtime?.source === "installed" && !row.unavailable.length) && !(await this.shown(row)).newer) continue;
      if (this.now() - (this.failed.get(provider)?.at ?? -Infinity) < AGAIN_MS || await this.refuses(provider)) continue;
      if (works(provider)) busy = true;
      else await this.begin(provider, allowed, false);
    }
    return busy;
  }

  /** Whether Zeros brings this agent's program by itself once a message needs it, and why that didn't work so far. */
  async coming({ provider, allowed, runtime, unavailable }: RemoteAgentRow): Promise<NonNullable<RemoteAgentRow["coming"]> | undefined> {
    if (this.stopped || !allowed || !isInstallableAgent(provider) || !agentReleases(provider).length) return undefined;
    if (runtime?.source === "override" || !unavailable.some(reason => NO_PROGRAM.includes(reason))) return undefined;
    const last = this.failed.get(provider), failed = await this.refuses(provider) ? "not-started" : last && (last.outcome ?? "cancelled");
    return failed && !this.running.has(provider) ? { failed } : {};
  }

  /** Somebody sent a message for this agent, which counts for more than that its installation was cancelled before. */
  wanted(provider: RemoteAgentProvider): void {
    if (isInstallableAgent(provider) && this.failed.get(provider)?.outcome === undefined) this.failed.delete(provider);
  }

  /** A message waits for the program of `row`. Asked again for as long as it does. */
  async bring(row: RemoteAgentRow): Promise<void> {
    const { provider } = row, coming = await this.coming(row);
    if (!coming || coming.failed === "not-started" || coming.failed === "cancelled" || !isInstallableAgent(provider) || this.stopped || this.running.has(provider)) return;
    const last = this.failed.get(provider);
    if (last && this.now() - last.at < Math.min(AGAIN_MS, WAITED_FOR_MS * 2 ** (last.tries - 1))) return;
    await this.begin(provider, () => !this.stopped && this.inventory.ownerAllows(provider), false);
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

  get activeForUpdate(): boolean { return this.updateCount > 0; }

  get updateCount(): number {
    return this.running.size;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const { stop } of this.running.values()) stop.abort();
    await Promise.all([...this.running.values()].map(({ over }) => over));
  }
}
