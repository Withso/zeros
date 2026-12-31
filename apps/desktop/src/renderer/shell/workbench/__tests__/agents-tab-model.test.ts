import { describe, expect, it } from "vitest";
import { agentsChildCloudAsleep, agentsChildCloudError, agentsGroupOf, agentsParentRoots, agentsRowPlace, agentsRowSignal, agentsRowStatus, groupAgentsRows } from "../tabs/agents-tab-model";

describe("Agents tab groups", () => {
  it("follows the sidebar's Needs you, Working, Idle and Archived", () => {
    expect(agentsRowStatus({ status: "idle", unread: "failed" })).toEqual({ label: "Failed", tone: "failed" });
    expect(agentsGroupOf({ status: "input", unread: false })).toBe("needs-you");
    expect(agentsGroupOf({ status: "plan", unread: false })).toBe("needs-you");
    expect(agentsGroupOf({ status: "idle", unread: false, setupFailed: true })).toBe("needs-you");
    expect(agentsGroupOf({ status: "idle", unread: false, cloudError: true })).toBe("needs-you");
    expect(agentsGroupOf({ status: "running", unread: true })).toBe("working");
    expect(agentsGroupOf({ status: "idle", unread: true })).toBe("needs-you");
    expect(agentsGroupOf({ status: "idle", unread: false })).toBe("idle");
    expect(agentsGroupOf({ status: "input", unread: true, archived: true })).toBe("archived");
  });

  it("does not group a child whose cloud workspace stopped under Working", () => {
    expect(agentsGroupOf({ status: "running", unread: false, cloudAsleep: true })).toBe("idle");
    expect(agentsGroupOf({ status: "running", unread: true, cloudAsleep: true })).toBe("needs-you");
    expect(agentsRowStatus({ status: "running", unread: false, cloudStatus: "stopped", cloudAsleep: true }))
      .toEqual({ label: "Asleep", tone: "muted" });
    // A wake or a send this Mac holds is work starting (agentsChildCloudAsleep is false then).
    expect(agentsGroupOf({ status: "running", unread: false, cloudStatus: "stopped" })).toBe("working");
    expect(agentsRowStatus({ status: "running", unread: false, cloudStatus: "stopped" })).toEqual({ label: "Working", tone: "working" });
  });

  // The signal the tab groups by (signalOf) carries the child's own machine state, not only its row label.
  it("groups a running child in its own stopped cloud workspace as its row reads, unless this Mac is sending", () => {
    const place = { separate: true, cloud: true, project: null };
    const chat = { id: "child", folder: "cloud://o/w2" };
    const input = { place, status: "running" as const, unread: false, setupFailed: false, errorFolders: new Set<string>(),
      asleepFolders: new Set(["cloud://o/w2"]), sending: false };
    const asleep = agentsRowSignal(chat, input);
    expect(asleep).toMatchObject({ cloudAsleep: true, cloudError: false });
    expect(agentsGroupOf(asleep)).toBe("idle");
    expect(agentsGroupOf(agentsRowSignal(chat, { ...input, sending: true }))).toBe("working");
    expect(agentsGroupOf(agentsRowSignal(chat, { ...input, asleepFolders: new Set() }))).toBe("working");
    expect(agentsChildCloudAsleep({ separate: false, cloud: false, project: null }, "cloud://o/w2", input.asleepFolders, false)).toBe(false);
    expect(agentsChildCloudAsleep({ separate: true, cloud: false, project: null }, "cloud://o/w2", input.asleepFolders, false)).toBe(false);
  });

  it("keeps the sidebar's status words and tones", () => {
    expect(agentsRowStatus({ status: "input", unread: false })).toEqual({ label: "Needs input", tone: "attention" });
    expect(agentsRowStatus({ status: "plan", unread: false })).toEqual({ label: "Plan ready", tone: "attention" });
    expect(agentsRowStatus({ status: "running", unread: false })).toEqual({ label: "Working", tone: "working" });
    expect(agentsRowStatus({ status: "idle", unread: true })).toEqual({ label: "Done", tone: "done" });
    expect(agentsRowStatus({ status: "idle", unread: false, setupFailed: true })).toEqual({ label: "Setup failed", tone: "failed" });
    expect(agentsRowStatus({ status: "idle", unread: false })).toBeNull();
    expect(agentsRowStatus({ status: "running", unread: false, archived: true })).toBeNull();
  });

  it("orders groups and leaves empty ones out", () => {
    const rows = [{ id: "a", group: "idle" as const }, { id: "b", group: "needs-you" as const }, { id: "c", group: "archived" as const }];
    expect(groupAgentsRows(rows).map((g) => [g.id, g.rows.map((r) => r.id)])).toEqual([
      ["needs-you", ["b"]], ["idle", ["a"]], ["archived", ["c"]],
    ]);
  });
});

describe("where a child runs", () => {
  const project = { id: "p1", name: "zeros" };
  const current = { id: "w1", project };

  it("says nothing for a child in this workspace", () => {
    expect(agentsRowPlace({ folder: "/ws/a" }, { folder: "/ws/a", current, child: current, cloud: false }))
      .toEqual({ separate: false, cloud: false, project: null });
  });

  it("marks a child workspace by its placement, without its name", () => {
    expect(agentsRowPlace({ folder: "cloud://o/w2" }, { folder: "/ws/a", current, child: { id: "w2", project }, cloud: true }))
      .toEqual({ separate: true, cloud: true, project: null });
  });

  it("names another project", () => {
    expect(agentsRowPlace({ folder: "/docs" }, { folder: "/ws/a", current, child: { id: "w3", project: { id: "p2", name: "zeros-docs" } }, cloud: false }))
      .toEqual({ separate: true, cloud: false, project: "zeros-docs" });
  });

  it("falls back to the folder when a workspace is unknown", () => {
    expect(agentsRowPlace({ folder: "/other" }, { folder: "/ws/a", current: null, child: null, cloud: false }).separate).toBe(true);
    expect(agentsRowPlace({ folder: "/ws/a" }, { folder: "/ws/a", current: null, child: null, cloud: false }).separate).toBe(false);
  });
});

describe("a child's cloud error", () => {
  const errors = new Set(["cloud://o/w2"]);

  it("needs you even before the live workspace list has the child", () => {
    // No workspace record: the place comes from the folder alone, as the row's label does.
    const place = agentsRowPlace({ folder: "cloud://o/w2" }, { folder: "/ws/a", current: null, child: null, cloud: true });
    const cloudError = agentsChildCloudError(place, "cloud://o/w2", errors);
    expect(cloudError).toBe(true);
    expect(agentsGroupOf({ status: "running", unread: false, cloudError })).toBe("needs-you");
  });

  it("ignores a child in this workspace and a Local child", () => {
    expect(agentsChildCloudError({ separate: false, cloud: false, project: null }, "cloud://o/w2", errors)).toBe(false);
    expect(agentsChildCloudError({ separate: true, cloud: false, project: null }, "cloud://o/w2", errors)).toBe(false);
    expect(agentsChildCloudError({ separate: true, cloud: true, project: null }, "cloud://o/w3", errors)).toBe(false);
  });
});

describe("which parents the tab lists", () => {
  const root = (id: string, children: number) => ({ chat: { id }, children: Array.from({ length: children }, () => ({})) });

  it("lists a parent with child sessions or native subagents, and leaves a lone parent out", () => {
    const roots = [root("lone", 0), root("parent", 2), root("native", 0), root("both", 1)];
    const listed = agentsParentRoots(roots, new Set(["native", "both"]));
    expect(listed.map((node) => node.chat.id)).toEqual(["parent", "native", "both"]);
  });

  it("keeps the same list when nothing is left out", () => {
    const roots = [root("a", 1), root("b", 1)];
    expect(agentsParentRoots(roots, new Set())).toBe(roots);
  });
});
