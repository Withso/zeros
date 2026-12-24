import { Hono, type MiddlewareHandler } from "hono";
import type pg from "pg";
import { HttpError, type StaffRole } from "../authz.js";
import { withSystemTx, type Tx } from "../db.js";
import { PAUSED, remoteAccessPaused } from "./pause.js";

/** The roles that may connect computers for now: a desktop's (electron/remote-hosts/entitlement.ts) are the same. */
const ROLES = ["developer", "platform_owner"] as const satisfies readonly StaffRole[];
export const mayConnect = (role: StaffRole | null | undefined): boolean => ROLES.some(allowed => allowed === role);
/** The same of `u`, a row of users. */
export const MAY_CONNECT = (u: string) => `coalesce(${u}.staff_role IN (${ROLES.map(role => `'${role}'`).join(",")}),false)`;
/** The same of the person whose id is `id`. */
export const PERSON_MAY_CONNECT = (id: string) => `EXISTS (SELECT 1 FROM users staff WHERE staff.id=${id} AND ${MAY_CONNECT("staff")})`;

const notAvailable = { code: "remote_machines_not_available", message: "Your account can't connect computers yet." };
/** `reading`: also while connections are paused. */
export const requireMayConnect = async (tx: Tx, userId: string | undefined, reading = false): Promise<void> => {
  const { rows: [row] } = await tx.query<{ allowed: boolean; paused: boolean }>(`SELECT ${PERSON_MAY_CONNECT("$1")} AS allowed, ${PAUSED} AS paused`, [userId]);
  if (!row!.allowed) throw new HttpError(403, notAvailable.code, notAvailable.message);
  if (row!.paused && !reading) throw remoteAccessPaused();
};

/**
 * Every route of `app` asks for the role first, but those in `ending`, which only take something away: whoever lost the
 * role can still do that, and so can everybody while connections are paused. Then only reading stays open beside it. A
 * route that is added later asks too. The role is read each time: a sign-in's verdict may be
 * cached, and a machine's pass names none.
 */
export function staffOnly(pool: pg.Pool, app: Hono, ending: readonly string[]): Hono {
  const guarded = new Hono(), left = new Set(ending);
  const ask: MiddlewareHandler = async (c, next) => {
    try { await withSystemTx(pool, tx => requireMayConnect(tx, c.get("user")?.id, c.req.method === "GET"), { consistentRead: true }); }
    catch (error) {
      if (error instanceof HttpError) return c.json({ error: { code: error.code, message: error.message } }, error.status, { "Cache-Control": "no-store" });
      throw error;
    }
    await next();
  };
  const routes = new Set(app.routes.filter(route => route.method !== "ALL").map(route => `${route.method} ${route.path}`));
  for (const route of routes) {
    if (left.delete(route)) continue;
    const [method, path] = route.split(" ") as [string, string];
    guarded.on(method, path, ask);
  }
  if (left.size) throw new Error(`No such route: ${[...left].join(", ")}`);
  return guarded.route("/", app);
}
