/** Some catalog fields (including project names and retention) have no change hint. */
const CATALOG_SAFETY_READ_MS = 15 * 60_000;
export function catalogRefreshDelayMs(catalogEvents: boolean, lifecyclePending: boolean): number {
  return catalogEvents ? CATALOG_SAFETY_READ_MS : lifecyclePending ? 2_000 : 30_000;
}

type Listen = (name: string, handler: (payload: unknown) => void) => Promise<() => void>;

/** At most one catalog read per burst of change hints: the first hint waits this long to gather the burst; hints that
 * arrive while a read is in flight give one trailing read this long after it ends. */
export const CATALOG_HINT_COALESCE_MS = 1_000;

export function watchCloudCatalogEvents(listen: Listen, on: { refresh(): Promise<void> | void; modeChanged(): void },
  /** The current state, asked once: main announces it only on change, so a renderer that subscribed later would never learn it. */
  query?: () => Promise<{ catalogEvents?: unknown }>): { active(): boolean; catchUp(): void; stop(): void } {
  let active = false, stopped = false;
  const offs: Array<() => void> = [];
  let timer: ReturnType<typeof setTimeout> | undefined, reading = false, again = false;
  const read = () => {
    timer = undefined;
    if (stopped) return;
    reading = true;
    let result: Promise<void> | void;
    try { result = on.refresh(); } catch { result = undefined; }
    void Promise.resolve(result).catch(() => {}).finally(() => {
      reading = false;
      if (again && !stopped) { again = false; arm(); }
    });
  };
  const arm = () => { if (timer === undefined && !stopped) timer = setTimeout(read, CATALOG_HINT_COALESCE_MS); };
  const hint = () => { if (stopped) return; if (reading) again = true; else arm(); };
  /** The stream's ready may follow a gap: read now unless one is already in flight (then once after it). */
  const now = () => { if (stopped) return; if (reading) { again = true; return; } clearTimeout(timer); read(); };
  const subscribe = (name: string, handler: (payload: unknown) => void) => {
    void listen(name, handler).then(off => { if (stopped) off(); else offs.push(off); }, () => {});
  };
  let announced = false;
  const apply = (payload: unknown) => {
    const next = (payload as { catalogEvents?: unknown } | null)?.catalogEvents === true;
    if (next === active) return;
    active = next;
    on.modeChanged();
    if (active) now();
  };
  subscribe("cloud-catalog-stream", payload => { announced = true; apply(payload); });
  // An announcement that arrives first is newer than the answer; a failed query changes nothing.
  void query?.().then(state => { if (!stopped && !announced) apply(state); }, () => {});
  subscribe("cloud-catalog-changed", payload => {
    const change = payload as { organizationId?: unknown; workspaceId?: unknown } | null;
    if (active && typeof change?.organizationId === "string" && typeof change.workspaceId === "string") hint();
  });
  return { active: () => active, catchUp: () => { if (!reading) now(); }, stop: () => { stopped = true; clearTimeout(timer); timer = undefined; for (const off of offs.splice(0)) off(); } };
}


export const CATALOG_FOCUS_REFRESH_MS = 60_000;
export function catalogFocusRefreshDue(catalogEvents: boolean, awaySince: number | undefined, now: number): boolean {
  return !catalogEvents || (awaySince !== undefined && now - awaySince >= CATALOG_FOCUS_REFRESH_MS);
}

/** Every `/v1/me` reply is a new object, so object identity would re-list every organization on each account read.
 * Compare what the reply says (account and its organizations, as returned) instead. */
export function catalogMembershipKey(me: { user?: { id?: unknown } | null; organizations?: unknown; teams?: unknown } | null): string | null {
  return me ? JSON.stringify([me.user?.id ?? null, me.organizations ?? me.teams ?? []]) : null;
}
