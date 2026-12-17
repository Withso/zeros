import type Database from "better-sqlite3";
import { createHmac } from "node:crypto";
import { REMOTE_PAIRING_TTL_MS } from "@zeros/protocol/remote-pairing";
import { randomToken } from "@zeros/protocol/relay/credentials";
import type { Pass } from "@zeros/protocol/relay/passes";
import { withImmediate } from "./host-db";

const minute = 60_000;

export interface RelayBroker {
  issue(scope: Pass["scope"], until?: number): Promise<Pass>;
  revoke(id: string): Promise<void>;
}

type Route = {
  pass_id: string;
  issue_set: number;
  scope: Pass["scope"];
  expires_at: number;
  controller_id: string | null;
  invitation_id: string | null;
  mode: "pair" | "reentry" | null;
  claimed_key: string | null;
  deadline: number | null;
};

/** A route only says which proof to expect. A device registration and its
 * current grant always come from HostControllers, including after restart. */
export class RelayRoutes {
  private draining?: Promise<void>;

  constructor(
    private readonly db: Database.Database,
    readonly roomId: string,
    // Independent per-profile root from the host's private key store.
    private readonly invitationKey: Uint8Array,
    private readonly broker: RelayBroker,
    private readonly now: () => number,
    private readonly environment: "dev" | "staging" = "dev",
  ) {
    if (invitationKey.length !== 32) throw new Error("missing-invitation-key");
    this.invitationKey = invitationKey.slice();
  }

  secret(id: string) {
    return createHmac("sha256", this.invitationKey)
      .update(["zeros.remote.v4/invitation-secret", this.environment, this.roomId, id].join("\0")).digest("base64url");
  }

  async invite(mode: "pair" | "reentry") {
    const id = randomToken(16);
    const now = this.now();
    const pass = await this.broker.issue("pairing", now + 45 * minute);
    try {
      const deadline = Math.min(now + 10 * minute, pass.exp);
      if (pass.roomId !== this.roomId || pass.scope !== "pairing" || this.now() >= deadline) throw new Error("invalid-pass");
      this.db.prepare(`INSERT INTO host_relay_routes
        (room_id, pass_id, scope, expires_at, invitation_id, mode, deadline) VALUES (?, ?, 'pairing', ?, ?, ?, ?)`)
        .run(this.roomId, pass.passId, pass.exp, id, mode, deadline);
      return { invitationId: id, secret: this.secret(id), mode, pass };
    } catch (error) {
      await this.broker.revoke(pass.passId).catch(() => undefined);
      throw error;
    }
  }

  find(passId: string): Route | undefined {
    const time = this.now();
    return this.db.prepare(`SELECT * FROM host_relay_routes
      WHERE room_id = ? AND pass_id = ? AND revoked = 0 AND expires_at > ? AND (deadline IS NULL OR deadline > ?)`)
      .get(this.roomId, passId, time, time) as Route | undefined;
  }

  pending(): Route | undefined {
    return this.db.prepare(`SELECT * FROM host_relay_routes WHERE room_id = ? AND scope = 'pairing'
      AND controller_id IS NULL AND claimed_key IS NOT NULL AND revoked = 0 AND deadline > ?`)
      .get(this.roomId, this.now()) as Route | undefined;
  }

  claim(passId: string, key: string, known: boolean) {
    return withImmediate(this.db, () => {
      const row = this.find(passId);
      if (!row?.invitation_id || (row.claimed_key && row.claimed_key !== key) || (row.mode === "reentry" && !known))
        throw new Error("invalid-invitation");
      const pending = this.pending();
      if (!known && pending && pending.pass_id !== passId) throw new Error("pairing-busy");
      if (row.claimed_key) return row;
      const deadline = Math.min(row.expires_at, this.now() + REMOTE_PAIRING_TTL_MS);
      this.db.prepare("UPDATE host_relay_routes SET claimed_key = ?, deadline = ? WHERE room_id = ? AND pass_id = ?")
        .run(key, deadline, this.roomId, passId);
      return { ...row, claimed_key: key, deadline };
    });
  }

  /** Called in the same transaction that inserts a new device and grant. */
  commit(passId: string, key: string, controllerId: string) {
    const now = this.now();
    const { changes } = this.db.prepare(`UPDATE host_relay_routes SET controller_id = ?, deadline = min(expires_at, ?)
      WHERE room_id = ? AND pass_id = ? AND revoked = 0 AND controller_id IS NULL AND claimed_key = ? AND deadline > ?`)
      .run(controllerId, now + 30 * minute, this.roomId, passId, key, now);
    if (changes !== 1) throw new Error("expired-invitation");
  }

  /** Issue privately. Neither pass can be delivered before the final grant
   * check and the two local bindings commit together. */
  async issue(controllerId: string, until: number | undefined, validate: () => void) {
    const issued = await Promise.allSettled([
      this.broker.issue("session", until), this.broker.issue("reentry", until),
    ]);
    try {
      const [session, reentry] = issued.map(r => {
        if (r.status !== "fulfilled") throw new Error("pass-unavailable");
        return r.value;
      });
      if (session.scope !== "session" || reentry.scope !== "reentry" || session.epoch !== reentry.epoch)
        throw new Error("invalid-pass");
      withImmediate(this.db, () => {
        const { generation } = this.db.prepare(`SELECT COALESCE(MAX(issue_set), 0) + 1 AS generation
          FROM host_relay_routes WHERE room_id = ? AND controller_id = ?`)
          .get(this.roomId, controllerId) as { generation: number };
        for (const p of [session, reentry]) {
          if (p.roomId !== this.roomId || p.exp <= this.now() || (until !== undefined && p.exp > until))
            throw new Error("invalid-pass");
          this.db.prepare(`INSERT INTO host_relay_routes
            (room_id, pass_id, scope, expires_at, controller_id, issue_set) VALUES (?, ?, ?, ?, ?, ?)`)
            .run(this.roomId, p.passId, p.scope, p.exp, controllerId, generation);
        }
        validate();
      });
      return { session, reentry };
    } catch (error) {
      // Keep a retryable revocation even if the connector just disconnected.
      for (const r of issued) if (r.status === "fulfilled") {
        const p = r.value;
        this.db.prepare(`INSERT OR IGNORE INTO host_relay_routes
          (room_id, pass_id, scope, expires_at, controller_id, revoked) VALUES (?, ?, ?, ?, ?, 1)`)
          .run(this.roomId, p.passId, p.scope, p.exp, controllerId);
      }
      throw error;
    }
  }

  /** A signed login proves that this pair reached the controller. Keep the
   * presented pair, any in use by other sessions and the newest outstanding
   * response. A dropped welcome can be retried with the previous pair. */
  acknowledged(controllerId: string, passId: string, active: Iterable<string>) {
    const presented = this.find(passId);
    if (!presented || presented.scope === "pairing" || presented.controller_id !== controllerId)
      throw new Error("unknown-pass");
    const keep = new Set([presented.issue_set]);
    for (const id of active) {
      const route = this.find(id);
      if (route?.controller_id === controllerId) keep.add(route.issue_set);
    }
    const generations = this.db.prepare(`SELECT DISTINCT issue_set FROM host_relay_routes
      WHERE room_id = ? AND controller_id = ? AND scope <> 'pairing' AND revoked = 0 ORDER BY issue_set DESC`)
      .all(this.roomId, controllerId) as { issue_set: number }[];
    const latest = generations[0]?.issue_set;
    if (latest > presented.issue_set) keep.add(latest);
    const retire = this.db.prepare(`UPDATE host_relay_routes SET revoked = 1
      WHERE room_id = ? AND controller_id = ? AND scope <> 'pairing' AND issue_set = ? AND revoked = 0`);
    withImmediate(this.db, () => {
      for (const { issue_set } of generations) {
        if (!keep.has(issue_set)) retire.run(this.roomId, controllerId, issue_set);
      }
    });
  }

  cancel(id: string) {
    this.db.prepare("UPDATE host_relay_routes SET revoked = 1 WHERE room_id = ? AND invitation_id = ? AND revoked = 0")
      .run(this.roomId, id);
  }

  retire(controllerId: string, invitationOnly = false) {
    this.db.prepare(`UPDATE host_relay_routes SET revoked = 1
      WHERE room_id = ? AND controller_id = ? AND revoked = 0 AND (? = 0 OR scope = 'pairing')`)
      .run(this.roomId, controllerId, Number(invitationOnly));
  }

  /** Retry on connector attach and during the host's expiry sweep. Device
   * revocation already invalidated every route in its SQLite transaction. */
  async flush() {
    while (this.draining) await this.draining;
    const now = this.now();
    this.db.prepare("DELETE FROM host_relay_routes WHERE room_id = ? AND expires_at <= ?").run(this.roomId, now);
    this.db.prepare("UPDATE host_relay_routes SET revoked = 1 WHERE room_id = ? AND revoked = 0 AND deadline <= ?")
      .run(this.roomId, now);
    this.draining = this.drain();
    try {
      await this.draining;
    } finally {
      this.draining = undefined;
    }
  }

  private async drain() {
    const pending = this.db.prepare("SELECT pass_id FROM host_relay_routes WHERE room_id = ? AND revoked = 1")
      .all(this.roomId) as Array<{ pass_id: string }>;
    for (const { pass_id } of pending) {
      await this.broker.revoke(pass_id);
      this.db.prepare("DELETE FROM host_relay_routes WHERE room_id = ? AND pass_id = ? AND revoked = 1")
        .run(this.roomId, pass_id);
    }
  }
}
