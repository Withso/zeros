import type { Tx } from "../../db.js";
import { PAUSED } from "../../remote-hosts/pause.js";
import { PERSON_MAY_CONNECT } from "../../remote-hosts/staff.js";

/** Nobody ended the sign-in `s`, and its last token was valid less than 90 days ago: its machine may renew by its key. */
export const MACHINE_SIGN_IN_RENEWABLE = (s: string) => `(${s}.status='active' AND ${s}.revoked_at IS NULL AND isfinite(${s}.last_token_expires_at)
  AND ${s}.last_token_expires_at>clock_timestamp()-interval '90 days')`;
/** The sign-in `s` of the registration `d` still counts: it is live, or it ran out and the paired machine of `d` holds a
 * pass. A machine learns that its sign-in ran out only from a refused call, so it has two minutes to get its first pass;
 * a command it runs meanwhile isn't cancelled. A machine's counts only while its person may connect computers and nobody paused that. */
export const deviceSignInLive = (s: string, d: string) => `(${s}.status='active' AND ${s}.revoked_at IS NULL
  AND (${d}.machine_ref IS NULL OR ${PERSON_MAY_CONNECT(`${d}.user_id`)} AND NOT ${PAUSED})
  AND (${s}.provider_session_expires_at IS NULL OR ${s}.provider_session_expires_at>clock_timestamp()
    OR (${d}.machine_ref IS NOT NULL AND ${MACHINE_SIGN_IN_RENEWABLE(s)}
      AND (${s}.provider_session_expires_at>clock_timestamp()-interval '2 minutes' OR EXISTS (SELECT 1 FROM cloud_v2_machine_passes pass
        WHERE pass.user_id=${d}.user_id AND pass.machine_id=${d}.machine_ref AND pass.provider_session_id=${d}.provider_session_id
          AND pass.expires_at>clock_timestamp())))))`;

export type MachineSignIn = { user_id: string; email: string; display_name: string | null; auth_revision: string; subject: string; renewable_until: Date };
/** The person of a machine `m`, while nobody ended the machine, its sign-in or the account. More conditions may follow. */
export const MACHINE_SIGN_IN = `SELECT u.id AS user_id,u.email,u.display_name,u.auth_revision,s.provider_sub AS subject,
    s.last_token_expires_at+interval '90 days' AS renewable_until
  FROM cloud_v2_device_machines m
  JOIN auth_sessions s ON s.provider='workos' AND s.provider_session_id=m.provider_session_id AND s.user_id=m.user_id
  JOIN users u ON u.id=m.user_id AND u.auth_status='active' AND u.deleted_at IS NULL
  JOIN user_identities i ON i.user_id=u.id AND i.provider='workos' AND i.provider_sub=s.provider_sub AND i.status='active'
  WHERE m.revoked_at IS NULL AND ${MACHINE_SIGN_IN_RENEWABLE("s")}`;

export type PassRow = MachineSignIn & { machine_id: string; provider_session_id: string; expires_at: Date };
/** Each use of a pass reads all of it again, in the transaction it is used in. */
export async function livePass(tx: Tx, sha256: Buffer): Promise<PassRow | undefined> {
  return (await tx.query<PassRow>(`SELECT p.machine_id,p.provider_session_id,p.expires_at,person.* FROM cloud_v2_machine_passes p
    CROSS JOIN LATERAL (${MACHINE_SIGN_IN} AND m.user_id=p.user_id AND m.id=p.machine_id AND m.provider_session_id=p.provider_session_id) person
    WHERE p.pass_sha256=$1 AND p.expires_at>clock_timestamp()`, [sha256])).rows[0];
}
