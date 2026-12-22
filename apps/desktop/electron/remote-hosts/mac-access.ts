import type { BrowserWindow } from "electron";
import { OtherAccountError, type MacProject, type MacRefusal, type MacSelection, type MacAccessView } from "../../shared/mac-access";
import { RelayRetry } from "../../src/engine/host/relay-retry";
import { onWindowClosed } from "../window-closed";

export async function askForMac(window: BrowserWindow, current: () => boolean) {
  const { dialog } = await import("electron");
  if (!current() || window.isDestroyed()) return false;
  const closed = new AbortController();
  const unsubscribe = onWindowClosed(window, () => closed.abort());
  try {
    const result = await dialog.showMessageBox(window, {
      type: "question", message: "Allow remote access to this Mac?",
      detail: "Your other computers can read the projects you choose, send messages to agents here and approve what they ask to do. Approving a command runs it on this Mac. Zeros starts at login and keeps this Mac awake while it’s plugged in.",
      buttons: ["Allow", "Cancel"], defaultId: 1, cancelId: 1, signal: closed.signal,
    });
    return result.response === 0 && !closed.signal.aborted && !window.isDestroyed() && current();
  } finally { unsubscribe(); }
}

export class DesktopMacAccess {
  private selection: MacSelection | null = null;
  private projects: MacProject[] = [];
  private generation = 0;
  private opening?: Promise<MacRefusal | undefined>;
  private trying?: Promise<void>;
  /** Switched off while no engine could be told. One that kept running may still serve. */
  private untold = false;
  private waits = new RelayRetry();
  private timer?: NodeJS.Timeout;
  private first?: { outcome: Promise<MacRefusal | null>; settle(refused: MacRefusal | null): void };

  constructor(private readonly deps: {
    login(enabled: boolean): void;
    remember(selection: MacSelection | null): void;
    apply(selection: MacSelection | null): Promise<MacProject[]>;
  }) {}

  view(): MacAccessView {
    return { enabled: this.selection !== null, selection: this.selection ?? "all", projects: this.projects };
  }

  /** How the first try went since the switch was turned on: null once this Mac can be reached, or it is off again. */
  outcome(): Promise<MacRefusal | null> {
    return this.first?.outcome ?? Promise.resolve(null);
  }

  settled(refused: MacRefusal | null) { this.first?.settle(refused); }

  /** The try that is out, whose answer names the projects. */
  async tried() { await this.trying; }

  /** Answers why it stayed off, when that has words of its own. */
  enable(ask: () => Promise<boolean>): Promise<MacRefusal | undefined> {
    if (this.selection !== null) return Promise.resolve(undefined);
    return this.opening ??= this.open(ask).finally(() => { this.opening = undefined; });
  }

  private async open(ask: () => Promise<boolean>) {
    const generation = ++this.generation;
    if (!await ask() || generation !== this.generation) return undefined;
    let settle!: (refused: MacRefusal | null) => void;
    const outcome = new Promise<MacRefusal | null>(resolve => { settle = resolve; });
    this.first = { outcome, settle };
    let projects: MacProject[];
    try {
      projects = await this.deps.apply("all");
      if (generation !== this.generation) return undefined;
    } catch (error) {
      // What another account saved here, and its login item, stay.
      if (generation === this.generation) await this.suspend();
      if (error instanceof OtherAccountError) return "other-account";
      throw error;
    }
    this.untold = false;
    try {
      this.deps.login(true);
      this.deps.remember("all");
      this.projects = projects;
      this.selection = "all";
    } catch (error) {
      await this.disable();
      throw error;
    }
    return undefined;
  }

  /**
   * What this account left here: on from now, however long the engine takes to
   * serve it. Without anything, an engine that outlived the app ends what it serves.
   */
  restore(saved: MacSelection | null) {
    this.selection = saved;
    this.untold = saved === null;
    return this.resume();
  }

  /** What is chosen counts at once, and the engine is told until it has it. */
  select(selection: MacSelection) {
    if (this.selection === null) throw new Error("Remote access is off");
    this.deps.remember(selection);
    this.selection = selection;
    return this.resume();
  }

  /** Asks the engine for what is switched on: a new one doesn't know it, and a try can fail. */
  resume(): Promise<void> {
    const trying = this.trying = this.tell().finally(() => { if (this.trying === trying) this.trying = undefined; });
    return trying;
  }

  private async tell() {
    const { selection } = this;
    if (selection === null) return this.untold ? this.stop() : undefined;
    const generation = ++this.generation;
    clearTimeout(this.timer);
    try {
      const projects = await this.deps.apply(selection);
      if (generation !== this.generation) return;
      this.projects = projects;
      this.untold = false;
      this.waits = new RelayRetry();
    } catch {
      if (generation !== this.generation) return;
      this.timer = setTimeout(() => { void this.resume(); }, this.waits.next({ kind: "failed" }));
      this.timer.unref();
    }
  }

  /** The account signed out or its session ended. Its next sign-in here finds it as it was. */
  async suspend() {
    if (!this.opening && this.selection === null) return;
    this.end();
    await this.stop();
  }

  private async stop() {
    this.untold = true;
    const { generation } = this;
    try { await this.deps.apply(null); } catch { return; }
    if (generation === this.generation) this.untold = false;
  }

  private end() {
    ++this.generation;
    clearTimeout(this.timer);
    this.selection = null;
    this.projects = [];
    this.settled(null);
  }

  async disable() {
    if (!this.opening && this.selection === null) return;
    this.end();
    // Written down first: the app may quit while the engine still ends it.
    try { this.deps.remember(null); }
    finally {
      try { this.deps.login(false); }
      finally { await this.stop(); }
    }
  }
}
