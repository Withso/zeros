import { Hono, type MiddlewareHandler } from "hono";
import type pg from "pg";
import { HttpError, type StaffRole } from "../authz.js";
import { withSystemTx, type Tx } from "../db.js";

/** The roles that may connect computers for now: a desktop's (electron/remote-hosts/entitlement.ts) are the same. */
const ROLES = ["developer", "platform_owner"] as const satisfies readonly StaffRole[];
export const mayConnect = (role: StaffRole | null | undefined): boolean => ROLES.some(allowed => allowed === role);
/** The same of `u`, a row of users. */
export const MAY_CONNECT = (u: string) => `coalesce(${u}.staff_role IN (${ROLES.map(role => `'${role}'`).join(",")}),false)`;
/** The same of the person whose id is `id`. */
export const PERSON_MAY_CONNECT = (id: string) => `EXISTS (SELECT 1 FROM users staff WHERE staff.id=${id} AND ${MAY_CONNECT("staff")})`;

const notAvailable = { code: "remote_machines_not_available", message: "Your account can't connect computers yet." };
export const requireMayConnect = async (tx: Tx, userId: string): Promise<void> => {
  if (!(await tx.query(`SELECT 1 WHERE ${PERSON_MAY_CONNECT("$1")}`, [userId])).rowCount) throw new HttpError(403, notAvailable.code, notAvailable.message);
};

/**
 * Every route of `app` asks for the role first, but those in `ending`, which only take something away: whoever lost the
 * role can still do that. A route that is added later asks too. The role is read each time: a sign-in's verdict may be
 * cached, and a machine's pass names none.
 */
export function staffOnly(pool: pg.Pool, app: Hono, ending: readonly string[]): Hono {
  const guarded = new Hono(), left = new Set(ending);
  const ask: MiddlewareHandler = async (c, next) => {
    const allowed = await withSystemTx(pool, async tx => !!(await tx.query(`SELECT 1 WHERE ${PERSON_MAY_CONNECT("$1")}`, [c.get("user")?.id])).rowCount, { consistentRead: true });
    if (!allowed) return c.json({ error: notAvailable }, 403, { "Cache-Control": "no-store" });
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
