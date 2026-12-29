import { DurableObject } from "cloudflare:workers";
import type { Room } from "./index";
import { signedUsage } from "./usage";

export interface Account {
  org: string;
  drive: string;
  revision: number;
  limit: number | null;
}
interface Reporting {
  ROOMS: DurableObjectNamespace<Room>;
  USAGE_KEY?: string;
  USAGE_URL?: string;
}
const period = 300000;
const unlimited = Number.MAX_SAFE_INTEGER;
export type Share = { normal: number; maximum: number; available?: { ordinary: number; grace: number } };

// Only the Drive binding may request a share. The whole reservation counts,
// including space not yet written. No timeout can safely give that space away.
export class Organization extends DurableObject<Reporting> {
  constructor(ctx: DurableObjectState, env: Reporting) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS shares(drive TEXT PRIMARY KEY, used INTEGER, reserved INTEGER,history INTEGER NOT NULL DEFAULT 0,changed INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID",
    );
  }

  // The bounded sweep has already counted surviving version groups. Allocate
  // unused space from small histories before trimming the biggest ones.
  historyBudget(drive: string, bytes: number) {
    const { sql, kv } = this.ctx.storage;
    const limit = kv.get<Account>("plan")?.limit;
    if (limit == null) return unlimited;
    sql.exec("UPDATE shares SET history=? WHERE drive=? AND history<>?", bytes, drive, bytes);
    let left = Math.floor(limit / 4);
    const sizes = sql
      .exec<{ history: number }>("SELECT history FROM shares WHERE history>0 ORDER BY history")
      .toArray();
    let count = sizes.length;
    for (const { history } of sizes) {
      if (history * count > left) return Math.floor(left / count);
      left -= history;
      count--;
    }
    return Math.floor(limit / 4);
  }

  empty(drive: string) {
    const { storage } = this.ctx;
    storage.transactionSync(() => {
      const row = storage.sql
        .exec<{ reserved: number }>("DELETE FROM shares WHERE drive=? RETURNING reserved", drive)
        .toArray()[0];
      if (row) storage.kv.put("reserved", (storage.kv.get<number>("reserved") ?? 0) - row.reserved);
      storage.kv.put("fence:" + drive, Number.MAX_SAFE_INTEGER);
    });
  }
  async transition(account: Account, revision: number, binned: boolean, used: number) {
    const { kv } = this.ctx.storage;
    const key = "fence:" + account.drive;
    if ((kv.get<number>(key) ?? 0) >= revision) return true;
    const result = await this.reserve(account, binned ? 0 : used, 0, false, true, { revision, binned });
    return binned || result.normal >= used;
  }

  async reserve(
    account: Account,
    used: number,
    need: number,
    edit: boolean,
    corrected = false,
    transition?: { revision: number; binned: boolean },
    held = 0,
  ): Promise<Share> {
    const storage = this.ctx.storage,
      kv = storage.kv;
    if (kv.get("fence:" + account.drive) === Number.MAX_SAFE_INTEGER) throw Error("Drive closed");
    const active = kv.get<Account>("plan");
    if (active && active.org !== account.org) throw Error("Wrong organization");
    const plan = !active || account.revision > active.revision ? account : active;
    const resumed = plan !== active && kv.get("gone") === true;
    const limit = plan.limit ?? unlimited;
    const result = storage.transactionSync(() => {
      const prev = storage.sql
        .exec<{ used: number; reserved: number }>("SELECT used,reserved FROM shares WHERE drive=?", account.drive)
        .toArray()[0];
      const reserved = kv.get<number>("reserved") ?? 0;
      const others = reserved - (prev?.reserved ?? 0);
      const ordinary = Math.max(0, limit - others);
      const grace = plan.limit === null ? unlimited : Math.max(0, limit + Math.floor(limit / 20) - others);
      const available = edit ? grace : ordinary;
      if (plan !== active) kv.put("plan", plan);
      if (resumed) {
        kv.delete("gone");
        kv.put("full", Date.now() + period);
      }
      if (need > available || (transition && !transition.binned && used > ordinary)) {
        return { normal: 0, maximum: 0, available: { ordinary, grace } };
      }
      if (transition) kv.put("fence:" + account.drive, transition.revision);
      const chunk = Math.min(4 * 1024 * 1024, Math.floor(limit / 1000));
      const normal = Math.min(ordinary, need === 0 ? used + held : Math.max(used + chunk, need));
      const maximum = Math.max(used + held, normal, need);
      const dirty = (prev?.used ?? 0) !== used || corrected;
      const changed = dirty ? (kv.get<number>("generation") ?? 0) + 1 : 0;
      if (!prev || dirty || prev.reserved !== maximum || transition) {
        storage.sql.exec(
          `INSERT INTO shares(drive,used,reserved,changed) VALUES(?,?,?,?)
          ON CONFLICT(drive) DO UPDATE SET used=excluded.used,reserved=excluded.reserved,
          changed=max(shares.changed,excluded.changed),history=CASE WHEN ? THEN 0 ELSE history END`,
          account.drive,
          used,
          maximum,
          changed,
          Number(!!transition?.binned),
        );
      }
      if (others + maximum !== reserved) kv.put("reserved", others + maximum);
      if (dirty) kv.put("generation", changed);
      return { normal, maximum };
    });
    if (resumed || result.available === undefined) await this.schedule(Date.now());
    return result;
  }
  async alarm() {
    return this.report(Date.now());
  }
  private async schedule(now: number) {
    const { storage } = this.ctx,
      kv = storage.kv;
    if (kv.get("gone")) return;
    const dirty = (kv.get<number>("generation") ?? 0) > (kv.get<number>("sent") ?? 0);
    const full = kv.get<number>("full");
    if (!dirty && !full) return;
    const at = Math.max(kv.get<number>("next") ?? 0, dirty ? Math.min(full ?? Infinity, now + period) : full!);
    const current = await storage.getAlarm();
    if (current === null || current > at) await storage.setAlarm(at);
  }
  protected async report(now: number) {
    const { storage } = this.ctx,
      { kv, sql } = storage;
    const plan = kv.get<Account>("plan");
    if (!plan || kv.get("gone")) return;
    const next = kv.get<number>("next") ?? 0;
    if (next > now) {
      await storage.setAlarm(next);
      return;
    }
    // A later change, including one made during fetch, must survive this ack.
    const through = kv.get<number>("generation") ?? 0;
    const full = (kv.get<number>("full") ?? 0) <= now;
    const after = full ? -1 : (kv.get<number>("sent") ?? 0);
    if (through <= after) {
      await this.schedule(now);
      return;
    }
    const rows = sql
      .exec<{ drive: string; used: number }>("SELECT drive,used FROM shares WHERE changed>? ORDER BY drive", after)
      .toArray();
    if (!rows.length) {
      kv.delete("full");
      kv.put("sent", through);
      return;
    }
    const delay = kv.get<number>("delay") ?? period;
    kv.put("next", now + delay);
    kv.put("delay", Math.min(3600000, delay * 2));
    await storage.setAlarm(now + delay);
    try {
      const answer = await this.publish(JSON.stringify({ org: plan.org, observed: now, drives: rows }));
      if (!answer) return;
      if (answer === "gone") {
        kv.delete("delay");
        kv.put("next", now + period);
        // A newer ticket can arrive while the old report is in flight.
        if (kv.get<Account>("plan")!.revision > plan.revision) {
          kv.put("full", now + period);
          await storage.setAlarm(now + period);
        } else {
          kv.put("gone", true);
          await storage.deleteAlarm();
        }
        return;
      }
      if (Array.isArray(answer)) {
        const sent = new Set(rows.map((r) => r.drive));
        for (const drive of answer) {
          if (!sent.has(drive)) continue;
          // Invalidate a cached ceiling before reassigning the reservation.
          await this.env.ROOMS.getByName(drive).forget(plan.org);
          storage.transactionSync(() => {
            const row = sql
              .exec<{
                reserved: number;
              }>("DELETE FROM shares WHERE drive=? AND changed<=? RETURNING reserved", drive, through)
              .toArray()[0];
            if (row) kv.put("reserved", (kv.get<number>("reserved") ?? 0) - row.reserved);
          });
        }
      }
      kv.put("sent", through);
      if (full) kv.put("full", now + 86400000);
      kv.delete("delay");
      kv.put("next", now + period);
      await storage.setAlarm((kv.get<number>("generation") ?? 0) > through ? now + period : kv.get<number>("full")!);
    } catch {
      // The next attempt was scheduled before sending, including on a lost response.
    }
  }
  protected async publish(body: string): Promise<boolean | string[] | "gone"> {
    const { USAGE_KEY, USAGE_URL } = this.env;
    if (!USAGE_KEY || !USAGE_URL) return false;
    const proof = await signedUsage(USAGE_KEY, body);
    const response = await fetch(USAGE_URL, {
      method: "POST",
      headers: { "X-Drive-Proof": proof },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (response.status === 200) {
      const { unknown } = await response.json<{ unknown: unknown }>();
      return Array.isArray(unknown) && unknown.every((id) => typeof id === "string") ? unknown : false;
    }
    await response.body?.cancel();
    if (response.status === 410) return "gone";
    return response.status === 204;
  }
}
