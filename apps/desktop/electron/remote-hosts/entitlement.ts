import type { RemoteHostsAuthorizer, RemoteHostsIdentity } from "./service";

/**
 * Who may turn remote workspaces on, from the account's database-backed
 * `/v1/me` staff role: the same roles the renderer's internal features use.
 * Held in Electron main's memory only, bound to the account, its session and
 * the control-plane API it was read from. It is read once per account
 * session (one lookup shared by every caller that needs it) and forgotten on
 * sign-out, an account or session change, revocation and an authorization
 * change, never asked per remote operation. Nothing about workspaces, hosts
 * or their content goes to the control plane for it.
 */
export const REMOTE_HOSTS_STAFF_ROLES: ReadonlySet<string> = new Set(["developer", "platform_owner"]);

export interface RemoteHostsEntitlementDeps {
  /** One authenticated `/v1/me` for main's active session, with the account it answered for. */
  lookup: () => Promise<{ accountId: string; staffRole: string | null }>;
  /** The control-plane API main's session belongs to. */
  api: () => string;
}

export class RemoteHostsEntitlements implements RemoteHostsAuthorizer {
  private known: { key: string; entitled: boolean } | null = null;
  private inflight: { key: string; done: Promise<void> } | null = null;
  /** Moved on by every invalidation: a lookup that started before it never decides. */
  private epoch = 0;

  constructor(private readonly deps: RemoteHostsEntitlementDeps) {}

  private key(identity: RemoteHostsIdentity): string {
    return JSON.stringify([identity.account, identity.session, this.deps.api()]);
  }

  /** What main already knows for this account session; unknown is not entitled. */
  entitled(identity: RemoteHostsIdentity): boolean {
    const known = this.known;
    return !!known && known.key === this.key(identity) && known.entitled;
  }

  /** Whether a read decided this account session's role; a failed or missing read leaves it undecided. */
  decided(identity: RemoteHostsIdentity): boolean {
    return this.known?.key === this.key(identity);
  }

  /** Reads the role for this account session unless it is known or being read; a failed read stays unknown. */
  ensure(identity: RemoteHostsIdentity): Promise<void> {
    const key = this.key(identity);
    if (this.known?.key === key) return Promise.resolve();
    if (this.inflight?.key === key) return this.inflight.done;
    const epoch = this.epoch;
    const done = this.deps.lookup().then(
      result => {
        if (epoch !== this.epoch) return;
        // Answered for another account (main's session moved meanwhile): nothing is learned.
        if (result.accountId !== identity.account) return;
        this.known = { key, entitled: result.staffRole !== null && REMOTE_HOSTS_STAFF_ROLES.has(result.staffRole) };
      },
      () => {},
    ).finally(() => {
      if (this.inflight?.done === done) this.inflight = null;
    });
    this.inflight = { key, done };
    return done;
  }

  invalidate(): void {
    this.epoch += 1;
    this.known = null;
    this.inflight = null;
  }

  /**
   * Forgets what is known or being read for this one account session only:
   * retiring a parked account must not discard the active account's role,
   * nor a read of it that is still out.
   */
  invalidateFor(identity: RemoteHostsIdentity): void {
    const key = this.key(identity);
    if (this.known?.key === key || this.inflight?.key === key) this.invalidate();
  }
}
