/** R1 catalog-events-v1: the account events stream (Electron main) reports every cloud workspace change. While its
 * ready frame announces the feature the catalog refreshes on those events, on ready, and otherwise every 60 s; a stream
 * without it, or none, keeps today's 30 s (2 s while a lifecycle is pending). */
export function catalogRefreshDelayMs(catalogEvents: boolean, lifecyclePending: boolean): number {
  return catalogEvents ? 60_000 : lifecyclePending ? 2_000 : 30_000;
}

type Listen = (name: string, handler: (payload: unknown) => void) => Promise<() => void>;
export type CatalogHintTarget = { organizationId: string; workspaceId: string };
/** A burst naming more workspaces than this re-lists once instead of reading each document. */
export const CATALOG_DETAIL_MAX = 8;

/** At most one catalog read per burst of change hints: the first hint waits this long to gather the burst; hints that
 * arrive while a read is in flight give one trailing read this long after it ends. */
export const CATALOG_HINT_COALESCE_MS = 1_000;

/** `detail` reads just the named workspaces' documents and resolves false when it cannot answer (an unknown workspace,
 * a failed or hidden read); a full read follows. Created and deleted workspaces, and a stream that is ready again
 * (a replaced stream may have skipped events), always re-list. Without `detail`, every hint re-lists. */
export function watchCloudCatalogEvents(listen: Listen, on: { refresh(): Promise<void> | void; modeChanged(): void;
  /** Each target carries when its latest hint arrived: its read must not reuse one that started earlier. */
  detail?(targets: Array<CatalogHintTarget & { hintedAt: number }>): Promise<boolean> | boolean },
  /** The current state, asked once: main announces it only on change, so a renderer that subscribed later would never learn it. */
  query?: () => Promise<{ catalogEvents?: unknown }>): { active(): boolean; stop(): void } {
  let active = false, stopped = false;
  const offs: Array<() => void> = [];
  let timer: ReturnType<typeof setTimeout> | undefined, reading = false, again = false;
  // Hints gathered for the next read, by workspace; a full read answers all of them.
  const pending = new Map<string, CatalogHintTarget & { hintedAt: number }>();
  let full = false;
  const relist = (): Promise<void> | void => { try { return on.refresh(); } catch { return undefined; } };
  const read = () => {
    timer = undefined;
    if (stopped) return;
    reading = true;
    const targets = [...pending.values()], whole = full || !on.detail || targets.length > CATALOG_DETAIL_MAX;
    pending.clear(); full = false;
    let result: Promise<void> | void;
    if (whole) result = relist();
    else {
      let answered: Promise<boolean> | boolean;
      try { answered = on.detail!(targets); } catch { answered = false; }
      result = Promise.resolve(answered).catch(() => false).then(ok => ok ? undefined : relist());
    }
    void Promise.resolve(result).catch(() => {}).finally(() => {
      reading = false;
      if (again && !stopped) { again = false; arm(); }
    });
  };
  const arm = () => { if (timer === undefined && !stopped) timer = setTimeout(read, CATALOG_HINT_COALESCE_MS); };
  const hint = (target?: CatalogHintTarget, relisting = false) => {
    if (stopped) return;
    if (relisting || !target) full = true;
    else {
      const key = `${target.organizationId}\0${target.workspaceId}`;
      pending.delete(key);
      pending.set(key, { ...target, hintedAt: Date.now() });
    }
    if (reading) again = true; else arm();
  };
  /** The stream's ready may follow a gap: read everything now unless one is already in flight (then once after it). */
  const now = () => { if (stopped) return; full = true; if (reading) { again = true; return; } clearTimeout(timer); read(); };
  const subscribe = (name: string, handler: (payload: unknown) => void) => {
    void listen(name, handler).then(off => { if (stopped) off(); else offs.push(off); }, () => {});
  };
  let announced = false, stream: unknown;
  const apply = (payload: unknown) => {
    const next = (payload as { catalogEvents?: unknown } | null)?.catalogEvents === true;
    const id = (payload as { stream?: unknown } | null)?.stream;
    // Each new stream starts from a fresh cursor, so whatever the previous one would have sent may be lost: repair.
    const replaced = typeof id === "number" && stream !== undefined && id !== stream;
    if (typeof id === "number") stream = id;
    if (next === active) { if (active && replaced) now(); return; }
    active = next;
    on.modeChanged();
    if (active) now();
  };
  subscribe("cloud-catalog-stream", payload => { announced = true; apply(payload); });
  // An announcement that arrives first is newer than the answer; a failed query changes nothing.
  void query?.().then(state => { if (!stopped && !announced) apply(state); }, () => {});
  subscribe("cloud-catalog-changed", payload => {
    const change = payload as { organizationId?: unknown; workspaceId?: unknown; change?: unknown } | null;
    if (active && typeof change?.organizationId === "string" && typeof change.workspaceId === "string")
      hint({ organizationId: change.organizationId, workspaceId: change.workspaceId }, change.change === "created" || change.change === "deleted");
  });
  return { active: () => active, stop: () => { stopped = true; clearTimeout(timer); timer = undefined; for (const off of offs.splice(0)) off(); } };
}

/** A window focus or return to visible re-reads the catalog only when the account stream does not push its changes,
 * or the last read is this old (a stream gap). */
export const CATALOG_FOCUS_REFRESH_MS = 60_000;
export function catalogFocusRefreshDue(catalogEvents: boolean, lastRefresh: number | undefined, now: number): boolean {
  return !catalogEvents || lastRefresh === undefined || now - lastRefresh >= CATALOG_FOCUS_REFRESH_MS;
}

/** Every `/v1/me` reply is a new object, so object identity would re-list every organization on each account read.
 * Compare what the reply says (account and its organizations, as returned) instead. */
export function catalogMembershipKey(me: { user?: { id?: unknown } | null; organizations?: unknown; teams?: unknown } | null): string | null {
  return me ? JSON.stringify([me.user?.id ?? null, me.organizations ?? me.teams ?? []]) : null;
}

/** A catalog repair (a stream restart, a hint a targeted read could not answer) needs a full list that started at or
 * after it was asked for. It stays pending across hidden windows, focus changes and failed reads until one such list
 * succeeds; while pending, the next read follows shortly unless the last one failed (then the usual schedule). */
export class CatalogRepair {
  private at: number | undefined;
  private failed = false;
  request(now = Date.now()): void { this.at = now; }
  get pending(): boolean { return this.at !== undefined; }
  /** The earliest start a list must have to settle the repair, or undefined when none is pending. */
  get notBefore(): number | undefined { return this.at; }
  settled(startedAt: number, ok: boolean): void {
    this.failed = !ok;
    if (ok && this.at !== undefined && startedAt >= this.at) this.at = undefined;
  }
  delay(usual: number): number { return this.at !== undefined && !this.failed ? CATALOG_HINT_COALESCE_MS : usual; }
}

export type CatalogFolderState = "other" | "missing" | "readable" | "unreadable";
/** The cloud folders whose local state should be pruned. `only` limits the decision to owners a targeted read just
 * established, and then only an unreadable document counts; omission from a list is evidence only for a complete list. */
export function catalogFoldersToPrune(candidates: Iterable<string>, state: (folder: string) => CatalogFolderState,
  options: { removed?: ReadonlySet<string>; only?: ReadonlySet<string>; listComplete: boolean }): string[] {
  return [...new Set(candidates)].filter(folder => {
    const value = state(folder);
    if (value === "other") return false;
    if (options.only) return options.only.has(folder) && value === "unreadable";
    return options.removed?.has(folder) || value === "unreadable" || value === "missing" && options.listComplete;
  });
}
