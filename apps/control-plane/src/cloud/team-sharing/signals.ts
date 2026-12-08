import type pg from "pg";
import { postgresNotificationSubscription } from "../../postgres-notifications.js";
import { HttpError } from "../../authz.js";
import { securityEventScope } from "../../security-events.js";

/** `changed`: any part of the workspace may have changed. `detail` and `history` (CLOUD_V2_TEAM_CHANGE_PARTS) name one. */
export type TeamHint = "changed" | "detail" | "history" | "presence" | "authority" | "gap";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PART = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(detail|history)$/;
/** A stream's own person, and its workspace's organization once admission has read it. */
export type TeamStreamScope = { user: string; organizationId?: string };

export class CloudTeamSignals {
  private readonly listeners = new Map<string,Set<(hint: TeamHint) => void>>();
  private readonly scopes = new Map<(hint: TeamHint) => void, TeamStreamScope>();
  private count = 0;
  /** changeParts: this delivery turn's workspaces with a part notice, and those with a bare one (flushed together). */
  private readonly parted = new Set<string>();
  private readonly bare = new Set<string>();
  private flushQueued = false;
  private readonly subscription;
  /** `securityScopes` (SECURITY_EVENT_SCOPED_WAKES): a security event that names its person or organization wakes only
   * the streams of that person, of that organization's workspaces, and those whose organization is not known yet.
   * `changeParts` (CLOUD_V2_TEAM_CHANGE_PARTS): a part notice wakes its streams with `detail` or `history`. A
   * transaction's notices arrive together and are dispatched synchronously, so its bare notice is judged once that
   * delivery turn ends: with a part for the same workspace it adds nothing, and without one (an older trigger, or a
   * transaction split across socket reads) it still wakes them with `changed`, a read too many rather than one lost. */
  constructor(pool: pg.Pool, options: { securityScopes?: boolean; changeParts?: boolean } = {}) {
    this.subscription = postgresNotificationSubscription(pool,{
      channels: ["zeros_cloud_v2_team","zeros_cloud_v2_presence","zeros_security_event","zeros_cloud_github_access",
        ...(options.changeParts ? ["zeros_cloud_v2_team_part"] : [])],
      onDisconnect: () => { this.parted.clear(); this.bare.clear(); this.all("gap"); },
      onNotification: notice => {
        if (notice.channel === "zeros_security_event" && options.securityScopes) { this.authority(securityEventScope(notice.payload)); return; }
        if (notice.channel === "zeros_security_event" || notice.channel === "zeros_cloud_github_access") { this.all("authority"); return; }
        if (notice.channel === "zeros_cloud_v2_team_part") {
          const [, id, part] = PART.exec(notice.payload ?? "") ?? [];
          const listeners = id ? this.listeners.get(id) : undefined;
          if (!listeners) return;
          this.parted.add(id!); this.flushTurn();
          for (const listener of listeners) listener(part as "detail" | "history");
          return;
        }
        const id = notice.payload ?? "";
        if (!UUID.test(id)) return;
        if (options.changeParts && notice.channel === "zeros_cloud_v2_team") {
          if (this.listeners.has(id)) { this.bare.add(id); this.flushTurn(); }
          return;
        }
        for (const listener of this.listeners.get(id) ?? []) listener(notice.channel === "zeros_cloud_v2_presence" ? "presence" : "changed");
      },
    });
  }
  private flushTurn() {
    if (this.flushQueued) return;
    this.flushQueued = true;
    queueMicrotask(() => {
      this.flushQueued = false;
      const bare = [...this.bare].filter(id => !this.parted.has(id));
      this.bare.clear(); this.parted.clear();
      for (const id of bare) for (const listener of this.listeners.get(id) ?? []) listener("changed");
    });
  }
  private all(hint: TeamHint) { for (const listeners of this.listeners.values()) for (const listener of listeners) listener(hint); }
  private authority(scope: { organizations: string[]; people: string[] } | null) {
    if (!scope) { this.all("authority"); return; }
    for (const listeners of this.listeners.values()) for (const listener of listeners) {
      const own = this.scopes.get(listener);
      if (!own || scope.people.includes(own.user) || own.organizationId === undefined
        || scope.organizations.includes(own.organizationId)) listener("authority");
    }
  }
  /** `scope`: the stream's own person and organization; without it, every security event wakes the stream. */
  subscribe(id: string, listener: (hint: TeamHint) => void, scope?: TeamStreamScope): () => void {
    if (this.count>=1024) throw new HttpError(429,"rate_limited","Too many workspace streams");
    const listeners = this.listeners.get(id) ?? new Set(); listeners.add(listener); this.listeners.set(id,listeners); this.count++;
    if (scope) this.scopes.set(listener, scope);
    return () => { if (listeners.delete(listener)) this.count--; this.scopes.delete(listener); if (!listeners.size) this.listeners.delete(id); };
  }
  start() { return this.subscription.start(); }
  healthy() { return this.subscription.healthy(); }
  async close() { this.all("gap"); await this.subscription.stop(); }
}
