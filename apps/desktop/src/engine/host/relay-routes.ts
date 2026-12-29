import type Database from "better-sqlite3";
import { createHmac } from "node:crypto";
import { REMOTE_PAIRING_TTL_MS } from "@zeros/protocol/remote-pairing";
import { type CommittedCode, pairingInvitationId } from "@zeros/protocol/relay/credentials";
import type { Pass } from "@zeros/protocol/relay/passes";
import { RelayPassLimit, type HeldPair, RelayRestoreRefused, type RestoreRefusal } from "../transport/relay-link";
import { withImmediate } from "./host-db";
import { type HostRelayEnvironment } from "@zeros/protocol/relay/environments";

const minute = 60_000;

/** How many codes one invitation gives a device that commits to its number. Each counts when its offer leaves, confirmed or not. */
export const PAIRING_OFFERS = 3;

/** At most ten restores a second: half the room's control rate (20 a second, bursts of 40), the rest for the host's own commands. */
export const RECOVERY_RESTORE_INTERVAL_MS = 100;
/** A recovery pass lasts a year, the room's own limit for the scope, and never past its controller's grant. */
export const RECOVERY_PASS_MS = 365 * 24 * 60 * minute;
/**
 * At most one recovery pass per controller this often. Each costs the room
 * a publish, a revoke and a stored revoked pass, so a device that keeps
 * asking cannot spend the room's storage writes.
 */
export const RECOVERY_ISSUE_INTERVAL_MS = 10 * minute;
/** A recovery pass this close to its expiry is not restored: its device could hardly use it. */
export const RECOVERY_RESTORE_MARGIN_MS = 60 * minute;

export interface RelayBroker {
  issue(scope: Pass["scope"], until?: number): Promise<Pass>;
  keep?(pair: HeldPair): Promise<{ session: Pass; reentry: Pass }>;
  revoke(id: string): Promise<void>;
  /** Brings a recovery pass of an earlier registration into the connected room; throws RelayRestoreRefused when the room names why not. */
  restore?(pass: { passId: string; epoch: number; exp: number }): Promise<void>;
}

/** What one restore round did, by count; never which passes. */
export interface RestoreRound {
  restored: number;
  refused: Partial<Record<RestoreRefusal, number>>;
  /** The room is full: the round stopped, and the rest waits for the next one. */
  limited: boolean;
  /** The connector went away; the next connection restores the rest. */
  interrupted: boolean;
}

/** After the room refuses a restore as full: 30 s doubling to 10 min, the last fifth random. */
export const RECOVERY_LIMIT_FIRST_MS = 30_000;
export const RECOVERY_LIMIT_MAX_MS = 10 * 60_000;

/**
 * Runs restore rounds for one connection: the first at once, and after a
 * round that stopped at a full room another after a growing wait, while
 * `live` holds. Each round is reported by count only, and a failed round
 * by its error's name. Returns a cancel.
 */
export function restoreRounds(round: () => Promise<RestoreRound>, options: {
  live(): boolean; log(line: string): void; random?: () => number;
  later?: (run: () => void, ms: number) => { cancel(): void };
}): () => void {
  const random = options.random ?? Math.random;
  const later = options.later ?? ((run, ms) => {
    const timer = setTimeout(run, ms);
    timer.unref?.();
    return { cancel: () => clearTimeout(timer) };
  });
  let delay = RECOVERY_LIMIT_FIRST_MS, pending: { cancel(): void } | undefined, cancelled = false;
  const run = () => {
    pending = undefined;
    if (cancelled || !options.live()) return;
    void round().then(result => {
      const refused = Object.entries(result.refused).map(([reason, n]) => `${n} ${reason}`).join(", ");
      if (result.restored || refused) options.log(`Restored ${result.restored} recovery passes into the Relay room${refused ? `; refused: ${refused}` : ""}.`);
      if (!result.limited || cancelled || !options.live()) return;
      pending = later(run, delay * (0.8 + 0.2 * random()));
      delay = Math.min(delay * 2, RECOVERY_LIMIT_MAX_MS);
    }, error => {
      // A round that fails while its connection still lives names only the error's kind: its message may carry a pass ID.
      if (!cancelled && options.live()) options.log(`Recovery restore stopped: ${error instanceof Error ? error.name : "unknown error"}.`);
    });
  };
  // After the current turn: a round never delays the connection it starts on.
  pending = later(run, 0);
  return () => {
    cancelled = true;
    pending?.cancel();
  };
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
  offers: number;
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
    private readonly environment: HostRelayEnvironment = "dev",
  ) {
    if (invitationKey.length !== 32) throw new Error("missing-invitation-key");
    this.invitationKey = invitationKey.slice();
  }

  secret(id: string) {
    return createHmac("sha256", this.invitationKey)
      .update(["zeros.remote.v4/invitation-secret", this.environment, this.roomId, id].join("\0")).digest("base64url");
  }

  async invite(mode: "pair" | "reentry", code: CommittedCode = "offered") {
    const id = pairingInvitationId(code);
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

  inviting(id: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM host_relay_routes WHERE room_id = ? AND invitation_id = ? AND scope = 'pairing'
      AND controller_id IS NULL AND revoked = 0 AND deadline > ?`).get(this.roomId, id, this.now());
  }

  adding(): boolean {
    return !!this.db.prepare(`SELECT 1 FROM host_relay_routes WHERE room_id = ? AND scope = 'pairing'
      AND controller_id IS NULL AND revoked = 0 AND deadline > ?`).get(this.roomId, this.now());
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

  /** Saved before the offer leaves: neither a lost connection nor a restart gives a fourth. */
  offer(passId: string): boolean {
    return this.db.prepare(`UPDATE host_relay_routes SET offers = offers + 1
      WHERE room_id = ? AND pass_id = ? AND scope = 'pairing' AND revoked = 0 AND offers < ?`)
      .run(this.roomId, passId, PAIRING_OFFERS).changes === 1;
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
  async issue(controllerId: string, until: number | undefined, validate: () => void, currentSession?: string) {
    try {
      return await this.issuePair(controllerId, until, validate);
    } catch (error) {
      if (!(error instanceof RelayPassLimit)) throw error;
    }
    await this.flush();
    validate();
    try {
      return await this.issuePair(controllerId, until, validate);
    } catch (error) {
      if (!(error instanceof RelayPassLimit) || !currentSession || !this.broker.keep) throw error;
      // Only the verified session and its own live partner. Never turn a recovery or re-entry into a session.
      const session = this.find(currentSession);
      if (!session || session.scope !== "session" || session.controller_id !== controllerId) throw error;
      const reentry = this.db.prepare(`SELECT pass_id, expires_at FROM host_relay_routes WHERE room_id = ?
        AND controller_id = ? AND issue_set = ? AND scope = 'reentry' AND revoked = 0 AND expires_at > ?`)
        .get(this.roomId, controllerId, session.issue_set, this.now()) as Pick<Route, "pass_id" | "expires_at"> | undefined;
      if (!reentry || (until !== undefined && Math.max(session.expires_at, reentry.expires_at) > until)) throw error;
      const pair = await this.broker.keep({ session: { passId: currentSession, exp: session.expires_at },
        reentry: { passId: reentry.pass_id, exp: reentry.expires_at } });
      validate();
      if (!this.find(currentSession) || !this.find(reentry.pass_id)) throw error;
      return pair;
    }
  }

  private async issuePair(controllerId: string, until: number | undefined, validate: () => void) {
    const issued = await Promise.allSettled([
      this.broker.issue("session", until), this.broker.issue("reentry", until),
    ]);
    try {
      const [session, reentry] = issued.map(r => {
        if (r.status === "rejected") {
          if (r.reason instanceof RelayPassLimit) throw r.reason;
          throw new Error("pass-unavailable");
        }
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

  /**
   * This controller's one recovery pass, issued afresh: the host keeps no
   * signature, so a pass it handed out before cannot be given again. The new
   * row and the revocation of every older one commit together, so the room
   * is told to drop the older ones before anything else is issued. A revoke
   * the room missed, after a crash or a lost connection, is sent again first.
   */
  async recovery(controllerId: string, until: number | undefined, validate: () => void) {
    await this.flush();
    const pass = await this.broker.issue("recovery", until);
    try {
      if (pass.scope !== "recovery" || pass.roomId !== this.roomId || pass.exp <= this.now() || (until !== undefined && pass.exp > until))
        throw new Error("invalid-pass");
      withImmediate(this.db, () => {
        this.db.prepare(`INSERT INTO host_relay_routes (room_id, pass_id, scope, expires_at, controller_id, epoch)
          VALUES (?, ?, 'recovery', ?, ?, ?)`).run(this.roomId, pass.passId, pass.exp, controllerId, pass.epoch);
        this.db.prepare(`UPDATE host_relay_routes SET revoked = 1
          WHERE room_id = ? AND controller_id = ? AND scope = 'recovery' AND revoked = 0 AND pass_id <> ?`)
          .run(this.roomId, controllerId, pass.passId);
        validate();
      });
    } catch (error) {
      this.db.prepare(`INSERT OR IGNORE INTO host_relay_routes
        (room_id, pass_id, scope, expires_at, controller_id, epoch, revoked) VALUES (?, ?, 'recovery', ?, ?, ?, 1)`)
        .run(this.roomId, pass.passId, pass.exp, controllerId, pass.epoch);
      throw error;
    }
    // The older passes leave the room now; one the room misses is sent again by the next flush.
    void this.flush().catch(() => undefined);
    return pass;
  }

  /** When `passId` is this controller's live recovery pass, its expiry; otherwise undefined. */
  recoveryExpiry(controllerId: string, passId: string): number | undefined {
    const row = this.db.prepare(`SELECT expires_at FROM host_relay_routes WHERE room_id = ? AND pass_id = ? AND controller_id = ?
      AND scope = 'recovery' AND revoked = 0 AND expires_at > ?`).get(this.roomId, passId, controllerId, this.now()) as
      { expires_at: number } | undefined;
    return row?.expires_at;
  }

  /** A signed login proves that this pair reached the controller. Keep the
   * presented pair, any in use by other sessions and the newest outstanding
   * response. A dropped welcome can be retried with the previous pair. A
   * recovery pass is no pair's: it stays until its controller replaces it. */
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
      WHERE room_id = ? AND controller_id = ? AND scope IN ('session', 'reentry') AND revoked = 0 ORDER BY issue_set DESC`)
      .all(this.roomId, controllerId) as { issue_set: number }[];
    const latest = generations[0]?.issue_set;
    if (latest > presented.issue_set) keep.add(latest);
    const retire = this.db.prepare(`UPDATE host_relay_routes SET revoked = 1
      WHERE room_id = ? AND controller_id = ? AND scope IN ('session', 'reentry') AND issue_set = ? AND revoked = 0`);
    withImmediate(this.db, () => {
      for (const { issue_set } of generations) {
        if (!keep.has(issue_set)) retire.run(this.roomId, controllerId, issue_set);
      }
    });
  }

  /**
   * Brings this room's recovery passes of earlier registrations into the
   * registration `epoch`, one at a time and paced, skipping any close to
   * expiry and any already restored into it. Only passes of this room ID
   * are sent: the room was registered again with the same ID and key. A
   * refused pass that is expired, invalid or revoked is retired here too,
   * so it is never sent again; one the room holds under another epoch or
   * expiry (`conflict`) is logged once and left alone for this
   * registration. `limit` stops the round; a later round resumes with what
   * is left. `live` ends the round early when the connector changed.
   */
  async restore(epoch: number, options: {
    live(): boolean; pause?: (ms: number) => Promise<void>; log?: (line: string) => void;
  }): Promise<RestoreRound> {
    const round: RestoreRound = { restored: 0, refused: {}, limited: false, interrupted: false };
    const restore = this.broker.restore?.bind(this.broker);
    if (!restore) return { ...round, interrupted: true };
    const pause = options.pause ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
    const rows = this.db.prepare(`SELECT pass_id, epoch, expires_at FROM host_relay_routes
      WHERE room_id = ? AND scope = 'recovery' AND revoked = 0 AND epoch <> ? AND (restored_epoch IS NULL OR restored_epoch <> ?)
        AND expires_at > ? ORDER BY expires_at DESC, pass_id`)
      .all(this.roomId, epoch, epoch, this.now() + RECOVERY_RESTORE_MARGIN_MS) as { pass_id: string; epoch: number; expires_at: number }[];
    const restored = this.db.prepare(`UPDATE host_relay_routes SET restored_epoch = ?
      WHERE room_id = ? AND pass_id = ? AND scope = 'recovery' AND revoked = 0`);
    const retired = this.db.prepare(`UPDATE host_relay_routes SET revoked = 1
      WHERE room_id = ? AND pass_id = ? AND scope = 'recovery' AND revoked = 0`);
    for (const [i, row] of rows.entries()) {
      if (!options.live()) return { ...round, interrupted: true };
      if (i) await pause(RECOVERY_RESTORE_INTERVAL_MS);
      if (!options.live()) return { ...round, interrupted: true };
      try {
        await restore({ passId: row.pass_id, epoch: row.epoch, exp: row.expires_at });
        restored.run(epoch, this.roomId, row.pass_id);
        round.restored++;
      } catch (error) {
        if (!(error instanceof RelayRestoreRefused)) return { ...round, interrupted: true };
        round.refused[error.reason] = (round.refused[error.reason] ?? 0) + 1;
        if (error.reason === "limit") return { ...round, limited: true };
        if (error.reason === "conflict") {
          options.log?.(`Relay holds recovery pass ${row.pass_id.slice(0, 6)}… under another registration; it is not restored.`);
          restored.run(epoch, this.roomId, row.pass_id);
        } else retired.run(this.roomId, row.pass_id);
      }
    }
    return round;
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
