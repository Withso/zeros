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
