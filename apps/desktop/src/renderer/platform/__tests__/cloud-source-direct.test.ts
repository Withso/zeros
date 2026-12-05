import { beforeEach, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ invoke: vi.fn(), electron: true }));
const route = vi.hoisted(() => ({ request: vi.fn(), census: vi.fn() }));
vi.mock("../runtime", () => ({ isElectron: () => native.electron, nativeInvoke: native.invoke }));
vi.mock("../cloud-workspaces", () => ({ cloudAccountRequest: route.request }));
vi.mock("../cloud-request-census", () => ({ cloudRequestCensus: { prRead: route.census } }));

import { CLOUD_SOURCE_UNAVAILABLE, readCloudSourceBranches, readCloudSourcePrs } from "../cloud-source-direct";

const organizationId = "11111111-1111-4111-8111-111111111111";
const base = `/v1/cloud-v2/organizations/${organizationId}/github/repositories/example/project`;
const pr = { number: 7, title: "Fix", url: "https://github.com/example/project/pull/7", isDraft: false, headBranch: "fix",
  baseBranch: "main", headRepository: null };
const refused = (status: number, code: string) => Object.assign(new Error(`server copy for ${code}`), { status, code });
// The route's reply goes through the schema the request was given, as cloudAccountRequest does.
const answer = (body: unknown) => route.request.mockImplementationOnce((_path: string, schema: { parse(value: unknown): unknown }) =>
  Promise.resolve(schema.parse(body)));
beforeEach(() => { native.invoke.mockReset(); route.request.mockReset(); route.census.mockReset(); native.electron = true; });

it("asks main for one organization's repository and returns its rows", async () => {
  native.invoke.mockResolvedValueOnce([{ name: "main", isDefault: true }]).mockResolvedValueOnce([]);
  await expect(readCloudSourceBranches(organizationId, "example/project")).resolves.toEqual([{ name: "main", isDefault: true }]);
  await expect(readCloudSourcePrs(organizationId, "example/project")).resolves.toEqual([]);
  expect(native.invoke.mock.calls).toEqual([
    ["cloud_source_read", { organizationId, repository: "example/project", kind: "branches" }],
    ["cloud_source_read", { organizationId, repository: "example/project", kind: "prs" }],
  ]);
  expect(route.request).not.toHaveBeenCalled();
});

it("reads through Zeros when main declines or outside Electron, and counts each fallback", async () => {
  native.invoke.mockResolvedValueOnce({ declined: true });
  answer({ branches: [{ name: "main", isDefault: true }, { name: "dev", isDefault: false }] });
  await expect(readCloudSourceBranches(organizationId, "example/project")).resolves.toEqual([
    { name: "main", isDefault: true }, { name: "dev", isDefault: false }]);
  native.electron = false;
  answer({ pullRequests: [pr] });
  await expect(readCloudSourcePrs(organizationId, "example/project")).resolves.toEqual([pr]);
  expect(route.request.mock.calls.map(call => call[0])).toEqual([`${base}/branches`, `${base}/pulls?state=open`]);
  expect(route.census.mock.calls).toEqual([["sources", "declined"], ["sources", "not_readable"]]);
  expect(native.invoke).toHaveBeenCalledTimes(1);
});

it("keeps the Mac's GitHub App message only for an older control plane's 404", async () => {
  native.invoke.mockResolvedValue({ declined: true });
  route.request.mockRejectedValueOnce(refused(404, "not_found"));
  await expect(readCloudSourceBranches(organizationId, "example/project")).rejects.toThrow(CLOUD_SOURCE_UNAVAILABLE);
  route.request.mockRejectedValueOnce(refused(404, "github_repository_unavailable"));
  await expect(readCloudSourceBranches(organizationId, "example/project")).rejects.toThrow(
    "Cloud's GitHub connection can't read this repository. Check repository access in Settings → GitHub.");
});

it.each([
  [409, "github_connection_required", "Connect GitHub for Cloud in Settings → GitHub to list branches and pull requests."],
  [409, "github_authorization_expired", "Cloud's GitHub connection expired. Reconnect it in Settings → GitHub."],
  [409, "github_authorization_changed", "Cloud's GitHub connection expired. Reconnect it in Settings → GitHub."],
  [403, "github_sso_required", "Authorize Cloud's GitHub connection for this organization's single sign-on in GitHub, then try again."],
  [403, "github_repository_unavailable", "Cloud's GitHub connection can't read this repository. Check repository access in Settings → GitHub."],
  [429, "github_rate_limited", "GitHub's rate limit was reached. Try again in a few minutes."],
  [429, "rate_limited", "GitHub's rate limit was reached. Try again in a few minutes."],
  [503, "github_unavailable", "Branches and pull requests couldn't be loaded. Try again."],
  [422, "invalid_input", "Branches and pull requests couldn't be loaded. Try again."],
])("shows fixed copy for a %i %s refusal, never the server's", async (status, code, message) => {
  native.invoke.mockResolvedValueOnce({ declined: true });
  route.request.mockRejectedValueOnce(refused(status, code));
  const error = await readCloudSourcePrs(organizationId, "example/project").catch((caught: unknown) => caught as Error);
  expect(error.message).toBe(message);
});

it("refuses a reply of the wrong shape or over the route's bounds", async () => {
  native.invoke.mockResolvedValue({ declined: true });
  answer({ branches: Array.from({ length: 101 }, (_, index) => ({ name: `b${index}`, isDefault: false })) });
  await expect(readCloudSourceBranches(organizationId, "example/project")).rejects.toThrow(
    "Branches and pull requests couldn't be loaded. Try again.");
  answer({ pullRequests: Array.from({ length: 51 }, () => pr) });
  await expect(readCloudSourcePrs(organizationId, "example/project")).rejects.toThrow(
    "Branches and pull requests couldn't be loaded. Try again.");
  answer({ pullRequests: [{ ...pr, url: "javascript:alert(1)" }] });
  await expect(readCloudSourcePrs(organizationId, "example/project")).rejects.toThrow(
    "Branches and pull requests couldn't be loaded. Try again.");
});

it("never reads the route for a malformed repository", async () => {
  native.invoke.mockResolvedValue({ declined: true });
  await expect(readCloudSourceBranches(organizationId, "example/../x")).rejects.toThrow(
    "Branches and pull requests couldn't be loaded. Try again.");
  expect(route.request).not.toHaveBeenCalled();
});
