import { Directory, directory, routeRequest } from "./access";
import { issuerMounted, issuerRequest } from "./issuer-route";
import { requestKeys, ticketKeys } from "./keys";
import { Room } from "./room";
export { Room, Directory };
import type { ReservationResult } from "./issuer";
import { DurableObject } from "cloudflare:workers";
import {
  authenticate,
  encode,
  issuerRequestLife,
  ticketLife,
  validId,
  validKey,
  type Reservation,
  type Environment,
} from "./ticket";

export interface Bindings {
  DIRECTORY: DurableObjectNamespace<Directory>;
  ROOM_LIMIT: RateLimit;
  PASS_LIMIT: RateLimit;
  OWNERS: DurableObjectNamespace<OwnerRooms>;
  ROOMS: DurableObjectNamespace<Room>;
  ENVIRONMENT: Environment;
  TICKET_PUBLIC_KEY: string;
  /** The private issuer's request key. Without it the issuer routes do not exist. */
  ISSUER_KEY?: string;
  /** Both of the issuer's next secret, from before the server signs with it until it signs with nothing else. */
  NEXT_TICKET_PUBLIC_KEY?: string;
  NEXT_ISSUER_KEY?: string;
  ENABLED: string;
  SLOW_AFTER_DAILY?: string;
  /** "1": more computers for an account, and more devices for a computer that can serve them. */
  MANY_DEVICES?: string;
  MANY_PASSES?: string;
  RUN_UNTIL?: string;
}
type Slot = Reservation & {
  state: "reserved" | "binding" | "active" | "deleting";
};
const HOUR = 3_600_000;
/** One account's computers, and how often they may ask for a ticket in an hour. */
const usual = { rooms: 10, tickets: 30 }, many = { rooms: 200, tickets: 400 };

export class OwnerRooms extends DurableObject<Bindings> {
  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS slots(
        roomId TEXT PRIMARY KEY, owner TEXT NOT NULL, roomKey TEXT NOT NULL,
        slot TEXT UNIQUE NOT NULL, issuedAt INTEGER NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('reserved','binding','active','deleting'))
      );
      CREATE TABLE IF NOT EXISTS issues(at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS requests(nonce TEXT PRIMARY KEY, at INTEGER NOT NULL);
    `);
  }

  private owns(owner: string) {
    return (
      validId(owner, 32) &&
      this.ctx.id.equals(this.env.OWNERS.idFromName(owner))
    );
  }

  private lookup(roomId: string) {
    return this.ctx.storage.sql
      .exec<Slot>("SELECT * FROM slots WHERE roomId=?", roomId)
      .toArray()[0];
  }

  private takeNonce(nonce: string, now: number) {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM requests WHERE at<=?", now - 4 * issuerRequestLife);
    if (sql.exec("SELECT nonce FROM requests WHERE nonce=?", nonce).toArray().length) return false;
    sql.exec("INSERT INTO requests VALUES (?,?)", nonce, now);
    return true;
  }

  async usage(owner: string, roomId: string, slot: string, nonce: string) {
    if (!this.owns(owner)) return null;
    const current = this.lookup(roomId);
    if (current?.state !== "active" || current.slot !== slot || !this.takeNonce(nonce, Date.now())) return null;
    return this.env.ROOMS.getByName(roomId).totals(owner, slot);
  }

  // Only the authenticated issuer reaches this RPC, through a binding or a
  // request signed with its key. No route takes an account identifier.
  reserve(owner: string, roomId: string, roomKey: string, nonce?: string): ReservationResult {
    if (
      !this.owns(owner) ||
      !validId(roomId, 16) ||
      [...ticketKeys(this.env), ...requestKeys(this.env)].includes(roomKey) ||
      !validKey(roomKey) ||
      (nonce !== undefined && !validId(nonce, 16))
    )
      return { status: "invalid" };
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    const most = this.env.MANY_DEVICES === "1" ? many : usual;
    return this.ctx.storage.transactionSync<ReservationResult>(() => {
      sql.exec("DELETE FROM issues WHERE at<=?", now - HOUR);
      if (nonce !== undefined && !this.takeNonce(nonce, now)) return { status: "invalid" };
      sql.exec(
        "DELETE FROM slots WHERE state='reserved' AND issuedAt<=?",
        now - ticketLife,
      );
      if (
        sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM issues").one().n >=
        most.tickets
      )
        return { status: "ticket-limit" };
      const existing = this.lookup(roomId);
      if (
        existing &&
        (existing.state !== "reserved" || existing.roomKey !== roomKey)
      )
        return { status: "conflict" };
      if (
        !existing &&
        sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM slots").one().n >= most.rooms
      )
        return { status: "room-limit" };
      const slot = encode(crypto.getRandomValues(new Uint8Array(16)));
      sql.exec(
        "INSERT INTO slots VALUES (?,?,?,?,?,'reserved') ON CONFLICT(roomId) DO UPDATE SET slot=excluded.slot,issuedAt=excluded.issuedAt",
        roomId,
        owner,
        roomKey,
        slot,
        now,
      );
      sql.exec("INSERT INTO issues VALUES (?)", now);
      return {
        status: "issued",
        reservation: { owner, roomKey, roomId, slot, issuedAt: now },
      };
    });
  }

  activate(r: Reservation) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const current = this.lookup(r.roomId);
      if (
        !this.owns(r.owner) ||
        !current ||
        current.slot !== r.slot ||
        current.issuedAt !== r.issuedAt ||
        current.roomKey !== r.roomKey ||
        Date.now() >= r.issuedAt + ticketLife ||
        current.state === "deleting"
      )
        return "invalid";
      if (current.state === "active") return "active";
      // A lost RPC response is ambiguous. Keep the slot until the room confirms
      // a retry or deletion, even after the original ticket expires.
      const sql = this.ctx.storage.sql;
      sql.exec("UPDATE slots SET state='binding' WHERE slot=?", r.slot);
      const result = await this.env.ROOMS.getByName(r.roomId).bindRoom(r);
      if (result === "unpublished") {
        sql.exec("UPDATE slots SET state='reserved' WHERE slot=? AND state='binding'", r.slot);
        return "paused";
      }
      if (result === "conflict") {
        sql.exec("DELETE FROM slots WHERE slot=?", r.slot);
        return "conflict";
      }
      sql.exec("UPDATE slots SET state='active' WHERE slot=?", r.slot);
      return "created";
    });
  }

  /** `absent`: this owner holds no room by that ID, as after the room expired. */
  remove(owner: string, roomId: string, slot: string) {
    return this.ctx.blockConcurrencyWhile(async (): Promise<"removed" | "absent" | "refused"> => {
      if (!this.owns(owner)) return "refused";
      const current = this.lookup(roomId);
      if (!current) return "absent";
      if (current.slot !== slot) return "refused";
      // A reservation has never reached Room. Cancelling it must not
      // allocate a room or affect another owner who picked the same id.
      if (current.state !== "reserved") {
        this.ctx.storage.sql.exec(
          "UPDATE slots SET state='deleting' WHERE slot=?",
          slot,
        );
        const outcome = await this.env.ROOMS.getByName(roomId).removeIfOwned(
          owner,
          slot,
        );
        if (outcome !== "absent" && outcome !== "removed") return "refused";
      }
      this.ctx.storage.sql.exec("DELETE FROM slots WHERE slot=?", slot);
      return "removed";
    });
  }
}

export default {
  async fetch(request: Request, env: Bindings) {
    const { pathname, search } = new URL(request.url);
    if (
      !search &&
      request.method === "GET" &&
      ["/host", "/stream", "/certificate"].includes(pathname)
    ) {
      if (env.ENABLED !== "1") return new Response(null, { status: 503 });
      try {
        return await routeRequest(request, env, pathname);
      } catch {
        return new Response(null, { status: 503 });
      }
    }
    if (
      !search &&
      request.method === "POST" &&
      (pathname === "/issuer/reserve" || pathname === "/issuer/remove" || pathname === "/issuer/usage") &&
      issuerMounted(env)
    ) {
      if (env.ENABLED !== "1") return new Response(null, { status: 503 });
      try {
        return await issuerRequest(request, env, pathname === "/issuer/reserve" ? "reserve" : pathname === "/issuer/remove" ? "remove" : "usage");
      } catch {
        return new Response(null, { status: 503 });
      }
    }
    if (pathname !== "/register" || search || request.method !== "POST")
      return new Response(null, { status: 404 });
    if (env.ENABLED !== "1") return new Response(null, { status: 503 });
    const r = authenticate(
      request.headers,
      env.ENVIRONMENT,
      ticketKeys(env),
      Date.now(),
    );
    if (!r) return new Response(null, { status: 401 });
    try {
      // Verify the ticket first. Even a previously issued ticket must
      // respect the current operator and budget holds before allocating.
      const policy = await directory(env).policy();
      if (policy.enabled !== true || policy.budgetAvailable !== true)
        return new Response(null, { status: 503 });
      const result = await env.OWNERS.getByName(r.owner).activate(r);
      const status = { invalid: 401, active: 204, conflict: 409, created: 201, paused: 503 }[
        result
      ];
      return new Response(null, { status });
    } catch {
      return new Response(null, { status: 503 });
    }
  },
} satisfies ExportedHandler<Bindings>;
