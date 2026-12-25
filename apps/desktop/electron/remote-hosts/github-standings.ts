import { z } from "zod";
import { REMOTE_GITHUB_STANDING_MS, RemoteGithubSwitchSchema } from "@zeros/protocol/remote-github";
import type { HostGithubRepository } from "@zeros/protocol/remote-host-github";
import type { MachineGithub } from "../../shared/remote-github-confirmation";
import type { MachineRequest } from "./device-registration";
import type { GithubDialog } from "./github-dialog";

export interface GithubStandingsDeps {
  hosts: {
    connected(): string[];
    /** Null: not the person's own, or too old to keep a permission. Undefined: away, or it hasn't said yet. */
    show(hostId: string): Promise<HostGithubRepository[] | null | undefined>;
    /** Null ends all of them there. */
    allow(hostId: string, project: string | null): Promise<boolean>;
    agreed(hostId: string, repository: HostGithubRepository, ask?: GithubDialog | "shown"): Promise<boolean>;
  };
  /** Zeros' server, never as another account than the one that began. */
  request: MachineRequest;
  /** Over the app's window as it stands now. */
  ask(): GithubDialog;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
}

const SWITCH = "/v1/remote-hosts/github", ConnectionSchema = z.object({ connected: z.boolean(), login: z.string().max(100).optional() });
const DAY_MS = 24 * 60 * 60_000;
/** Nobody reads the question in less. */
const READ_MS = 2_000;
/** The list comes a moment after a computer was added: it connects first, and says whose it is. */
const FIRST_LIST_MS = 15_000, LOOK_MS = 500;

/**
 * GitHub for `git` and `gh` on the person's own computers. This device signs their word for each repository there that
 * they agreed to, and again each day, so that it ends by itself only on a computer that no app of theirs reaches any more.
 * What a repository there is called is that computer's word, so a name counts only once the person has seen it.
 */
export class GithubStandings {
  private readonly runs = new Map<string, { again: boolean; done: Promise<void> }>();
  /** Looked at since that computer connected, or since GitHub works at all. */
  private readonly seen = new Set<string>();
  private worked = true;
  private readonly added = new Map<string, HostGithubRepository[]>();
  private daily: NodeJS.Timeout | undefined;

  constructor(private readonly deps: GithubStandingsDeps) {}

  /** That computer connected, or said whose it is and what is there. */
  connected(hostId: string): Promise<void> {
    this.daily ??= setInterval(() => { for (const id of this.deps.hosts.connected()) void this.connected(id); }, DAY_MS / 4).unref();
    for (const key of this.seen) if (key.startsWith(`${hostId}/`)) this.seen.delete(key);
    const running = this.runs.get(hostId);
    if (running) {
      running.again = true;
      return running.done;
    }
    const run = { again: true, done: Promise.resolve() };
    this.runs.set(hostId, run);
    return run.done = (async () => {
      while (run.again) {
        run.again = false;
        await this.renew(hostId).catch(() => {});
      }
      this.runs.delete(hostId);
    })();
  }

  private async renew(hostId: string): Promise<void> {
    const soon = this.now() + REMOTE_GITHUB_STANDING_MS - DAY_MS, there = await this.deps.hosts.show(hostId), agreed: HostGithubRepository[] = [];
    for (const row of there ?? []) if ((row.until === null || row.until < soon || row.answer === "ended") && await this.deps.hosts.agreed(hostId, row)) agreed.push(row);
    if (agreed.length && await this.enabled().catch(() => true)) await this.allow(hostId, agreed);
  }

  private async allow(hostId: string, rows: readonly HostGithubRepository[]): Promise<void> {
    for (const { project } of rows) await this.deps.hosts.allow(hostId, project);
  }

  /** The person works in a repository there. The first time they are asked about it, over their window. */
  async used(hostId: string, repositoryId: string): Promise<void> {
    const key = `${hostId}/${repositoryId}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    const row = (await this.deps.hosts.show(hostId))?.find(row => row.repositoryId === repositoryId);
    if (!row) return;
    if (await this.deps.hosts.agreed(hostId, row)) return row.until === null ? this.connected(hostId) : undefined;
    // It works there already, by their yes on another device.
    if (row.until !== null && row.answer !== "ended") return;
    if (await this.works().catch(() => false) && await this.deps.hosts.agreed(hostId, row, this.question())) await this.allow(hostId, [row]);
  }

  /** It comes over what they were doing. The Enter of their next message is no Cancel, which would be kept. */
  private question(): GithubDialog {
    const ask = this.deps.ask(), from = this.now();
    return async (...about) => {
      const yes = await ask(...about);
      if (!yes && this.now() - from < READ_MS) throw new Error("not read");
      return yes;
    };
  }

  /** What a computer that was just added may use, for the dialog that added it. Nothing counts before {@link shown}. */
  async first(hostId: string): Promise<string[]> {
    if (!await this.works().catch(() => false)) return [];
    const until = this.now() + FIRST_LIST_MS;
    for (;;) {
      const there = await this.deps.hosts.show(hostId);
      if (there) {
        this.added.set(hostId, there);
        return [...new Set(there.map(row => row.project))];
      }
      if (there === null || this.now() >= until) return [];
      await (this.deps.wait ?? (ms => new Promise(resolve => { setTimeout(resolve, ms); })))(LOOK_MS);
    }
  }

  /** The person saw those names. */
  async shown(hostId: string): Promise<void> {
    const rows = this.added.get(hostId) ?? [], agreed: HostGithubRepository[] = [];
    this.added.delete(hostId);
    for (const row of rows) if (await this.deps.hosts.agreed(hostId, row, "shown")) agreed.push(row);
    await this.allow(hostId, agreed);
  }

  async state(): Promise<MachineGithub> {
    const [enabled, { status, data }] = await Promise.all([this.enabled(), this.deps.request("GET", "/v1/github/connection")]);
    const { connected, login = null } = status === 200 ? ConnectionSchema.parse(data) : { connected: false };
    const works = enabled && connected;
    if (works && !this.worked) this.seen.clear();
    this.worked = works;
    return { enabled, connected, login };
  }

  async set(on: boolean): Promise<MachineGithub> {
    const enabled = this.answer(await this.deps.request(on ? "PUT" : "DELETE", SWITCH));
    // Zeros refuses from here on. A computer that hears it now ends what it holds without waiting for that.
    for (const hostId of this.deps.hosts.connected()) void (enabled ? this.connected(hostId) : this.deps.hosts.allow(hostId, null));
    return this.state();
  }

  private async enabled(): Promise<boolean> { return this.answer(await this.deps.request("GET", SWITCH)); }

  private async works(): Promise<boolean> {
    const { enabled, connected } = await this.state();
    return enabled && connected;
  }

  private answer({ status, data }: Awaited<ReturnType<MachineRequest>>): boolean {
    if (status !== 200) throw new Error("no answer");
    return RemoteGithubSwitchSchema.parse(data).enabled;
  }

  private now(): number { return (this.deps.now ?? Date.now)(); }
}
