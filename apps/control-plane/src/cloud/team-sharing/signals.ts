import type pg from "pg";
import { postgresNotificationSubscription } from "../../postgres-notifications.js";
import { HttpError } from "../../authz.js";
import { securityEventScope } from "../../security-events.js";

export type TeamHint = "changed" | "presence" | "authority" | "gap";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A stream's own person, and its workspace's organization once admission has read it. */
export type TeamStreamScope = { user: string; organizationId?: string };

export class CloudTeamSignals {
  private readonly listeners = new Map<string,Set<(hint: TeamHint) => void>>();
  private readonly scopes = new Map<(hint: TeamHint) => void, TeamStreamScope>();
  private count = 0;
  private readonly subscription;
  /** `securityScopes` (SECURITY_EVENT_SCOPED_WAKES): a security event that names its person or organization wakes only
   * the streams of that person, of that organization's workspaces, and those whose organization is not known yet. */
  constructor(pool: pg.Pool, options: { securityScopes?: boolean } = {}) {
    this.subscription = postgresNotificationSubscription(pool,{
      channels: ["zeros_cloud_v2_team","zeros_cloud_v2_presence","zeros_security_event","zeros_cloud_github_access"],
      onDisconnect: () => this.all("gap"),
      onNotification: notice => {
        if (notice.channel === "zeros_security_event" && options.securityScopes) { this.authority(securityEventScope(notice.payload)); return; }
        if (notice.channel === "zeros_security_event" || notice.channel === "zeros_cloud_github_access") { this.all("authority"); return; }
        const id = notice.payload ?? "";
        if (!UUID.test(id)) return;
        for (const listener of this.listeners.get(id) ?? []) listener(notice.channel === "zeros_cloud_v2_presence" ? "presence" : "changed");
      },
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
