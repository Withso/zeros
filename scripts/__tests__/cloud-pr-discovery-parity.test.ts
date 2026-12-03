import { describe, expect, it } from "vitest";
import { CloudGithubApi } from "../../apps/control-plane/src/cloud/github-api.js";
import { projectCloudPrDiscovery } from "../../apps/desktop/electron/cloud-pr-reader.js";

// Repository-level, so neither app imports the other's source. One branch's PRs as GitHub lists them both ways: REST
// `pulls?head=` for the control plane's lookup (`gh.prSync`), GraphQL `pullRequests(headRefName:)` for the Mac's.
const html = "https://github.com/withso/zeros-dev-fixture";
const repository = { id: 4242, name: "zeros-dev-fixture", owner: { login: "withso" }, default_branch: "main", private: true,
  archived: false, disabled: false, permissions: { pull: true, push: true } };
const fork = { ...repository, id: 9, owner: { login: "someone" } };
type Row = { number: number; state: "OPEN" | "CLOSED" | "MERGED"; draft?: boolean; base: string; head?: typeof repository; updated: string };
const rest = (row: Row) => ({ number: row.number, node_id: `PR_${row.number}`, html_url: `${html}/pull/${row.number}`,
  state: row.state === "OPEN" ? "open" : "closed", draft: row.draft ?? false, title: `PR ${row.number}`, body: null, user: { login: "contributor" },
  base: { ref: row.base, sha: "b".repeat(40), repo: repository }, head: { ref: "feature", sha: "a".repeat(40), repo: row.head ?? repository },
  created_at: "2026-12-01T00:00:00Z", updated_at: row.updated, merged_at: row.state === "MERGED" ? row.updated : null });
const graph = (row: Row) => ({ number: row.number, url: `${html}/pull/${row.number}`, state: row.state, isDraft: row.draft ?? false,
  updatedAt: row.updated, baseRefName: row.base, headRefName: "feature",
  baseRepository: { databaseId: repository.id }, headRepository: { databaseId: (row.head ?? repository).id } });

async function both(rows: Row[]) {
  const sorted = [...rows].sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated));
  const api = new CloudGithubApi({ apiBaseUrl: "https://api.github.com", token: "synthetic-user-token", assertCurrent: async () => {},
    fetch: (async (url: string | URL | Request) => {
      const { pathname, searchParams } = new URL(String(url));
      if (pathname === "/repositories/4242") return Response.json(repository);
      if (pathname === "/repositories/4242/pulls") {
        // GitHub filters by the head's owner; a fork under another owner is not listed.
        expect(searchParams.get("head")).toBe("withso:feature");
        return Response.json(searchParams.get("page") === "1" ? sorted.filter(row => !row.head).map(rest) : []);
      }
      throw new Error(`Unexpected GitHub request ${pathname}`);
    }) as typeof fetch });
  const target = { repositoryId: "4242", repository: "withso/zeros-dev-fixture", branch: "feature", baseBranch: "main" };
  const server = await api.find(target);
  const mac = projectCloudPrDiscovery({ repository: { databaseId: 4242, pullRequests: { totalCount: sorted.length, nodes: sorted.map(graph) } } }, target);
  return { server: server && { number: server.number, url: server.url, state: server.state }, mac };
}

describe("the Mac finds the PR the control plane's lookup records", () => {
  it.each<[string, Row[]]>([
    ["an open PR on the base branch over a newer one on another base", [
      { number: 3, state: "OPEN", base: "main", updated: "2026-12-03T01:00:00Z" },
      { number: 4, state: "OPEN", base: "release", updated: "2026-12-03T02:00:00Z" },
      { number: 5, state: "MERGED", base: "main", updated: "2026-12-03T03:00:00Z" }]],
    ["an open PR on another base over closed ones", [
      { number: 4, state: "OPEN", base: "release", draft: true, updated: "2026-12-03T01:00:00Z" },
      { number: 5, state: "CLOSED", base: "main", updated: "2026-12-03T03:00:00Z" }]],
    ["the newest when none is open", [
      { number: 5, state: "CLOSED", base: "main", updated: "2026-12-03T02:00:00Z" },
      { number: 6, state: "MERGED", base: "main", updated: "2026-12-03T03:00:00Z" }]],
    ["none, ignoring a fork's PR from a branch of the same name", [
      { number: 7, state: "OPEN", base: "main", head: fork, updated: "2026-12-03T03:00:00Z" }]],
  ])("%s", async (_name, rows) => {
    const { server, mac } = await both(rows);
    expect(mac).toEqual(server);
  });
});
