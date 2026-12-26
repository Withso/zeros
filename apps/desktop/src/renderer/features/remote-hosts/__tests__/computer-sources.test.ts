import { expect, it } from "vitest";
import type { DispatcherBase } from "../../../shell/dispatcher/dispatcher-source";
import { beginningOf } from "../computer-sources";

const branch = (name: string, source: DispatcherBase["source"] = "github"): DispatcherBase => ({ kind: "branch", branch: `refs/heads/${name}`, label: name, source });
const pull: DispatcherBase = { ...branch("fix/menu"), kind: "pr", label: "#7", prNumber: 7, targetBranch: "release" };

it("says how a workspace begins with what is picked", () => {
  expect([
    beginningOf(null, null, "main"), beginningOf(null, "release", "main"), beginningOf(branch("fix/menu"), null, "main"), beginningOf(branch("fix/menu"), "release", "main"),
    beginningOf(pull, null, "main"), beginningOf(pull, "main", null), beginningOf(branch("next", "remote"), null, null),
  ]).toEqual([
    {}, { baseBranch: "release" }, { continues: { branch: "fix/menu", target: "main" } }, { continues: { branch: "fix/menu", target: "release" } },
    { continues: { branch: "fix/menu", target: "release", pullRequest: 7 } }, { continues: { branch: "fix/menu", target: "main", pullRequest: 7 } }, { baseBranch: "next" },
  ]);
});

it("starts a new branch from one that would merge into itself, as Cloud does, and asks where nobody knows the target", () => {
  expect([beginningOf(branch("release"), "release", "main"), beginningOf(branch("fix/menu"), null, null)]).toEqual([{ baseBranch: "release" }, null]);
});
