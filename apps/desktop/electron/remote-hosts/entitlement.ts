import type { RemoteHostsAuthorizer, RemoteHostsIdentity } from "./service";

/**
 * Who may turn remote workspaces on: whom Zeros' server says in `/v1/me`,
 * where the window reads the same. No role or list of people is in the app.
 * Held in Electron main's memory only, bound to the account, its session and
 * the control-plane API it was read from. It is read once per account
 * session (one lookup shared by every caller that needs it) and forgotten on
 * sign-out, an account or session change, revocation and an authorization
 * change, never asked per remote operation. Only a window that turns them on
 * after a no asks again. Nothing about workspaces, hosts or their content
 * goes to the control plane for it.
 */

export interface RemoteHostsEntitlementDeps {
  /** One authenticated `/v1/me` for main's active session, with the account it answered for. */
  lookup: () => Promise<{ accountId: string; remoteMachines: boolean }>;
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

  /** Whether a read decided this account session; a failed or missing read leaves it undecided. */
  decided(identity: RemoteHostsIdentity): boolean {
    return this.known?.key === this.key(identity);
  }

  /** Reads it for this account session unless it is known or being read; a failed read changes nothing. `again`: after a no as well. */
  ensure(identity: RemoteHostsIdentity, again = false): Promise<void> {
    const key = this.key(identity);
    if (this.known?.key === key && (this.known.entitled || !again)) return Promise.resolve();
    if (this.inflight?.key === key) return this.inflight.done;
    const epoch = this.epoch;
    const done = this.deps.lookup().then(
      result => {
        if (epoch !== this.epoch) return;
        // Answered for another account (main's session moved meanwhile): nothing is learned.
        if (result.accountId !== identity.account) return;
        this.known = { key, entitled: result.remoteMachines };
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
   * retiring a parked account must not discard what is known of the active one,
   * nor a read of it that is still out.
   */
  invalidateFor(identity: RemoteHostsIdentity): void {
    const key = this.key(identity);
    if (this.known?.key === key || this.inflight?.key === key) this.invalidate();
  }
}
