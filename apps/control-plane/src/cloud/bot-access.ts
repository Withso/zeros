import { sql } from "../sql-fragment.js";

// Only a verified, projectless lease admits its signed-in testers without
// staff roles. Membership, ownership, plan and session checks still apply.
export const botStaff = (previewBotHomes = false) =>
  previewBotHomes ? sql`true` : sql`u.staff_role IN ('developer','platform_owner')`;
