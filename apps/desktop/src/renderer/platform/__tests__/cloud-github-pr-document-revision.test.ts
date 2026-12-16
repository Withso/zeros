import { describe, expect, it } from "vitest";
import { cloudGithubPrAcceptsAutoMerge, cloudGithubPrAcceptsDeleteBranch, cloudGithubPrDocumentRevision, publishCloudGithubPrCapabilities } from "../cloud-github-pr-capability";
import { CloudV2WorkspaceSchema, cloudV2Document } from "../cloud-v2";
import type { CloudWorkspaceDocument } from "../cloud-workspace-contract";

const organizationId = "11111111-1111-4111-8111-111111111111";
const doc = (id: string, updatedAt: string, github: Record<string, unknown> = {}) => ({
  id, organizationId, repository: "withso/project", updatedAt, capabilities: { githubPullRequests: 1 },
  github: { repositoryId: "42", branch: "feature", baseBranch: "main", headSha: "a".repeat(40), prNumber: null, prState: null, prUrl: null, ...github },
}) as unknown as CloudWorkspaceDocument;
const a = "22222222-2222-4222-8222-222222222222", b = "33333333-3333-4333-8333-333333333333";
const keyA = `cloud://${organizationId}/${a}`;

describe("a workspace's own document revision", () => {
  it("moves only when that workspace's document changes, not on re-reads or other workspaces' changes", () => {
    publishCloudGithubPrCapabilities([doc(a, "2026-12-03T10:00:00Z"), doc(b, "2026-12-03T10:00:00Z")]);
    const first = cloudGithubPrDocumentRevision(keyA);
    publishCloudGithubPrCapabilities([doc(a, "2026-12-03T10:00:00Z"), doc(b, "2026-12-03T10:05:00Z", { prNumber: 9 })]);
    publishCloudGithubPrCapabilities([doc(a, "2026-12-03T10:00:00Z"), doc(b, "2026-12-03T10:05:00Z", { prNumber: 9 })]);
    expect(cloudGithubPrDocumentRevision(keyA)).toBe(first);
    // A → B → A on its worker, seen only as the final document: same branch and head, no PR, a later update.
    publishCloudGithubPrCapabilities([doc(a, "2026-12-03T10:07:00Z"), doc(b, "2026-12-03T10:05:00Z", { prNumber: 9 })]);
    expect(cloudGithubPrDocumentRevision(keyA)).toBeGreaterThan(first);
  });
});

describe("a control plane's merge options", () => {
  it("accepts deleting the head branch only where the document says so, carried from the v2 reply", () => {
    const reply = {
      id: a, organizationId, creatorUserId: "44444444-4444-4444-8444-444444444444", name: "w", repository: "withso/project",
      branch: "feature", baseBranch: "main", state: "running", errorCode: null, archivedAt: null,
      createdAt: "2026-10-22T00:00:00Z", updatedAt: "2026-10-22T00:00:00Z", version: 2,
      github: { repositoryId: "42", branch: "feature", baseBranch: "main", headSha: "a".repeat(40), prNumber: null, prState: null, prUrl: null },
      capabilities: { design: false, browser: false, simulators: false, terminal: true, files: true, git: true, agents: ["codex"],
        githubPullRequests: 1, githubDeleteBranch: 1, githubAutoMerge: 1 },
    };
    const target = { organizationId, workspaceId: a };
    publishCloudGithubPrCapabilities([cloudV2Document(CloudV2WorkspaceSchema.parse(reply))]);
    expect(cloudGithubPrAcceptsDeleteBranch(target)).toBe(true);
    expect(cloudGithubPrAcceptsAutoMerge(target)).toBe(true);
    const { githubDeleteBranch: _older, githubAutoMerge: _olderToo, ...capabilities } = reply.capabilities;
    publishCloudGithubPrCapabilities([cloudV2Document(CloudV2WorkspaceSchema.parse({ ...reply, capabilities }))]);
    expect(cloudGithubPrAcceptsDeleteBranch(target)).toBe(false);
    expect(cloudGithubPrAcceptsAutoMerge(target)).toBe(false);
  });
});
