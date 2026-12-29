import { DurableObject } from "cloudflare:workers";
import { signedUsage } from "./usage";

export interface Account {
  org: string;
  drive: string;
  revision: number;
  limit: number | null;
}
interface Reporting {
  USAGE_KEY?: string;
  USAGE_URL?: string;
}
const period = 300000;
const unlimited = Number.MAX_SAFE_INTEGER;
export type Share = { normal: number; maximum: number; history: number };

// Only the Drive binding may request a share. The whole reservation counts,
// including space not yet written. No timeout can safely give that space away.
export class Organization extends DurableObject<Reporting> {
  constructor(ctx: DurableObjectState, env: Reporting) {
    super(ctx, env);
    ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS shares(drive TEXT PRIMARY KEY, used INTEGER, reserved INTEGER) WITHOUT ROWID",
    );
  }

  async reserve(account: Account, used: number, need: number, edit: boolean, corrected = false): Promise<Share> {
    const storage = this.ctx.storage,
      kv = storage.kv;
    const active = kv.get<Account>("plan");
    if (active && active.org !== account.org) throw Error("Wrong organization");
    const plan = !active || account.revision > active.revision ? account : active;
    const limit = plan.limit ?? unlimited;
    const { normal, maximum, history } = storage.transactionSync(() => {
      if (plan !== active) kv.put("plan", plan);
      const prev = storage.sql.exec("SELECT used,reserved FROM shares WHERE drive=?", account.drive).toArray()[0];
      // One indexed lookup per handoff. Persist the total in the same
      // transaction as the change that consumes or returns a reservation.
      const totals = kv.get<{ reserved: number; count: number }>("totals") ?? { reserved: 0, count: 0 };
      const others = totals.reserved - Number(prev?.reserved ?? 0);
      if (!prev) totals.count++;
      const ordinary = Math.max(0, limit - others);
      const grace = plan.limit === null ? unlimited : Math.max(0, limit + Math.floor(limit / 20) - others);
      const chunk = Math.min(4 * 1024 * 1024, Math.floor(limit / 1000));
      // A refused request cannot hold the remaining space hostage.
      const fits = need <= (edit ? grace : ordinary);
      const wanted = !fits || need === 0 ? used : Math.max(used + chunk, need);
      const normal = Math.min(ordinary, wanted);
      const maximum = Math.max(used, normal, edit && fits ? need : 0);
      storage.sql.exec("INSERT OR REPLACE INTO shares VALUES(?,?,?)", account.drive, used, maximum);
      totals.reserved = others + maximum;
      kv.put("totals", totals);
      if ((prev?.used ?? 0) !== used || corrected) kv.put("dirty", (kv.get<number>("dirty") ?? 0) + 1);
      const history = plan.limit === null ? unlimited : Math.floor(limit / 4 / totals.count);
      return { normal, maximum, history };
    });
    if (kv.get("dirty") && (await storage.getAlarm()) === null) await storage.setAlarm(Date.now() + period);
    return { normal, maximum, history };
  }

  async alarm() {
    return this.report(Date.now());
  }
  protected async report(now: number) {
    const { storage } = this.ctx,
      kv = storage.kv;
    const plan = kv.get<Account>("plan"),
      dirty = kv.get<number>("dirty");
    if (!plan || !dirty) return;
    const next = kv.get<number>("next") ?? 0;
    if (next > now) {
      await storage.setAlarm(next);
      return;
    }
    kv.put("next", now + period);
    await storage.setAlarm(now + period);
    const rows = storage.sql.exec("SELECT drive,used FROM shares ORDER BY drive").toArray();
    try {
      if (
        (await this.publish(JSON.stringify({ org: plan.org, observed: now, drives: rows }))) &&
        dirty === kv.get("dirty")
      ) {
        kv.delete("dirty");
        await storage.deleteAlarm();
      }
    } catch {
      // Retry the latest snapshot at the next five-minute boundary.
    }
  }
  protected async publish(body: string) {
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
    await response.body?.cancel();
    return response.status === 204;
  }
}
