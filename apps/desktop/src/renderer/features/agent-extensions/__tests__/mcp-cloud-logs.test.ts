import { describe, expect, it } from "vitest";

import { cloudLogPlaces } from "../customize/mcp-cloud-logs";

const row = (path: string, extra: Record<string, unknown> = {}) => ({
  path, placement: "cloud" as const, organizationId: "org", archivedAt: null, title: null, branch: `branch-${path.slice(-1)}`, ...extra,
});

describe("where a Zeros server's cloud logs can be read (U11)", () => {
  it("lists the organization's connected cloud workspaces that keep logs, by name", () => {
    const rows = [
      row("cloud://org/a", { title: "atlanta" }),
      row("cloud://org/b"),
      // Asleep or an older worker: not readable, and never woken for logs.
      row("cloud://org/c"),
      row("cloud://org/d", { archivedAt: 1 }),
      row("cloud://other/e", { organizationId: "other" }),
      row("/Users/me/app", { placement: "local" }),
    ];
    const readable = (key: string) => key !== "cloud://org/c";
    expect(cloudLogPlaces(rows, "org", readable)).toEqual([
      { key: "cloud://org/a", label: "atlanta" },
      { key: "cloud://org/b", label: "branch-b" },
    ]);
    expect(cloudLogPlaces(rows, null, readable)).toEqual([]);
  });
});
