import { describe, expect, it } from "vitest";
import type pg from "pg";
import type { Tx } from "../db.js";
import { CloudGithubPrStore } from "./github-pr-store.js";
import type { CloudV2Workspace } from "./store.js";

describe("workspace GitHub documents in a caller's transaction", () => {
  // pg queues a query issued while the connection is busy, and deprecates
  // that (it warned at every control-plane boot, on the first catalog read).
  it("issues one statement at a time on that connection", async () => {
    let busy = 0, most = 0;
    const statements: string[] = [];
    const tx = {
      query: async (text: string) => {
        statements.push(text);
        most = Math.max(most, ++busy);
        await new Promise(resolve => setTimeout(resolve, 1));
        busy--;
        return { rows: [], rowCount: 0 };
      },
    } as unknown as Tx;
    // One person's catalog can hold a multi-repository workspace beside a project's workspace.
    const base = { organizationId: "00000000-0000-4000-8000-000000000002", repository: "acme/app", branch: "zeros/one", baseBranch: "main" };
    const several = { ...base, id: "00000000-0000-4000-8000-000000000001", folder: "work" } as unknown as CloudV2Workspace;
    const project = { ...base, id: "00000000-0000-4000-8000-000000000004", projectId: "00000000-0000-4000-8000-000000000003" } as unknown as CloudV2Workspace;
    await new CloudGithubPrStore({} as pg.Pool).documents([several, project], undefined, tx);
    expect(statements).toHaveLength(3);
    expect(most).toBe(1);
  });
});

describe("workspace GitHub documents", () => {
  it("carry the recorded pull request title beside its number", async () => {
    const workspace = { id: "00000000-0000-4000-8000-000000000001", organizationId: "00000000-0000-4000-8000-000000000002",
      repository: "acme/app", branch: "topic", baseBranch: "main", updatedAt: new Date(0).toISOString() } as unknown as CloudV2Workspace;
    const row = { workspace_id: workspace.id, effective_repository_id: "42", checkout_boot_id: "boot", canonical_repository: "acme/app",
      branch: "topic", base_branch: "main", head_sha: "a".repeat(40), pr_number: 7, pr_state: "ready",
      pr_url: "https://github.com/acme/app/pull/7", pr_title: "Fix login redirect loop", pr_connection_generation: "g1", updated_at: new Date(0) };
    const tx = { query: async () => ({ rows: [row], rowCount: 1 }) } as unknown as Tx;
    const [document] = await new CloudGithubPrStore({} as pg.Pool).documents([workspace], undefined, tx);
    expect(document?.github).toMatchObject({ prNumber: 7, prUrl: row.pr_url, prTitle: "Fix login redirect loop" });
  });
});
