import { expect, it } from "vitest";
import { emptyChangesText } from "../changes-empty-text";

it("doesn't say that nothing changed where new files are left out", () => {
  expect(["uncommitted", "unstaged", "all", "staged", "commit"].map(scope => emptyChangesText(scope, true)))
    .toEqual([...Array(3).fill("No changes to tracked files"), "No staged changes", "No changes in this selection"]);
  expect(["uncommitted", "unstaged", "all"].map(scope => emptyChangesText(scope, false))).toEqual(["No uncommitted changes", "No unstaged changes", "No branch changes"]);
});
