import type { BrowserWindow } from "electron";
import type { MacProject, MacRefusal, MacSelection, MacAccessView } from "../../shared/mac-access";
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
  private opening?: Promise<void>;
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

  enable(ask: () => Promise<boolean>) {
    if (this.selection !== null) return Promise.resolve();
    return this.opening ??= this.open(ask).finally(() => { this.opening = undefined; });
  }

  private async open(ask: () => Promise<boolean>) {
    const generation = ++this.generation;
    if (!await ask() || generation !== this.generation) return;
    let settle!: (refused: MacRefusal | null) => void;
    const outcome = new Promise<MacRefusal | null>(resolve => { settle = resolve; });
    this.first = { outcome, settle };
    try {
      const projects = await this.deps.apply("all");
      if (generation !== this.generation) return;
      this.deps.login(true);
      this.deps.remember("all");
      this.projects = projects;
      this.selection = "all";
    } catch (error) {
      if (generation === this.generation) await this.disable();
      throw error;
    }
  }

  async restore(saved: MacSelection) {
    const generation = ++this.generation;
    const projects = await this.deps.apply(saved);
    if (generation !== this.generation) return;
    this.projects = projects;
    this.selection = saved;
  }

  async select(selection: MacSelection) {
    if (this.selection === null) throw new Error("Remote access is off");
    const generation = ++this.generation;
    try {
      const projects = await this.deps.apply(selection);
      if (generation !== this.generation) return;
      this.deps.remember(selection);
      this.selection = selection;
      this.projects = projects;
    } catch (error) {
      if (generation === this.generation) await this.disable();
      throw error;
    }
  }

  async disable() {
    if (!this.opening && this.selection === null) return;
    ++this.generation;
    this.selection = null;
    this.projects = [];
    this.settled(null);
    try { await this.deps.apply(null); }
    finally {
      try { this.deps.remember(null); }
      finally { this.deps.login(false); }
    }
  }
}
