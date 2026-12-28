import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ArchiveLineText } from "../../dashboard/archive-line";
import { CLOUD_RETENTION_BACKUP_DAYS, CLOUD_RETENTION_INACTIVE_DAYS, CLOUD_RETENTION_RULE, CLOUD_RETENTION_RULE_LABELS, cloudArchiveLine } from "../cloud-retention-copy";

const server = (file: string) => readFileSync(fileURLToPath(new URL(`../../../../../../control-plane/src/cloud/${file}`, import.meta.url)), "utf8");
const NOW = Date.parse("2026-11-22T12:00:00.000Z");
const later = (days: number) => new Date(NOW + days * 86_400_000).toISOString();

describe("retention's rule on General", () => {
  it("uses the server's own numbers", () => {
    expect(server("lifecycle.ts")).toContain(`CLOUD_V2_INACTIVE_ARCHIVE_MS = ${CLOUD_RETENTION_INACTIVE_DAYS} * 24 * 60 * 60_000`);
    expect(server("store.ts")).toContain(`CLOUD_V2_BACKUP_REMOVAL_DAYS = ${CLOUD_RETENTION_BACKUP_DAYS};`);
    const rule = [...CLOUD_RETENTION_RULE_LABELS, ...CLOUD_RETENTION_RULE].join(" ");
    for (const days of [CLOUD_RETENTION_INACTIVE_DAYS, CLOUD_RETENTION_BACKUP_DAYS]) expect(rule).toContain(` ${days} days`);
  });

  it("names no day on which an archived workspace's machine goes: only its own line has that date", () => {
    const rule = CLOUD_RETENTION_RULE.join(" ");
    expect(rule).not.toMatch(/machine/i);
    expect(rule.match(/\d+(?= days)/g)).toEqual([String(CLOUD_RETENTION_BACKUP_DAYS)]);
    expect(CLOUD_RETENTION_RULE[1]).toBe("For 60 days, unarchiving restores everything. Afterward, rebuild from GitHub; unpushed work is lost.");
  });

  it("never says a machine or backup goes from a workspace that is not archived", () => {
    const rows = CLOUD_RETENTION_RULE.map((hint, index) => `${CLOUD_RETENTION_RULE_LABELS[index]}: ${hint}`);
    for (const sentence of rows.join(" ").split(/(?<=\.) /)) {
      if (/machine|backup/i.test(sentence)) expect(sentence, sentence).toMatch(/archiv(?:ed|ing)|backup|Afterward/i);
    }
    expect(rows.join(" ")).not.toMatch(/after it stops|stopped workspace/i);
    expect(rows[1]).toMatch(/^After archiving:/);
    expect(rows[1]).toContain("unpushed work is lost");
  });
});

describe("an archived cloud workspace's line", () => {
  it("says why for automatic archives, and what unarchiving brings back", () => {
    expect(cloudArchiveLine({ keep: false, archiveReason: "inactive", restores: "all" }, true, NOW, "en-US"))
      .toBe("Inactive for 30 days · Unarchive restores everything");
    expect(cloudArchiveLine({ keep: false, archiveReason: "member_left", restores: "pushed" }, true, NOW, "en-US"))
      .toBe("Creator left the organization · Rebuild from GitHub; unpushed work is lost");
    expect(cloudArchiveLine({ keep: false, archiveReason: "manual" }, true, NOW, "en-US")).toBeNull();
    expect(cloudArchiveLine({ keep: false, archiveReason: "manual", restores: "all" }, true, NOW, "en-US"))
      .toBe("Unarchive restores everything");
  });

  it("gives the machine's and the backup's dates in plain words, and what the backup date means", () => {
    const line = cloudArchiveLine({ keep: false, archiveReason: "inactive", restores: "all", machineExpectedGoneAt: { at: later(14), estimate: true },
      backupRemovalAt: later(60) }, true, NOW, "en-US")!;
    expect(line).toContain("Machine removal around Dec 6, 2026");
    expect(line).toContain("Backup until Jan 21, 2027; afterward, rebuild from GitHub; unpushed work is lost");
    expect(cloudArchiveLine({ keep: false, machineExpectedGoneAt: { at: later(-1), estimate: false } }, true, NOW, "en-US")).toBe("Machine removed on Nov 21, 2026");
    expect(cloudArchiveLine({ keep: false, machineExpectedGoneAt: { at: later(3), estimate: false } }, true, NOW, "en-US")).toBe("Machine removal on Nov 25, 2026");
  });

  it("after the backup is gone says it rebuilds from GitHub, and shows no backup date", () => {
    expect(cloudArchiveLine({ keep: false, archiveReason: "inactive", restores: "pushed", backupRemovalAt: later(1) }, true, NOW, "en-US"))
      .toBe("Inactive for 30 days · Rebuild from GitHub; unpushed work is lost");
  });

  it("says nothing without retention, for a workspace that is not archived, or with nothing to say", () => {
    expect(cloudArchiveLine(undefined, true, NOW)).toBeNull();
    expect(cloudArchiveLine({ keep: true }, false, NOW)).toBeNull();
    expect(cloudArchiveLine({ keep: false }, true, NOW)).toBeNull();
  });
});

describe("the archived line on a card", () => {
  it("keeps the full restore and expiry details visible instead of hiding them in a tooltip", () => {
    const line = cloudArchiveLine({ keep: false, archiveReason: "inactive", restores: "all", machineExpectedGoneAt: { at: later(14), estimate: true },
      backupRemovalAt: later(60) }, true, NOW, "en-US")!;
    const html = renderToStaticMarkup(createElement(ArchiveLineText, { line, className: "" }));
    expect(html).toContain('data-archive-line=""');
    expect(html).toContain(line);
    expect(html).not.toContain("title=");
  });
});
