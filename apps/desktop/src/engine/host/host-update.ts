import { startExchanges } from "./exchange-schedule";
import type { HostUpdate as HostUpdateView } from "@zeros/protocol/remote-host-update";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Installation } from "./installation";
import { readUpdateFile, removeUpdateFile, UPDATE_ENDED, UPDATE_FEED, UPDATE_REQUEST, UPDATE_RESULT, writeUpdateFile } from "./update-files";
import { updaterRuns } from "./update-gate";
import { PENDING_UPDATE } from "./update-record";

declare const __ZEROS_BUILD_NAME__: string | undefined;
/** What this build calls itself, set when it is built. */
const ownName = typeof __ZEROS_BUILD_NAME__ === "string" ? __ZEROS_BUILD_NAME__ : "";

/** How often it may ask the feed while somebody looks, and again when it had no answer. */
const ASK_MS = 60 * 60_000, ASK_AGAIN_MS = 5 * 60_000;
/** How often a press looks whether anything still runs. */
const LOOK_MS = 5_000;
/** Before the updater is started again for the same press: each time longer, since every run reads the whole release. */
const AGAIN_MS = 60_000, AGAIN_MAX_MS = 15 * 60_000;
/** How often it looks for a moment to follow its person's app. A run says only in its own output why it installed nothing, so there are few. */
const FOLLOW_LOOK_MS = 60_000, FOLLOW_AGAIN_MS = 15 * 60_000, FOLLOW_STARTS = 3, FOLLOWED_MS = 24 * 60 * 60_000;
/** What is new for a computer is published some minutes after the app. So long it asks for it every few minutes. */
const FOLLOW_ASK_MS = 30 * 60_000;

export interface HostUpdateDeps {
  installation: Installation;
  /** Nothing of anybody's runs here now. */
  idle(): boolean;
  /** Whether it is a person's own computer, which may follow their app. */
  own?(): boolean;
  /** Nothing runs here, nothing ran a moment ago, and no agent left anything running. */
  quiet?(): Promise<boolean>;
  /** Whether this host runs as a service whose installation has an updater. */
  managed(): boolean;
  /** Has the system run the updater now. False: it couldn't. */
  start(): boolean;
  name?: string;
  /** Asks the feed what is new, in a process of its own. */
  ask?(installation: string): Promise<void>;
  now?(): number;
}

const askFeed = (installation: string) => new Promise<void>(resolve => {
  const child = spawn(process.execPath, ["--no-global-search-paths", join(installation, "zeros.cjs"), "update", "--check"], { stdio: "ignore", windowsHide: true, timeout: 60_000 });
  child.once("error", () => resolve());
  child.once("close", () => resolve());
});

/** Zeros' own version here, and updating it. A press is a file: it survives a restart, and the updater takes it. */
export class HostUpdate {
  private asking?: Promise<void>;
  private asked = -Infinity;
  private timer?: NodeJS.Timeout;
  private starts = 0;
  private started = -Infinity;
  /** Its person's app is newer than it, as said at `heard`. Not a file: after a restart the app says it again. */
  private following: { heard: number; starts: number; at: number; refused?: boolean; timer?: NodeJS.Timeout } | null = null;
  /** The last one that was cancelled, or started as often as it may be. */
  private followed: { version: number; at: number } | null = null;

  private readonly stopExchanges?: () => void;
  constructor(private readonly deps: HostUpdateDeps) {
    this.stopExchanges = startExchanges(deps);
    if (this.waiting) this.look();
  }

  show(): HostUpdateView {
    const { installation: { root, version } } = this.deps, managed = this.deps.managed(), next = this.newer(), last = readUpdateFile(root, UPDATE_RESULT);
    return {
      version: (this.deps.name ?? ownName) || nameOf(version),
      ...(next && { available: next.name }),
      state: !managed ? "by-hand" : existsSync(join(root, PENDING_UPDATE)) || updaterRuns(root) ? "updating" : this.waiting || (this.following && !this.following.refused && next) ? "waiting" : "idle",
      ...(last && { lastUpdate: { outcome: last.outcome, at: last.at, version: last.name ?? nameOf(last.version) } }),
    };
  }

  start(): { version: string } | null {
    const { available, version, state } = this.show();
    if (state === "by-hand" || (state === "idle" && !available)) return null;
    if (state === "idle" || (state === "waiting" && !this.waiting)) {
      this.unfollow();
      writeUpdateFile(this.deps.installation.root, UPDATE_REQUEST, { at: this.now() });
      this.starts = 0;
      this.look();
    }
    return { version: available ?? version };
  }

  cancel(): { cancelled: boolean } {
    if (this.show().state !== "waiting") return { cancelled: false };
    if (this.unfollow()) return { cancelled: true };
    return { cancelled: removeUpdateFile(this.deps.installation.root, UPDATE_REQUEST) };
  }

  /** Its person's app is newer than it. Once there is a newer version for it too, it follows without a press, as careful as at night. It
   * answers its version either way. */
  follow(): { version: string } {
    const { available, version, state } = this.show();
    if (this.following) this.following.heard = this.now();
    else if (state === "idle" && this.deps.own?.()) {
      this.following = { heard: this.now(), starts: 0, at: -Infinity };
      void this.lookToFollow();
    }
    return { version: available ?? version };
  }

  stop(): void {
    this.stopExchanges?.();
    clearTimeout(this.timer);
    clearTimeout(this.following?.timer);
    this.following = null;
  }

  /** What its feed had last, when that is newer. Once that answer is old it asks again, for the next time. */
  private newer(): { version: number; name: string } | null {
    const { root, version } = this.deps.installation, feed = readUpdateFile(root, UPDATE_FEED), next = feed?.version && feed.version > version ? feed.version : null;
    if (!this.asking && (!feed || this.since(feed.at) >= (this.following && !next ? ASK_AGAIN_MS : ASK_MS)) && this.since(this.asked) >= ASK_AGAIN_MS) {
      this.asked = this.now();
      this.asking = (this.deps.ask ?? askFeed)(root).finally(() => { this.asking = undefined; });
    }
    return next ? { version: next, name: feed!.name ?? nameOf(next) } : null;
  }

  private get waiting() { return readUpdateFile(this.deps.installation.root, UPDATE_REQUEST) !== null; }
  private now() { return (this.deps.now ?? Date.now)(); }
  /** Also right after the clock was set back. */
  private since(at: number) { return Math.abs(this.now() - at); }

  /** Until the updater stops this host, or the press is taken back. It ends nobody's work, and never keeps new work out. */
  private look(): void {
    clearTimeout(this.timer);
    if (!this.waiting) return;
    const due = !this.starts || this.since(this.started) >= Math.min(AGAIN_MS * 2 ** (this.starts - 1), AGAIN_MAX_MS);
    // The first question is free. The others ask the system, which holds this host up for as long as a second on Windows.
    if (due && this.deps.idle() && this.deps.managed() && !updaterRuns(this.deps.installation.root)) {
      this.starts++;
      this.started = this.now();
      this.deps.start();
    }
    this.timer = setTimeout(() => this.look(), LOOK_MS);
    this.timer.unref();
  }

  /** A version that is there and isn't followed any more rests for a day. */
  private unfollow(): boolean {
    if (!this.following) return false;
    const next = this.newer();
    clearTimeout(this.following.timer);
    this.following = null;
    if (next) this.followed = { version: next.version, at: this.now() };
    return true;
  }

  /** Starts the run of the night once it is quiet: the same that nobody pressed for, which waits by its own rules and leaves no word. */
  private async lookToFollow(): Promise<void> {
    const mine = this.following, { root } = this.deps.installation;
    if (!mine) return;
    const next = this.newer(), rests = next ? this.followed?.version === next.version && this.since(this.followed.at) < FOLLOWED_MS : this.since(mine.heard) >= FOLLOW_ASK_MS;
    if (rests) return void (this.following = null);
    if (next && this.since(mine.at) >= FOLLOW_AGAIN_MS && await this.deps.quiet?.().catch(() => false) && this.following === mine && this.deps.managed() && !updaterRuns(root)) {
      if (mine.starts === FOLLOW_STARTS) return void this.unfollow();
      mine.at = this.now();
      // It looks at most once a day by itself.
      removeUpdateFile(root, UPDATE_ENDED);
      // With its task switched off nothing ran. So it was no try, and until one goes through nobody is told that it waits.
      mine.refused = !this.deps.start();
      if (!mine.refused) mine.starts++;
    }
    if (this.following !== mine) return;
    mine.timer = setTimeout(() => void this.lookToFollow(), FOLLOW_LOOK_MS);
    mine.timer.unref();
  }
}

const nameOf = (version: number) => `Build ${version}`;
