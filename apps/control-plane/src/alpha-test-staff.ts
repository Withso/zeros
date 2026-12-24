import type pg from "pg";
import type { StaffRole } from "./authz.js";
import { withSystemTx } from "./db.js";
import { manageStaffRole, validateStaffRoleRequest } from "./manage-staff.js";

/** Two test accounts get the staff role in Alpha for one trial, and lose it afterwards. Nobody else, and no other role. */
export const ALPHA_TEST_STAFF = [
  { id: "2198fe30-beda-4b78-a2e8-a20ba4d78748", email: "user-7@zeros.build" },
  { id: "3c4aa8f5-8dae-4f1c-b08f-7b271ab3e560", email: "user-8@zeros.build" },
] as const;
const REASONS = {
  give: "Two test accounts try connected computers in Alpha, approved by the platform owner",
  take: "The trial of connected computers in Alpha with two test accounts has ended",
} as const;
export type AlphaTestStaffChange = keyof typeof REASONS;
export type AlphaTestStaffResult = { email: string; before: StaffRole | null; now: StaffRole | null }[];
export class AlphaTestStaffError extends Error {}

const read = async (pool: pg.Pool) => {
  const { rows } = await withSystemTx(pool, tx => tx.query<{ id: string; email: string; staff_role: StaffRole | null }>(
    "SELECT id, email, staff_role FROM users WHERE id = ANY($1::uuid[])", [ALPHA_TEST_STAFF.map(account => account.id)]));
  return ALPHA_TEST_STAFF.map(({ id, email }) => {
    const row = rows.find(user => user.id === id && user.email.toLowerCase() === email);
    if (!row) throw new AlphaTestStaffError("A test account is missing or has another address");
    return row.staff_role;
  });
};

/** Without `apply` it changes nothing. The roles it returns as `now` are read back after the change. */
export async function changeAlphaTestStaff(pool: pg.Pool, databaseUrl: string, change: AlphaTestStaffChange, apply: boolean): Promise<AlphaTestStaffResult> {
  const nextRole = change === "give" ? "developer" : null, before = await read(pool);
  if (before.some(role => role !== null && role !== "developer")) throw new AlphaTestStaffError("A test account has a role this never gives");
  // The record names who answers for it: Alpha's one platform owner.
  const { rows: owners } = await withSystemTx(pool, tx => tx.query<{ id: string }>("SELECT id FROM users WHERE staff_role = 'platform_owner' AND auth_status = 'active'"));
  if (owners.length !== 1) throw new AlphaTestStaffError("Alpha has not exactly one active platform owner");
  for (const { id, email } of ALPHA_TEST_STAFF) {
    const request = { databaseUrl, channel: "alpha", execute: false, subjectUserId: id, expectedEmail: email, actorUserId: owners[0]!.id,
      nextRole: nextRole ?? "none", reason: REASONS[change] };
    const plan = await manageStaffRole(pool, validateStaffRoleRequest(request));
    if (apply && plan.state === "planned") await manageStaffRole(pool, validateStaffRoleRequest({ ...request, execute: true, approval: plan.approval! }));
  }
  const now = await read(pool);
  if (apply && now.some(role => role !== nextRole)) throw new AlphaTestStaffError("A role is not as asked after the change");
  return ALPHA_TEST_STAFF.map(({ email }, index) => ({ email, before: before[index]!, now: now[index]! }));
}
