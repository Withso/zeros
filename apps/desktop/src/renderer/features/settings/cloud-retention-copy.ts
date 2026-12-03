// Cloud retention (S3) in plain words, in one place: the rule General states once, and the line each archived
// cloud workspace carries. The person gets no email (owner decision, 2026-11-22): this is where they learn it.
import type { CloudWorkspaceRetention } from "../../platform/cloud-workspace-contract";

/** The server's numbers (pinned to its source by test): archived after this many days with no activity... */
export const CLOUD_RETENTION_INACTIVE_DAYS = 30;
/** ...its machine gone within about this many days of the archive (its one 10-day wake, then Boat's 14)... */
export const CLOUD_RETENTION_MACHINE_DAYS = 24;
/** ...and its backup deleted this many days after it. */
export const CLOUD_RETENTION_BACKUP_DAYS = 60;

/** The rule, for General (organization and Personal), shown only where the server runs retention. Every
 * clause is about an archived workspace or about Keep: an open or stopped one loses nothing. */
export const CLOUD_RETENTION_RULE_LABELS: readonly string[] = [`After ${CLOUD_RETENTION_INACTIVE_DAYS} days idle`, "After archiving", "Keep"];
export const CLOUD_RETENTION_RULE: readonly string[] = [
  "Unused cloud workspaces are archived.",
  `Machine removed within about ${CLOUD_RETENTION_MACHINE_DAYS} days; backup removed after ${CLOUD_RETENTION_BACKUP_DAYS} days. `
    + "Until then, unarchiving restores everything. Afterward, rebuild from GitHub; unpushed work is lost.",
  "Keep a workspace from its menu to stop inactivity archiving.",
];

const REASON: Partial<Record<NonNullable<CloudWorkspaceRetention["archiveReason"]>, string>> = {
  inactive: `Inactive for ${CLOUD_RETENTION_INACTIVE_DAYS} days`,
  member_left: "Creator left the organization",
};

const day = (at: string, locale?: string) => new Date(at).toLocaleDateString(locale, { month: "short", day: "numeric", year: "numeric" });

/**
 * An archived cloud workspace's line: why, what unarchiving it brings back, and what goes when. Each part only when
 * the server says it (an older server sends less, and says less). Null for a workspace that is not archived or
 * from a server without retention.
 */
export function cloudArchiveLine(retention: CloudWorkspaceRetention | undefined, archived: boolean, now: number, locale?: string): string | null {
  if (!retention || !archived) return null;
  const parts: string[] = [];
  const reason = retention.archiveReason ? REASON[retention.archiveReason] : undefined;
  if (reason) parts.push(reason);
  if (retention.restores === "all") parts.push("Unarchive restores everything");
  else if (retention.restores === "pushed") parts.push("Rebuild from GitHub; unpushed work is lost");
  const machine = retention.machineExpectedGoneAt;
  if (machine) {
    const date = day(machine.at, locale);
    parts.push(Date.parse(machine.at) <= now
      ? `Machine removed on ${date}`
      : `Machine removal ${machine.estimate ? "around" : "on"} ${date}`);
  }
  // Only while it still has one: a removal date says what that date means.
  if (retention.backupRemovalAt && retention.restores !== "pushed")
    parts.push(`Backup until ${day(retention.backupRemovalAt, locale)}; afterward, rebuild from GitHub; unpushed work is lost`);
  return parts.length ? parts.join(" · ") : null;
}
