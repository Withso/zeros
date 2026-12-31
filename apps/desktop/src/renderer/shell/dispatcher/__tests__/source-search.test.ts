import { describe, expect, it } from "vitest";
import { searchBranches, searchPullRequests } from "../dispatcher-source";

const names = (rows: readonly { name: string }[]) => rows.map(row => row.name);
const branch = (name: string) => ({ name });
const pr = (number: number, title: string, headBranch = `topic-${number}`) => ({ number, title, headBranch, url: `https://github.com/acme/widgets/pull/${number}` });

describe("Create's branch search", () => {
  it("lists the exact name, then prefixes, then other matches", () => {
    const rows = ["maintenance-x", "fix-main-crash", "main-next", "main", "release"].map(branch);
    expect(names(searchBranches(rows, "main"))).toEqual(["main", "maintenance-x", "main-next", "fix-main-crash"]);
  });

  it("matches without case and ignores surrounding spaces", () => {
    const rows = ["Feature/Login", "login", "LOGIN-v2"].map(branch);
    expect(names(searchBranches(rows, "  LOGIN "))).toEqual(["login", "LOGIN-v2", "Feature/Login"]);
  });

  it("keeps list order within each rank", () => {
    const rows = ["b-main", "main-b", "a-main", "main-a"].map(branch);
    expect(names(searchBranches(rows, "main"))).toEqual(["main-b", "main-a", "b-main", "a-main"]);
  });

  it("returns the same list for an empty query", () => {
    const rows = ["main", "topic"].map(branch);
    expect(searchBranches(rows, " ")).toBe(rows);
  });
});

describe("Create's pull request search", () => {
  it("matches only the exact open pull request by link or shorthand across placements", () => {
    const url = "https://github.com/acme/widgets/pull/42";
    const match = pr(42, "Login");
    const rows = [match, { ...match, url: url.replace("widgets", "other") }, pr(420, url)];
    for (const query of [url, url + "/files", url + "#issuecomment-1", "Acme/WIDGETS#42"])
      expect(searchPullRequests(rows, query)).toEqual([match]);
    expect(searchPullRequests(rows.slice(1), url)).toEqual([]);
    expect(searchPullRequests(rows, "old/widgets#42")).toEqual([]);
  });

  it("lists a pull request number match first", () => {
    const rows = [pr(7, "Bump to 58 workers"), pr(12, "Fix 58"), pr(58, "Add dark mode"), pr(581, "Unrelated")];
    expect(searchPullRequests(rows, "58").map(row => row.number)).toEqual([58, 581, 7, 12]);
  });

  it("accepts a number written with #", () => {
    const rows = [pr(3, "Fix #42 crash"), pr(42, "Add dark mode")];
    expect(searchPullRequests(rows, "#42").map(row => row.number)).toEqual([42, 3]);
  });

  it("still matches titles and head branches in list order", () => {
    const rows = [pr(1, "Dark mode", "ui"), pr(2, "Other", "dark-theme"), pr(3, "Unrelated", "x")];
    expect(searchPullRequests(rows, "dark").map(row => row.number)).toEqual([1, 2]);
  });
});
