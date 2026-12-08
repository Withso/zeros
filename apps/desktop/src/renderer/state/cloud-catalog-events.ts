/** Some catalog fields (including project names and retention) have no change hint. */
const CATALOG_SAFETY_READ_MS = 15 * 60_000;
export function catalogRefreshDelayMs(catalogEvents: boolean, lifecyclePending: boolean): number {
  return catalogEvents ? CATALOG_SAFETY_READ_MS : lifecyclePending ? 2_000 : 30_000;
}

type Listen = (name: string, handler: (payload: unknown) => void) => Promise<() => void>;

/** catalog-delivery-v1 (AUTH_EVENTS_CATALOG_DELIVERY): while the server pushes catalog hints under proof, a lifecycle or
 * wake wait settles on the hint-driven read and reads for itself only after this long without a confirmed document. */
export const CATALOG_SETTLED_FALLBACK_MS = 3_000;
/** The stream's minute heartbeat plus slack: older contact no longer proves delivery. */
export const CATALOG_DELIVERY_CONTACT_MS = 75_000;
type CatalogTrust = { epoch: number; contactAt: number } | null;
let catalogTrust: CatalogTrust = null;
const trustListeners = new Set<() => void>();
function setCatalogTrust(payload: unknown): void {
  const state = payload as { catalogEvents?: unknown; delivery?: unknown; epoch?: unknown; contactAt?: unknown } | null;
  const next: CatalogTrust = state?.catalogEvents === true && state.delivery === "proven" && typeof state.epoch === "number"
    && typeof state.contactAt === "number" ? { epoch: state.epoch, contactAt: state.contactAt } : null;
  if (next?.epoch === catalogTrust?.epoch && next?.contactAt === catalogTrust?.contactAt) return;
  catalogTrust = next;
  for (const listener of trustListeners) listener();
}
/** The stream epoch a wait may trust catalog hints under, or null: no stream, delivery not proven, or contact stale. */
export function catalogTrustEpoch(at: number = Date.now()): number | null {
  return catalogTrust && at - catalogTrust.contactAt < CATALOG_DELIVERY_CONTACT_MS ? catalogTrust.epoch : null;
}
/** Whether hints are still trusted at `at` under the epoch a wait began with: any drop, reconnect, renewal, polled
 * delivery or stale contact since then ends it. */
export function catalogHintsTrusted(epoch: number | null, at: number = Date.now()): boolean {
  return epoch !== null && catalogTrustEpoch(at) === epoch;
}
/** Every change of the stream's stated delivery, epoch or contact. */
export function subscribeCatalogTrust(listener: () => void): () => void {
  trustListeners.add(listener);
  return () => { trustListeners.delete(listener); };
}

/** At most one catalog read per burst of change hints: the first hint waits this long to gather the burst; hints that
 * arrive while a read is in flight give one trailing read this long after it ends. */
export const CATALOG_HINT_COALESCE_MS = 1_000;
/** A burst naming more workspaces than this reads the whole list instead, so its detail reads never cost more than the
 * list read they replace. Measured on the control plane (team-sharing header, 2–20 workspaces): one organization's list
 * and one workspace's detail each cost 2 transactions (13 and 8 queries), whatever the workspace count, and the whole
 * read lists each organization once. For the testers' one-organization accounts that allows one detail read. */
export const CATALOG_HINT_DETAIL_LIMIT = 1;

type CatalogHintTarget = { organizationId: string; workspaceId: string };

export function watchCloudCatalogEvents(listen: Listen, on: {
  /** Reads the whole catalog: on the stream's ready, which may follow a gap, and for hints a detail read cannot settle. */
  refresh(): Promise<void> | void;
  /** Reads only these workspaces' documents. Without it, every burst reads the whole catalog. */
  workspaces?(targets: CatalogHintTarget[]): Promise<void> | void;
  /** A pull_request hint: the workspace's commit, branch or upstream moved, so its Git refs may have too. */
  gitRefs?(target: CatalogHintTarget): void;
  modeChanged(): void;
},
  /** The current state, asked once: main announces it only on change, so a renderer that subscribed later would never learn it. */
  query?: () => Promise<{ catalogEvents?: unknown }>): { active(): boolean; catchUp(): void; stop(): void } {
  let active = false, stopped = false;
  const offs: Array<() => void> = [];
  let timer: ReturnType<typeof setTimeout> | undefined, reading = false, again = false;
  // The burst being gathered; `whole` once one of its hints needs the whole list.
  let pending = new Map<string, CatalogHintTarget>(), whole = false;
  const run = (read: () => Promise<void> | void) => {
    try { return Promise.resolve(read()); } catch (error) { return Promise.reject(error); }
  };
  const read = (all: boolean) => {
    timer = undefined;
    if (stopped) return;
    const targets = [...pending.values()];
    all ||= whole || !on.workspaces || targets.length > CATALOG_HINT_DETAIL_LIMIT;
    pending = new Map(); whole = false;
    reading = true;
    const flight = all ? run(on.refresh) : run(() => on.workspaces!(targets)).catch(() => stopped ? undefined : run(on.refresh));
    void flight.catch(() => {}).finally(() => {
      reading = false;
      if (again && !stopped) { again = false; arm(); }
    });
  };
  const arm = () => { if (timer === undefined && !stopped) timer = setTimeout(() => read(false), CATALOG_HINT_COALESCE_MS); };
  const hint = (target: CatalogHintTarget, change: string) => {
    if (stopped) return;
    if (change === "deleted") whole = true;
    pending.set(`${target.organizationId}/${target.workspaceId}`, target);
    if (reading) again = true; else arm();
  };
  /** The stream's ready may follow a gap: read now unless one is already in flight (then once after it). */
  const now = () => {
    if (stopped) return;
    whole = true;
    if (reading) { again = true; return; }
    clearTimeout(timer); read(true);
  };
  const subscribe = (name: string, handler: (payload: unknown) => void) => {
    void listen(name, handler).then(off => { if (stopped) off(); else offs.push(off); }, () => {});
  };
  let announced = false;
  const apply = (payload: unknown) => {
    setCatalogTrust(payload);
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
    const change = payload as { organizationId?: unknown; workspaceId?: unknown; change?: unknown; detail?: unknown } | null;
    if (!active || typeof change?.organizationId !== "string" || typeof change.workspaceId !== "string") return;
    const target = { organizationId: change.organizationId, workspaceId: change.workspaceId };
    // An upstream-only move (detail:false) changed no workspace document: its Git refs are the only read.
    if (!(change.change === "pull_request" && change.detail === false)) hint(target, typeof change.change === "string" ? change.change : "");
    if (change.change === "pull_request" && !stopped) on.gitRefs?.(target);
  });
  return { active: () => active, catchUp: now, stop: () => { stopped = true; clearTimeout(timer); timer = undefined; for (const off of offs.splice(0)) off(); setCatalogTrust(null); } };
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
