/** Terminals that a window started and no list shows. Written down for every window, because only a later one can end those of a
 * window that is gone, and nobody may end those of one that is still there. */
interface Hidden { sessionId: string; cwd: string; /** To end as soon as its computer answers, since then. */ owed?: number }

export interface HiddenPorts {
  storage: Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;
  online(cwd: string): boolean;
  follow(cwd: string, listener: () => void): () => void;
  /** Whether it is gone for certain. */
  end(sessionId: string, cwd: string): Promise<boolean>;
}

export const HIDDEN_PREFIX = "zeros:command-terminals:";
/** The computer itself ends what nobody asked about for this long. */
const OWED_MS = 24 * 60 * 60_000;
const AGAIN_MS = 10_000;

export class HiddenSessions {
  private readonly sessions = new Map<string, Hidden>();
  private readonly places = new Map<string, () => void>();
  private readonly ending = new Set<string>();
  private again: ReturnType<typeof setTimeout> | undefined;
  private window: string | undefined;

  constructor(private readonly ports: HiddenPorts) {}

  add(sessionId: string, cwd: string): void {
    this.sessions.set(sessionId, { sessionId, cwd });
    this.save();
  }

  /** It ended, or somebody opened it. */
  forget(sessionId: string): void {
    if (this.sessions.get(sessionId)?.owed !== undefined || !this.sessions.delete(sessionId)) return;
    this.save();
  }

  end(sessionId: string, cwd: string): void {
    this.sessions.set(sessionId, { sessionId, cwd, owed: Date.now() });
    this.settle();
  }

  /** What this window has, under its name from now on. What it had before a reload it still has. */
  own(window: string): void {
    this.window = window;
    for (const hidden of this.read(HIDDEN_PREFIX + window)) if (!this.sessions.has(hidden.sessionId)) this.sessions.set(hidden.sessionId, hidden);
    this.settle();
  }

  /** The windows that wrote something down. */
  windows(): string[] {
    const { storage } = this.ports, names: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key?.startsWith(HIDDEN_PREFIX)) names.push(key.slice(HIDDEN_PREFIX.length));
    }
    return names.filter(name => name !== this.window);
  }

  /** Ends what a window left that is gone. */
  inherit(window: string): void {
    const now = Date.now();
    for (const { sessionId, cwd, owed = now } of this.read(HIDDEN_PREFIX + window))
      if (!this.sessions.has(sessionId)) this.sessions.set(sessionId, { sessionId, cwd, owed });
    this.settle();
    this.ports.storage.removeItem(HIDDEN_PREFIX + window);
  }

  /** Keeps `sessionIds` and ends every other one. */
  keep(sessionIds: ReadonlySet<string>): void {
    for (const hidden of this.sessions.values()) if (!sessionIds.has(hidden.sessionId)) hidden.owed ??= Date.now();
    this.settle();
  }

  dispose(): void {
    clearTimeout(this.again);
    for (const off of this.places.values()) off();
    this.places.clear();
  }

  private async endNow(sessionId: string, cwd: string): Promise<void> {
    this.ending.add(sessionId);
    const gone = await this.ports.end(sessionId, cwd).catch(() => false);
    this.ending.delete(sessionId);
    if (gone && this.sessions.delete(sessionId)) return this.settle();
    clearTimeout(this.again);
    this.again = setTimeout(() => this.settle(), AGAIN_MS);
  }

  private settle(): void {
    for (const { sessionId, cwd, owed } of [...this.sessions.values()]) {
      if (owed === undefined || this.ending.has(sessionId)) continue;
      if (Date.now() - owed > OWED_MS) this.sessions.delete(sessionId);
      else if (this.ports.online(cwd)) void this.endNow(sessionId, cwd);
    }
    const waiting = new Set([...this.sessions.values()].filter(hidden => hidden.owed !== undefined).map(hidden => hidden.cwd));
    for (const [cwd, off] of this.places) if (!waiting.has(cwd)) { this.places.delete(cwd); off(); }
    for (const cwd of waiting) if (!this.places.has(cwd)) this.places.set(cwd, this.ports.follow(cwd, () => { if (this.ports.online(cwd)) this.settle(); }));
    this.save();
  }

  private save(): void {
    if (!this.window) return;
    const key = HIDDEN_PREFIX + this.window;
    try {
      if (this.sessions.size) this.ports.storage.setItem(key, JSON.stringify([...this.sessions.values()]));
      else this.ports.storage.removeItem(key);
    } catch { /* No room. Its computer ends them after a day. */ }
  }

  private read(key: string): Hidden[] {
    try {
      const rows: unknown = JSON.parse(this.ports.storage.getItem(key) ?? "[]");
      return Array.isArray(rows) ? rows.filter((row): row is Hidden => typeof row?.sessionId === "string" && typeof row.cwd === "string" && (row.owed === undefined || typeof row.owed === "number")) : [];
    } catch { return []; }
  }
}
