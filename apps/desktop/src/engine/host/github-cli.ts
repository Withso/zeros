import { constants } from "node:fs";
import { chmod, copyFile, mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { AgentInstallError, agentExecutable, digestOf, installAgent, installedReleases, type InstallFailure } from "./agent-install";
import { githubCliReleases, type AgentRelease } from "./agent-releases";
import { noSpaceLeft } from "./file-problem";

/** When it is fetched by itself: soon after the start, and after a download that failed, each time after twice as long. */
const FIRST_MS = 60_000, AGAIN_MS = 60 * 60_000, LONGEST_MS = 24 * 60 * 60_000;
/** An agent that hears of a failure tries again at once, and would load it over and over. */
const REST_MS = 60_000;

/**
 * GitHub's own `gh` on a person's own computer, in the one version that Zeros knows: kept beside the agents' programs, and copied
 * into `folder`, as an agent's sandbox hides the first place from its commands.
 */
export class HostGithubCli {
  private readonly stopping = new AbortController();
  private running: Promise<InstallFailure | null> | null = null;
  private timer?: NodeJS.Timeout;
  private newest = false;
  private failed: { failure: InstallFailure; at: number; times: number } | null = null;

  /** `needed`: whether anything here uses GitHub. Somebody who starts `gh` gets it anyway. */
  constructor(private readonly folder: string, private readonly needed: () => boolean, private readonly options: {
    home: string; releases?: readonly AgentRelease[]; log?(line: string): void;
  }) {}

  /** The copy from the last time is there at once, also an older one, and also without a network. */
  start(): void {
    if (!this.releases.length) return;
    this.running = this.last().catch(() => null).finally(() => { this.running = null; });
    this.look(FIRST_MS);
  }

  /** Fetches the newest unless it is here. Why it isn't here afterwards, or null. */
  bring(): Promise<InstallFailure | null> {
    if (this.running) return this.running.then(failure => failure ?? (this.newest ? null : this.bring()));
    if (this.newest || this.stopping.signal.aborted) return Promise.resolve(null);
    if (this.failed && (this.failed.failure === "not-started" || Date.now() - this.failed.at < REST_MS)) return Promise.resolve(this.failed.failure);
    return this.running = this.fetch().finally(() => { this.running = null; });
  }

  private get releases() { return this.options.releases ?? githubCliReleases(); }

  private async last(): Promise<null> {
    const [there] = await installedReleases(this.options.home, "gh", this.releases);
    if (there) await this.copy(there);
    return null;
  }

  private async fetch(): Promise<InstallFailure | null> {
    try {
      // Only the copy is ever started, so an older one in the first place is never in use.
      const { release } = await installAgent("gh", { home: this.options.home, releases: this.releases, signal: this.stopping.signal, running: async () => [] });
      await this.copy(release);
      this.failed = null;
      return null;
    } catch (error) {
      const failure = error instanceof AgentInstallError ? error.failure : noSpaceLeft(error) ? "no-space" : "failed";
      if (failure !== "cancelled") (this.options.log ?? console.error)(`GitHub's gh was not installed: ${failure}`);
      this.failed = { failure, at: Date.now(), times: (this.failed?.times ?? 0) + 1 };
      return failure;
    }
  }

  private async copy(release: AgentRelease): Promise<void> {
    const file = join(this.folder, "gh"), next = file + ".new";
    await mkdir(this.folder, { recursive: true, mode: 0o700 });
    await rm(next, { force: true });
    await copyFile(agentExecutable(this.options.home, "gh", release), next, constants.COPYFILE_FICLONE);
    if (await digestOf(next) !== release.executableSha256) throw new Error("This copy of gh is damaged");
    await chmod(next, 0o500);
    // One that runs goes on with the file it began with.
    await rename(next, file);
    this.newest = release === this.releases[0];
  }

  private look(after: number): void {
    this.timer = setTimeout(() => void (this.needed() ? this.bring() : Promise.resolve(null)).then(() => {
      if (!this.newest && !this.stopping.signal.aborted) this.look(Math.min(LONGEST_MS, AGAIN_MS * 2 ** Math.max(0, (this.failed?.times ?? 0) - 1)));
    }), after);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    clearTimeout(this.timer);
    this.stopping.abort();
    await this.running;
  }
}
