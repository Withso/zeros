import { CLOUD_V2_LIVE_ACCESS } from "../workspace-access.js";

/** A paired machine's workspace link `ml` (cloud_v2_machine_links) for commands: open, and connected or used within 12
 * hours, the same window a Mac's command link has (connection-window.ts). A machine never sends app messages, so there
 * is no latest-sender exemption. */
export const machineLinkLive = (ml: string) =>
  `(${ml}.disconnected_at IS NULL AND greatest(${ml}.connected_at,${ml}.last_used_at)>clock_timestamp()-interval '12 hours')`;

/** Presence for a paired machine's command registration `d` (devices.ts presenceSql): a live link of the same person
 * and machine, unrevoked, in a workspace the person can still reach through a live organization membership. A Mac's
 * registration (machine_ref NULL) never matches, and another person's link never counts. The EXISTS reads
 * cloud_v2_machine_links_machine (user_id, machine_id WHERE disconnected_at IS NULL). */
export const machinePresenceSql = `(d.machine_ref IS NOT NULL AND EXISTS (SELECT 1 FROM cloud_v2_machine_links ml
  JOIN cloud_v2_device_machines mm ON mm.user_id=ml.user_id AND mm.id=ml.machine_id
  JOIN cloud_v2_workspaces w ON w.id=ml.workspace_id
  WHERE ml.user_id=d.user_id AND ml.machine_id=d.machine_ref AND mm.revoked_at IS NULL AND mm.provider_session_id=d.provider_session_id
    AND ${machineLinkLive("ml")} AND w.state NOT IN ('deleting','deleted') AND ${CLOUD_V2_LIVE_ACCESS}
    AND EXISTS (SELECT 1 FROM organization_members m WHERE m.org_id=w.org_id AND m.user_id=d.user_id)))`;
