import type { HostUpdate as HostUpdateView } from "@zeros/protocol/remote-host-update";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Installation } from "./installation";
import { readUpdateFile, removeUpdateFile, UPDATE_FEED, UPDATE_REQUEST, UPDATE_RESULT, writeUpdateFile } from "./update-files";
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

export interface HostUpdateDeps {
  installation: Installation;
  /** Nothing of anybody's runs here now. */
  idle(): boolean;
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

  constructor(private readonly deps: HostUpdateDeps) {
    if (this.waiting) this.look();
  }

  show(): HostUpdateView {
    const { installation: { root, version } } = this.deps, managed = this.deps.managed(), feed = readUpdateFile(root, UPDATE_FEED), last = readUpdateFile(root, UPDATE_RESULT);
    if (!this.asking && (!feed || this.since(feed.at) >= ASK_MS) && this.since(this.asked) >= ASK_AGAIN_MS) {
      this.asked = this.now();
      this.asking = (this.deps.ask ?? askFeed)(root).finally(() => { this.asking = undefined; });
    }
    return {
      version: (this.deps.name ?? ownName) || nameOf(version),
      ...(feed?.version && feed.version > version && { available: feed.name ?? nameOf(feed.version) }),
      state: !managed ? "by-hand" : existsSync(join(root, PENDING_UPDATE)) || updaterRuns(root) ? "updating" : this.waiting ? "waiting" : "idle",
      ...(last && { lastUpdate: { outcome: last.outcome, at: last.at, version: last.name ?? nameOf(last.version) } }),
    };
  }

  start(): { version: string } | null {
    const { available, version, state } = this.show();
    if (state === "by-hand" || (state === "idle" && !available)) return null;
    if (state === "idle") {
      writeUpdateFile(this.deps.installation.root, UPDATE_REQUEST, { at: this.now() });
      this.starts = 0;
      this.look();
    }
    return { version: available ?? version };
  }

  cancel(): { cancelled: boolean } {
    if (this.show().state !== "waiting") return { cancelled: false };
    return { cancelled: removeUpdateFile(this.deps.installation.root, UPDATE_REQUEST) };
  }

  stop(): void { clearTimeout(this.timer); }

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
}

const nameOf = (version: number) => `Build ${version}`;
