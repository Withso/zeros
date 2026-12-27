import { beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ request: vi.fn(), list: vi.fn(), read: vi.fn() }));
vi.mock("../cloud-workspaces", () => ({ cloudAccountRequest: h.request }));
vi.mock("../git", async original => ({ ...await original<object>(), ghIssueList: h.list, ghIssueGet: h.read }));

import { GithubAccessError, LOCAL_ISSUES, readCloudIssue, readCloudIssues } from "../github-issues";

const organizationId = "11111111-1111-4111-8111-111111111111", route = `/v1/cloud-v2/organizations/${organizationId}/github/repositories/acme/atlas/issues`;
const createdAt = "2026-12-20T10:00:00Z", originUrl = "https://github.com/acme/atlas";
const issue = { number: 128, title: "Login fails", url: `${originUrl}/issues/128`, state: "open", author: null, createdAt, labels: [], body: "", comments: [], omittedComments: 0 };
const answer = (body: unknown) => h.request.mockImplementationOnce(async (_path: string, schema: { parse(value: unknown): unknown }) => schema.parse(body));
const refusal = (read: Promise<unknown>) => read.then(() => null, (error: Error) => [error.message, error instanceof GithubAccessError]);
beforeEach(() => { for (const mock of [h.request, h.list, h.read]) mock.mockReset(); });

it("reads Cloud's through Zeros, in the organization that is asked for", async () => {
  answer({ issues: [{ number: 128, title: "Login fails", createdAt }] });
  answer({ issues: [], more: true });
  answer(issue);
  expect(await readCloudIssues(organizationId, "acme/atlas", "")).toEqual({ issues: [{ number: 128, title: "Login fails", createdAt }] });
  expect(await readCloudIssues(organizationId, "acme/atlas", "log in #1&x=2")).toEqual({ issues: [], more: true });
  expect(await readCloudIssue(organizationId, "acme/atlas", 128)).toEqual(issue);
  expect(h.request.mock.calls.map(([path]) => path)).toEqual([route, `${route}?search=log+in+%231%26x%3D2`, `${route}/128`]);
});

it.each([
  ["github_issues_unavailable", "Cloud's GitHub connection can't read issues in this repository. Give it the Issues permission on GitHub, then try again.", true],
  ["github_connection_required", "Connect GitHub for Cloud in Settings → GitHub to list issues.", true],
  ["github_repository_unavailable", "Cloud's GitHub connection can't read this repository. Check repository access in Settings → GitHub.", true],
  ["github_issue_unavailable", "This issue is no longer in this repository.", false],
  ["not_found", "Zeros can't list issues here yet. Try again later.", false],
  ["github_rate_limited", "GitHub's rate limit was reached. Try again in a few minutes.", false],
  ["constructor", "Issues couldn't be loaded. Try again.", false],
  [undefined, "Issues couldn't be loaded. Try again.", false],
])("says what %s means, and whether Settings can change it", async (code, message, settings) => {
  h.request.mockRejectedValue(Object.assign(new Error("what the server wrote"), { code }));
  expect([await refusal(readCloudIssues(organizationId, "acme/atlas", "")), await refusal(readCloudIssue(organizationId, "acme/atlas", 1))]).toEqual([[message, settings], [message, settings]]);
});

it("reads This Mac's by the repository's address", async () => {
  h.list.mockResolvedValue({ issues: [] });
  h.read.mockResolvedValue(issue);
  await LOCAL_ISSUES.list(originUrl, "");
  await LOCAL_ISSUES.list(originUrl, "login");
  expect(await LOCAL_ISSUES.read(originUrl, 128)).toEqual(issue);
  expect([h.list.mock.calls, h.read.mock.calls]).toEqual([[[{ originUrl }], [{ originUrl, search: "login" }]], [[{ originUrl, number: 128 }]]]);
});

it("keeps the engine's words, except where only issues are refused", async () => {
  h.list.mockRejectedValueOnce({ code: "GITHUB_FORBIDDEN_SCOPE", message: "This GitHub connection does not have access to that action." })
    .mockRejectedValueOnce({ code: "NOT_AUTHENTICATED", message: "Not signed in to GitHub" }).mockRejectedValueOnce({ code: "NETWORK_ERROR", message: "Could not reach github.com" }).mockRejectedValueOnce(new Error("Not connected"));
  const said = [];
  for (let at = 0; at < 4; at++) said.push(await refusal(LOCAL_ISSUES.list(originUrl, "")));
  expect(said).toEqual([["Your GitHub connection can't read issues in this repository. Give it the Issues permission on GitHub, then try again.", true],
    ["Not signed in to GitHub", true], ["Could not reach github.com", false], ["Not connected", false]]);
});
