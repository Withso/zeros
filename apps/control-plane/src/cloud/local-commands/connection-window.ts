const open = (c: string, registration: string) => `${c}.disconnected_at IS NULL AND ${c}.registration_id=${registration}`;
const commandWindow = (c: string) => `${c}.is_latest_sender OR greatest(${c}.connected_at,${c}.last_used_at)>clock_timestamp()-interval '12 hours'`;
/** A check-in by this connection's registration since it connected, within `window`. */
const checkedIn = (c: string, window: string) => `EXISTS (SELECT 1 FROM cloud_v2_sync_check_ins k WHERE k.workspace_id=${c}.workspace_id
  AND k.user_id=${c}.user_id AND k.device_id=${c}.device_id AND k.registration_id=${c}.registration_id
  AND k.checked_at>=${c}.connected_at AND k.checked_at>clock_timestamp()-interval '${window}')`;

/** Command targeting, presence and local command fences: a connection lasts 12 hours from its last use, or while its
 * device sent the workspace's latest app message. `c` aliases cloud_v2_connected_macs. */
export const commandLinkLive = (c: string, registration: string) => `(${open(c, registration)} AND (${commandWindow(c)}))`;

/** Sync, and the sync grants, contexts and repository reads that depend on it: the command window, or a sync check-in
 * within 7 days, the device idle window. Only a sync grant on a live link checks in, so an ended link stays ended;
 * Disconnect, a new registration, revocation and lost access end it at once. */
export const syncLinkLive = (c: string, registration: string) =>
  `(${open(c, registration)} AND (${commandWindow(c)} OR ${checkedIn(c, "7 days")}))`;

/** Sync grants renew every 30 seconds to 8 minutes; one check-in a minute is enough. */
export const syncCheckInDue = (c: string) => `NOT ${checkedIn(c, "1 minute")}`;
