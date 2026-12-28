import { describe, expect, it, vi } from "vitest";
import { CloudGithubApi } from "./github-api.js";

const head = "a".repeat(40),
  base = "b".repeat(40);
const repository = {
  id: 42,
  name: "project",
  owner: { login: "new-owner" },
  default_branch: "main",
  private: true,
  archived: false,
  disabled: false,
  permissions: { pull: true, push: true },
};
const target = {
  repositoryId: "42",
  repository: "old-owner/project",
  branch: "work/topic",
  baseBranch: "main",
};
const pull = {
  number: 7,
  node_id: "PR_example",
  html_url: "https://github.com/new-owner/project/pull/7",
  state: "open",
  draft: true,
  title: "A change",
  body: "Description",
  user: { login: "contributor" },
  base: { ref: "main", sha: base, repo: repository },
  head: { ref: "work/topic", sha: head, repo: repository },
  mergeable: true,
  mergeable_state: "clean",
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-02T00:00:00Z",
  merged_at: null,
};

function fixture(
  respond: (path: string, init: RequestInit) => Response | Promise<Response>,
  token = "synthetic-user-token",
) {
  const assertCurrent = vi.fn(async () => {});
  const fetch = vi.fn(
    async (url: string | URL | Request, init?: RequestInit) => {
      expect(init?.redirect).toBe(
        /^\/repositories\/[0-9]+$/.test(new URL(String(url)).pathname)
          ? "manual"
          : "error",
      );
      return respond(
        new URL(String(url)).pathname + new URL(String(url)).search,
        init ?? {},
      );
    },
  );
  const api = new CloudGithubApi({
    apiBaseUrl: "https://api.github.com",
    token,
    assertCurrent,
    fetch,
  });
  return { api, fetch, assertCurrent };
}

describe("cloud GitHub API", () => {
  it("reports the allowed merge method and selected identity's permission on the bound repository", async () => {
    const { api } = fixture((path) => {
      if (path === "/repositories/42") return Response.json({
        ...repository,
        allow_squash_merge: false,
        allow_merge_commit: true,
        allow_rebase_merge: false,
        permissions: { pull: true, push: false },
      });
      if (path === "/graphql") return Response.json({ data: { node: null } });
      expect(path).toBe("/repositories/42/pulls/7");
      return Response.json({ ...pull, draft: false });
    });
    await expect(api.get(target, 7)).resolves.toMatchObject({
      allowedMergeMethods: ["merge"],
      canMerge: false,
    });
  });

  it.each([true, false])("reports base repository privacy %s without inventing omitted merge settings", async (isPrivate) => {
    const { api } = fixture((path) => {
      if (path === "/repositories/42") return Response.json({
        ...repository,
        private: isPrivate,
        permissions: { pull: true, push: false },
      });
      return Response.json(pull);
    });
    const pr = await api.get(target, 7);
    expect(pr).toMatchObject({ baseRepositoryPrivate: isPrivate, canMerge: false });
    expect(pr).not.toHaveProperty("allowedMergeMethods");
  });

  it("finds the open PR after a full page of newer closed PRs on a reused branch", async () => {
    const { api, fetch } = fixture((path) => {
      if (path === "/repositories/42") return Response.json(repository);
      if (
        new URL(path, "https://api.github.com").searchParams.get("page") === "2"
      )
        return Response.json([pull]);
      return Response.json(
        Array.from({ length: 100 }, (_, index) => ({
          ...pull,
          state: "closed",
          number: index + 100,
          html_url: `https://github.com/new-owner/project/pull/${index + 100}`,
        })),
      );
    });
    await expect(api.find(target)).resolves.toMatchObject({
      number: 7,
      state: "draft",
    });
    expect(fetch.mock.calls).toHaveLength(3);
  });
  it.each(["create", "update", "merge", "comment", "lineComment"] as const)(
    "addresses %s by immutable repository ID through the final write",
    async (operation) => {
      const { api, fetch } = fixture((path, init) => {
        if (path === "/repositories/42") return Response.json(repository);
        if (path.includes("/pulls?")) return Response.json([]);
        if (init.method === "PUT")
          return Response.json({ merged: true, sha: head });
        if (init.method === "POST" && path.endsWith("/comments"))
          return Response.json({
            id: 71,
            html_url: `${pull.html_url}#issuecomment-71`,
          });
        return Response.json({ ...pull, draft: false });
      });
      if (operation === "create")
        await api.create(target, { title: "Change", body: "Description" });
      else if (operation === "update")
        await api.update(target, 7, { title: "Changed", headSha: head });
      else if (operation === "merge")
        await api.merge(target, 7, { method: "squash", headSha: head });
      else if (operation === "comment")
        await api.comment(target, 7, "Discussion");
      else
        await api.lineComment(target, 7, {
          body: "Review",
          path: "src/file.ts",
          side: "RIGHT",
          line: 2,
          commitSha: head,
          baseSha: base,
        });
      const writes = fetch.mock.calls.filter(([, init]) =>
        ["POST", "PATCH", "PUT"].includes(init?.method ?? "GET"),
      );
      expect(writes).toHaveLength(1);
      expect(String(writes[0]![0])).toMatch(
        /^https:\/\/api\.github\.com\/repositories\/42\//,
      );
      expect(writes[0]![1]?.redirect).toBe("error");
    },
  );
  it("follows immutable repository identity across transfers without consulting a reused old name", async () => {
    const { api, fetch } = fixture((path) =>
      Response.json(path === "/repositories/42" ? repository : pull),
    );
    const result = await api.get(target, 7);
    expect(result).toMatchObject({
      number: 7,
      url: pull.html_url,
      headSha: head,
      state: "draft",
      headRepository: "new-owner/project",
    });
    expect(fetch.mock.calls.map(([url]) => String(url))).toEqual([
      "https://api.github.com/repositories/42",
      "https://api.github.com/repositories/42/pulls/7",
    ]);
  });

  it("refuses repository substitution and same-number PRs from another branch or fork", async () => {
    for (const altered of [
      { ...pull, base: { ...pull.base, repo: { ...repository, id: 99 } } },
      { ...pull, head: { ...pull.head, ref: "another-branch" } },
      { ...pull, head: { ...pull.head, repo: { ...repository, id: 99 } } },
    ]) {
      const { api } = fixture((path) =>
        Response.json(path === "/repositories/42" ? repository : altered),
      );
      await expect(api.get(target, 7)).rejects.toMatchObject({
        code: "github_pr_identity_changed",
      });
    }
    const { api } = fixture(() => Response.json({ ...repository, id: 99 }));
    await expect(api.repository(target)).rejects.toMatchObject({
      code: "github_repository_changed",
    });
  });

  it("adopts an existing open PR and reconciles a lost create response without issuing a second create", async () => {
    let created = false,
      writes = 0;
    const { api } = fixture((path, init) => {
      if (path === "/repositories/42") return Response.json(repository);
      if (init.method === "POST") {
        writes++;
        created = true;
        throw new TypeError("synthetic network loss");
      }
      if (path.includes("/pulls?")) return Response.json(created ? [pull] : []);
      return Response.json(pull);
    });
    await expect(
      api.create(target, {
        title: "A change",
        body: "Description",
        draft: true,
      }),
    ).resolves.toMatchObject({ number: 7 });
    expect(writes).toBe(1);
    await expect(
      api.create(target, { title: "A change", body: "Description" }),
    ).resolves.toMatchObject({ number: 7 });
    expect(writes).toBe(1);
  });

  it.each([false, true])(
    "creates or reconciles only a PR onto the selected base (lost response=%s)",
    async (lostResponse) => {
      const other = {
        ...pull,
        number: 8,
        html_url: "https://github.com/new-owner/project/pull/8",
        base: { ...pull.base, ref: "release" },
      };
      let writes = 0;
      const { api } = fixture((path, init) => {
        if (path === "/repositories/42") return Response.json(repository);
        if (path.includes("/pulls?"))
          return Response.json(writes ? [other, pull] : [other]);
        if (init.method === "POST") {
          writes++;
          expect(JSON.parse(String(init.body))).toMatchObject({
            head: target.branch,
            base: "main",
          });
          if (lostResponse) throw new TypeError("synthetic response loss");
        }
        return Response.json(pull);
      });
      await expect(
        api.create(target, { title: "A change", body: "Description" }),
      ).resolves.toMatchObject({ number: 7, baseBranch: "main" });
      expect(writes).toBe(1);
    },
  );

  it("does not elevate read-only user permissions for merge or branch publication", async () => {
    const { api, fetch } = fixture((path) =>
      Response.json(
        path === "/repositories/42"
          ? { ...repository, permissions: { pull: true, push: false } }
          : pull,
      ),
    );
    await expect(api.get(target, 7)).resolves.toMatchObject({ number: 7 });
    await expect(
      api.merge(target, 7, { method: "squash", headSha: head }),
    ).rejects.toMatchObject({ code: "github_cloud_write_denied" });
    await expect(
      api.create(target, { title: "Change", body: "Description" }),
    ).rejects.toMatchObject({ code: "github_cloud_write_denied" });
    expect(
      fetch.mock.calls.every(
        ([, init]) => !init?.method || init.method === "GET",
      ),
    ).toBe(true);
  });

  it("merges the exact reviewed head and honors GitHub's protection refusal", async () => {
    const { api, fetch } = fixture((path, init) => {
      if (path === "/repositories/42") return Response.json(repository);
      if (init.method === "PUT")
        return new Response("upstream-private-message", { status: 405 });
      return Response.json({ ...pull, draft: false });
    });
    await expect(
      api.merge(target, 7, { method: "squash", headSha: "c".repeat(40) }),
    ).rejects.toMatchObject({ code: "github_pr_changed" });
    expect(fetch.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(
      false,
    );
    await expect(
      api.merge(target, 7, { method: "squash", headSha: head }),
    ).rejects.toMatchObject({ code: "github_merge_blocked" });
    const write = fetch.mock.calls.find(([, init]) => init?.method === "PUT");
    expect(JSON.parse(String(write?.[1]?.body))).toMatchObject({
      sha: head,
      merge_method: "squash",
    });
  });

  describe("deleting the head branch after merge", () => {
    function merging(options: {
      repo?: Record<string, unknown>;
      branch?: { protected: boolean; sha: string } | null;
      open?: { head?: unknown[]; base?: unknown[] };
      remove?: () => Response;
    } = {}) {
      return fixture((path, init) => {
        if (path === "/repositories/42") return Response.json({ ...repository, ...options.repo });
        if (init.method === "PUT") return Response.json({ merged: true, sha: "d".repeat(40) });
        if (init.method === "DELETE") return options.remove?.() ?? new Response(null, { status: 204 });
        if (path.startsWith("/repositories/42/branches/")) {
          const branch = options.branch === undefined ? { protected: false, sha: head } : options.branch;
          return branch ? Response.json({ protected: branch.protected, commit: { sha: branch.sha } }) : new Response(null, { status: 404 });
        }
        if (path.startsWith("/repositories/42/pulls?"))
          return Response.json(path.includes("&head=") ? options.open?.head ?? [] : options.open?.base ?? []);
        return Response.json({ ...pull, draft: false });
      });
    }
    const deletes = (fetch: ReturnType<typeof fixture>["fetch"]) =>
      fetch.mock.calls.filter(([, init]) => init?.method === "DELETE").map(([url]) => new URL(String(url)).pathname);

    it("deletes the merged head branch", async () => {
      const { api, fetch } = merging();
      await expect(api.merge(target, 7, { method: "squash", headSha: head, deleteBranch: true }))
        .resolves.toEqual({ sha: "d".repeat(40), branchDeletion: { status: "deleted", branch: "work/topic" } });
      expect(deletes(fetch)).toEqual(["/repositories/42/git/refs/heads/work/topic"]);
    });

    it.each([
      ["repository", { repo: { delete_branch_on_merge: true } }],
      ["protected", { branch: { protected: true, sha: head } }],
      ["moved", { branch: { protected: false, sha: "c".repeat(40) } }],
      ["gone", { branch: null }],
      ["open-pull-requests", { open: { base: [{ number: 8 }] } }],
    ] as const)("leaves the branch: %s", async (reason, options) => {
      const { api, fetch } = merging(options);
      await expect(api.merge(target, 7, { method: "squash", headSha: head, deleteBranch: true }))
        .resolves.toMatchObject({ branchDeletion: { status: "skipped", reason } });
      expect(deletes(fetch)).toEqual([]);
    });

    it("leaves the default branch", async () => {
      const { api, fetch } = merging({ repo: { default_branch: "work/topic" } });
      await expect(api.merge(target, 7, { method: "squash", headSha: head, deleteBranch: true }))
        .resolves.toMatchObject({ branchDeletion: { status: "skipped", reason: "default" } });
      expect(deletes(fetch)).toEqual([]);
    });

    it("reports a refused deletion beside a completed merge", async () => {
      const { api } = merging({ remove: () => new Response("private", { status: 403 }) });
      await expect(api.merge(target, 7, { method: "squash", headSha: head, deleteBranch: true }))
        .resolves.toMatchObject({ sha: "d".repeat(40), branchDeletion: { status: "failed", branch: "work/topic" } });
    });

    it("treats a branch GitHub already deleted as deleted", async () => {
      const { api } = merging({ remove: () => new Response("{}", { status: 422 }) });
      await expect(api.merge(target, 7, { method: "squash", headSha: head, deleteBranch: true }))
        .resolves.toMatchObject({ branchDeletion: { status: "deleted" } });
    });

    it("does nothing more for a merge that does not ask", async () => {
      const { api, fetch } = merging();
      await expect(api.merge(target, 7, { method: "squash", headSha: head })).resolves.toEqual({ sha: "d".repeat(40) });
      expect(fetch.mock.calls.some(([url]) => String(url).includes("/branches/"))).toBe(false);
    });
  });

  it("approves exactly the reviewed head", async () => {
    const { api, fetch } = fixture((path, init) => {
      if (path === "/repositories/42") return Response.json(repository);
      if (init.method === "POST")
        return Response.json({ id: 90, html_url: `${pull.html_url}#pullrequestreview-90` });
      return Response.json({ ...pull, draft: false });
    });
    await expect(api.approve(target, 7, { headSha: head, baseSha: base })).resolves.toEqual({
      id: 90,
      url: `${pull.html_url}#pullrequestreview-90`,
    });
    const write = fetch.mock.calls.find(([, init]) => init?.method === "POST");
    expect(String(write?.[0])).toBe("https://api.github.com/repositories/42/pulls/7/reviews");
    expect(JSON.parse(String(write?.[1]?.body))).toEqual({ event: "APPROVE", commit_id: head });
  });

  it.each([
    ["a moved head", { draft: false, head: { ...pull.head, sha: "c".repeat(40) } }],
    ["a draft", { draft: true }],
  ])("refuses to approve %s", async (_label, change) => {
    const { api, fetch } = fixture((path) =>
      Response.json(path === "/repositories/42" ? repository : { ...pull, ...change }),
    );
    await expect(api.approve(target, 7, { headSha: head, baseSha: base })).rejects.toMatchObject({
      code: "github_pr_changed",
    });
    expect(fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("checks both diff revisions before posting a line comment", async () => {
    const { api, fetch } = fixture((path) =>
      Response.json(path === "/repositories/42" ? repository : pull),
    );
    await expect(
      api.lineComment(target, 7, {
        body: "Please check",
        path: "src/file.ts",
        side: "RIGHT",
        line: 3,
        commitSha: head,
        baseSha: "c".repeat(40),
      }),
    ).rejects.toMatchObject({ code: "github_pr_changed" });
    expect(fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(
      false,
    );
  });

  it("checks the connection generation before requests and before releasing protected reads", async () => {
    const { api, assertCurrent, fetch } = fixture(() =>
      Response.json(repository),
    );
    assertCurrent.mockRejectedValueOnce(
      Object.assign(new Error("Changed"), {
        code: "github_authorization_changed",
      }),
    );
    await expect(api.repository(target)).rejects.toMatchObject({
      code: "github_authorization_changed",
    });
    expect(fetch).not.toHaveBeenCalled();
    assertCurrent.mockResolvedValueOnce(undefined).mockRejectedValueOnce(
      Object.assign(new Error("Changed"), {
        code: "github_authorization_changed",
      }),
    );
    await expect(api.repository(target)).rejects.toMatchObject({
      code: "github_authorization_changed",
    });
  });

  it.each([
    [401, "github_authorization_expired"],
    [403, "github_cloud_access_denied"],
    [404, "github_repository_unavailable"],
    [429, "github_rate_limited"],
    [503, "github_unavailable"],
  ])(
    "classifies %s without leaking upstream response text",
    async (status, code) => {
      const { api } = fixture(
        () =>
          new Response("private-upstream-details", {
            status: status as number,
          }),
      );
      const error = await api.repository(target).catch((error) => error);
      expect(error).toMatchObject({ code });
      expect(error.message).not.toContain("private-upstream-details");
    },
  );

  it("carries the pull request's totals, reviewers, assignees and labels for Review's rail", async () => {
    const { api } = fixture((path) => {
      if (path === "/repositories/42") return Response.json(repository);
      return Response.json({
        ...pull,
        user: { login: "contributor", avatar_url: "https://avatars.githubusercontent.com/u/1" },
        additions: 39,
        deletions: 47,
        changed_files: 4,
        requested_reviewers: [{ login: "priya" }],
        assignees: [{ login: "alex", avatar_url: null }],
        labels: [{ name: "bug", color: "d73a4a" }, { name: "odd", color: "not-a-hex" }],
      });
    });
    expect(await api.get(target, 7)).toMatchObject({
      additions: 39,
      deletions: 47,
      changedFiles: 4,
      authorAvatarUrl: "https://avatars.githubusercontent.com/u/1",
      requestedReviewers: [{ login: "priya", avatarUrl: null }],
      assignees: [{ login: "alex", avatarUrl: null }],
      labels: [
        { name: "bug", color: "d73a4a" },
        { name: "odd", color: null },
      ],
    });
  });

  it("reads the review decision and merge queue entry of an open PR, which REST does not report", async () => {
    let reply: () => Response = () => Response.json({ data: { node: {
      id: pull.node_id, reviewDecision: "REVIEW_REQUIRED", mergeQueueEntry: { position: 2 },
    } } });
    const queries: string[] = [];
    let current: object = { ...pull, draft: false };
    const { api } = fixture((path, init) => {
      if (path === "/repositories/42") return Response.json(repository);
      if (path === "/graphql") {
        queries.push(String(init.body));
        return reply();
      }
      return Response.json(current);
    });
    expect(await api.get(target, 7)).toMatchObject({ reviewDecision: "review_required", mergeQueue: { position: 2 } });
    expect(JSON.parse(queries[0]!)).toMatchObject({ variables: { id: pull.node_id } });
    // A token refused merge queue access: GitHub nulls the field beside an error.
    reply = () => Response.json({ data: { node: { id: pull.node_id, reviewDecision: null, mergeQueueEntry: null } },
      errors: [{ type: "FORBIDDEN", path: ["node", "mergeQueueEntry"] }] });
    expect(await api.get(target, 7)).toMatchObject({ reviewDecision: null, mergeQueue: null });
    // A failed read leaves both unknown without failing the PR read.
    reply = () => new Response(null, { status: 502 });
    const unknown = await api.get(target, 7);
    expect(unknown).toMatchObject({ number: 7 });
    expect(unknown).not.toHaveProperty("reviewDecision");
    // A draft or closed PR asks nothing more.
    const asked = queries.length;
    for (const other of [pull, { ...pull, draft: false, state: "closed" }]) {
      current = other;
      expect(await api.get(target, 7)).not.toHaveProperty("mergeQueue");
    }
    expect(queries).toHaveLength(asked);
  });

  it("reads the auto-merge GitHub has armed and whether this connection may turn it on or off", async () => {
    const { api } = fixture((path) => {
      if (path === "/repositories/42") return Response.json(repository);
      if (path === "/graphql") return Response.json({ data: { node: {
        id: pull.node_id, reviewDecision: null, mergeQueueEntry: null,
        autoMergeRequest: { mergeMethod: "SQUASH", enabledAt: "2026-01-03T00:00:00Z" },
        viewerCanEnableAutoMerge: false, viewerCanDisableAutoMerge: true,
      } } });
      return Response.json({ ...pull, draft: false });
    });
    expect(await api.get(target, 7)).toMatchObject({
      autoMerge: { method: "squash", enabledAt: Date.parse("2026-01-03T00:00:00Z") },
      canEnableAutoMerge: false, canDisableAutoMerge: true,
    });
  });

  describe("auto-merge", () => {
    function arming(reply: () => Response) {
      const bodies: Array<{ query: string; variables: Record<string, unknown> }> = [];
      const f = fixture((path, init) => {
        if (path === "/repositories/42") return Response.json(repository);
        if (path === "/graphql") {
          bodies.push(JSON.parse(String(init.body)));
          return reply();
        }
        return Response.json({ ...pull, draft: false });
      });
      return { ...f, bodies };
    }

    it("turns auto-merge on with the chosen method for exactly the reviewed head", async () => {
      const { api, bodies } = arming(() => Response.json({ data: { enablePullRequestAutoMerge: { pullRequest: {
        id: pull.node_id, autoMergeRequest: { mergeMethod: "REBASE", enabledAt: "2026-01-03T00:00:00Z" } } } } }));
      await expect(api.autoMerge(target, 7, { enable: true, method: "rebase", headSha: head }))
        .resolves.toEqual({ autoMerge: { method: "rebase", enabledAt: Date.parse("2026-01-03T00:00:00Z") } });
      expect(bodies[0]?.query).toContain("enablePullRequestAutoMerge");
      expect(bodies[0]?.variables).toEqual({ id: pull.node_id, method: "REBASE", head });
    });

    it("turns it off", async () => {
      const { api, bodies } = arming(() => Response.json({ data: { disablePullRequestAutoMerge: { pullRequest: {
        id: pull.node_id, autoMergeRequest: null } } } }));
      await expect(api.autoMerge(target, 7, { enable: false, headSha: head })).resolves.toEqual({ autoMerge: null });
      expect(bodies[0]?.query).toContain("disablePullRequestAutoMerge");
    });

    it.each([
      ["Pull request Auto merge is not allowed for this repository", "Auto-merge is turned off for this repository."],
      ["Pull request is in clean status", "This pull request can be merged now."],
      ["Viewer does not have permission to enable auto-merge", "Your GitHub connection can't turn on auto-merge here."],
    ])("says plainly why GitHub refused: %s", async (message, plain) => {
      const { api } = arming(() => Response.json({ data: { enablePullRequestAutoMerge: null }, errors: [{ message }] }));
      await expect(api.autoMerge(target, 7, { enable: true, method: "squash", headSha: head }))
        .rejects.toMatchObject({ code: "github_auto_merge_refused", message: plain });
    });

    it("refuses a PR that moved past the reviewed head before asking GitHub", async () => {
      const { api, bodies } = arming(() => Response.json({}));
      await expect(api.autoMerge(target, 7, { enable: true, method: "squash", headSha: "c".repeat(40) }))
        .rejects.toMatchObject({ code: "github_pr_changed" });
      expect(bodies).toHaveLength(0);
    });
  });

  it("marks required checks, lists unreported ones and names Actions runs", async () => {
    const run = (name: string, conclusion: string | null, slug: string) => ({
      name, status: conclusion ? "completed" : "in_progress", conclusion,
      details_url: null, html_url: null, started_at: null, completed_at: null, app: { slug },
    });
    const { api } = fixture((path) => {
      if (path === "/repositories/42") return Response.json(repository);
      if (path.includes("/check-runs"))
        return Response.json({
          total_count: 2,
          check_runs: [run("test", "failure", "github-actions"), run("CodeRabbit", "success", "coderabbitai")],
        });
      if (path.includes("/statuses")) return Response.json([]);
      if (path === "/repositories/42/branches/main")
        return Response.json({ protection: { required_status_checks: { contexts: ["test"], checks: [] } } });
      if (path.split("?")[0] === "/repositories/42/rules/branches/main")
        return Response.json([
          { type: "required_status_checks", parameters: { required_status_checks: [{ context: "Preview deployment" }] } },
        ]);
      return Response.json(pull);
    });
    const result = await api.checks(target, 7);
    expect(result.checks.map(({ name, required, rerunnable }) => ({ name, required, rerunnable }))).toEqual([
      { name: "test", required: true, rerunnable: true },
      { name: "CodeRabbit", required: false, rerunnable: false },
    ]);
    expect(result.expected).toEqual([{ name: "Preview deployment" }]);
  });
  it.each(["classic", "ruleset"])("leaves unconfirmed checks unknown when the %s read fails", async unreadable => {
    let outage = false;
    const { api } = fixture(path => {
      if (path === "/repositories/42") return Response.json(repository);
      if (path.includes("/check-runs")) return Response.json({ total_count: 1, check_runs: [{
        name: "build", status: "completed", conclusion: "failure", details_url: null, html_url: null,
        started_at: null, completed_at: null, app: { slug: "github-actions" },
      }] });
      if (path.includes("/statuses")) return Response.json(["lint", "extra"].map(context => ({
        context, state: "failure", target_url: null, description: null,
      })));
      if (path === "/repositories/42/branches/main")
        return outage && unreadable === "classic" ? new Response(null, { status: 403 })
          : Response.json({ protection: { required_status_checks: { contexts: ["lint", "classic pending"] } } });
      if (path.split("?")[0] === "/repositories/42/rules/branches/main")
        return outage && unreadable === "ruleset" ? new Response(null, { status: 403 })
          : Response.json([{ type: "required_status_checks", parameters: {
            required_status_checks: [{ context: "build" }, { context: "ruleset pending" }],
          } }]);
      return Response.json(pull);
    });
    expect((await api.checks(target, 7)).checks.map(row => row.required)).toEqual([true, true, false]);
    outage = true;
    const result = await api.checks(target, 7);
    const confirmed = unreadable === "classic" ? "build" : "lint";
    expect(result.checks.map(row => row.name)).toEqual(["build", "lint", "extra"]);
    expect(result.checks.find(row => row.name === confirmed)?.required).toBe(true);
    expect(result.expected).toEqual([{ name: unreadable === "classic" ? "ruleset pending" : "classic pending" }]);
    expect(result).not.toHaveProperty("partial");
    for (const row of result.checks.filter(row => row.name !== confirmed)) expect(row).not.toHaveProperty("required");
  });

  describe("branch rule coverage", () => {
    const required = (context: string) => ({ type: "required_status_checks", parameters: { required_status_checks: [{ context }] } });
    const classic = { protected: true, protection: { required_status_checks: { contexts: ["classic"] } } };
    const full = (size: number) => [required("first"), ...Array.from({ length: size - 1 }, () => ({ type: "deletion" }))];
    const read = (branch: object, rules: (page: number, size: number) => Response) => {
      const { api } = fixture(path => {
        if (path === "/repositories/42") return Response.json(repository);
        if (path.includes("/check-runs")) return Response.json({
          total_count: 1, check_runs: [{ name: "build", status: "completed", conclusion: "failure" }],
        });
        if (path.includes("/statuses")) return Response.json([]);
        if (path.endsWith("/branches/main") && !path.includes("/rules/")) return Response.json(branch);
        if (path.includes("/rules/branches/main")) {
          const params = new URL(path, "https://api.github.com").searchParams;
          return rules(Number(params.get("page") ?? 1), Number(params.get("per_page") ?? 30));
        }
        return Response.json(pull);
      });
      return api.checks(target, 7);
    };

    it("keeps a failed job required when its rule is on the second page", async () => {
      const result = await read(classic, (page, size) => Response.json(page === 1 ? full(size) : [required("build")]));
      expect(result.checks).toMatchObject([{ name: "build", required: true }]);
      expect(result.expected).toEqual([{ name: "classic" }, { name: "first" }]);
    });

    it.each(["refused", "limit"])("retains confirmed names and leaves other jobs unknown at a page %s", async reason => {
      const pages: number[] = [];
      const result = await read(classic, (page, size) => {
        pages.push(page);
        if (page > 1 && reason === "refused") return new Response(null, { status: 403 });
        return Response.json(page <= 5 ? full(size) : [required("build")]);
      });
      expect(result.expected).toEqual([{ name: "classic" }, { name: "first" }]);
      expect(result.checks[0]).not.toHaveProperty("required");
      expect(pages).toEqual(reason === "refused" ? [1, 2] : [1, 2, 3, 4, 5]);
    });

    it("allows one optional failure on an explicitly unprotected branch when rules are unreadable", async () => {
      const result = await read({ protected: false }, () => new Response(null, { status: 403 }));
      expect(result.checks).toMatchObject([{ name: "build", required: false }]);
      expect(result.expected).toEqual([]);
      const confirmed = await read({ protected: false }, () => Response.json([required("build")]));
      expect(confirmed.checks[0]?.required).toBe(true);
    });

    it("leaves incomplete rule definitions unknown even if the branch read says unprotected", async () => {
      const result = await read({ protected: false }, () => Response.json([
        required("first"), { type: "required_status_checks" },
      ]));
      expect(result.expected).toEqual([{ name: "first" }]);
      expect(result.checks[0]).not.toHaveProperty("required");
    });

    it("retains classic contexts when the sibling check list is unreadable", async () => {
      const result = await read({ protection: { required_status_checks: { contexts: ["classic"], checks: null } } },
        () => Response.json([]));
      expect(result.expected).toEqual([{ name: "classic" }]);
      expect(result.checks[0]).not.toHaveProperty("required");
    });

    it("keeps valid requirements beside malformed entries in either source", async () => {
      const result = await read({ protection: { required_status_checks: { contexts: ["classic"], checks: [{}] } } },
        () => Response.json([{ type: "required_status_checks", parameters: {
          required_status_checks: [{ context: "first" }, {}],
        } }]));
      expect(result.expected).toEqual([{ name: "classic" }, { name: "first" }]);
      expect(result.checks[0]).not.toHaveProperty("required");
    });

    it.each([undefined, {}, { required_status_checks: null }])("keeps missing definitions unknown (%j)", async parameters => {
      const result = await read(classic, () => Response.json([required("first"), { type: "required_status_checks", parameters }]));
      expect(result.expected).toEqual([{ name: "classic" }, { name: "first" }]);
      expect(result.checks[0]).not.toHaveProperty("required");
    });
  });

  describe("with a fine-grained token that GitHub refuses the Checks API", () => {
    const forbidden = () => Response.json({ message: "Resource not accessible by personal access token" }, { status: 403 });
    const job = (id: number, name: string, conclusion: string | null) => ({
      id, name, status: conclusion ? "completed" : "in_progress", conclusion, run_id: 1, steps: [],
      html_url: `https://github.com/new-owner/project/actions/runs/1/job/${id}`,
      started_at: "2026-01-01T00:00:00Z", completed_at: conclusion ? "2026-01-01T00:01:00Z" : null,
    });
    const paths: string[] = [];
    const tokenFixture = (overrides: (path: string) => Response | undefined = () => undefined, token = "github_pat_fixture") => {
      paths.length = 0;
      return fixture((path) => {
        paths.push(path);
        const override = overrides(path);
        if (override) return override;
        if (path === "/repositories/42") return Response.json(repository);
        if (path.includes("/check-runs")) return forbidden();
        if (path.startsWith("/repositories/42/actions/runs?"))
          return Response.json({ total_count: 2, workflow_runs: [{ id: 11, status: "completed" }, { id: 12, status: "in_progress" }] });
        if (path.startsWith("/repositories/42/actions/runs/11/jobs"))
          return Response.json({ total_count: 2, jobs: [job(101, "lint", "success"), job(103, "test", "failure")] });
        if (path.startsWith("/repositories/42/actions/runs/12/jobs"))
          return Response.json({ total_count: 1, jobs: [job(102, "build", null)] });
        if (path.includes("/statuses"))
          return Response.json([{ context: "ci/legacy", state: "success", target_url: null, description: null }]);
        if (path === "/repositories/42/branches/main")
          return Response.json({ protection: { required_status_checks: { contexts: ["test", "Preview deployment"], checks: [] } } });
        if (path.split("?")[0] === "/repositories/42/rules/branches/main") return Response.json([]);
        return Response.json(pull);
      }, token);
    };

    it("lists the commit's Actions jobs and statuses, and says the list is partial", async () => {
      const result = await tokenFixture().api.checks(target, 7, { partial: true });
      expect(paths).toContain(`/repositories/42/actions/runs?head_sha=${head}&per_page=30`);
      expect(result.checks).toEqual([
        { name: "test", checkRunId: 103, status: "completed", conclusion: "failure", required: true, rerunnable: true,
          detailsUrl: "https://github.com/new-owner/project/actions/runs/1/job/103",
          startedAt: Date.parse("2026-01-01T00:00:00Z"), completedAt: Date.parse("2026-01-01T00:01:00Z") },
        expect.objectContaining({ name: "build", checkRunId: 102, status: "in_progress", conclusion: null, completedAt: null }),
        expect.objectContaining({ name: "lint", checkRunId: 101, conclusion: "success", required: false }),
        expect.objectContaining({ name: "ci/legacy", conclusion: "success", required: false }),
      ]);
      expect(result).toMatchObject({ total: 4, passed: 2, failed: 1, pending: 1 });
      expect(result.partial).toEqual({ refused: [], unseen: ["Preview deployment"] });
      expect(result).not.toHaveProperty("expected");
    });

    it("names the permissions that would show more", async () => {
      const { api } = tokenFixture((path) =>
        path.includes("/actions/") || path.includes("/statuses") ? forbidden() : undefined);
      const result = await api.checks(target, 7, { partial: true });
      expect(result.checks).toEqual([]);
      expect(result.partial).toEqual({ refused: ["actions", "statuses"], unseen: ["test", "Preview deployment"] });
    });

    it("keeps the refusal for a reader that can't tell a partial list from a whole one", async () => {
      await expect(tokenFixture().api.checks(target, 7)).rejects.toMatchObject({ code: "github_cloud_access_denied" });
      expect(paths.some((path) => path.includes("/actions/"))).toBe(false);
    });

    it("reads every job of a large run", async () => {
      const { api } = tokenFixture((path) => {
        if (!path.startsWith("/repositories/42/actions/runs/11/jobs")) return undefined;
        const page = new URL(path, "https://api.github.com").searchParams.get("page");
        return Response.json({ jobs: page === "1" ? Array.from({ length: 100 }, (_, i) => job(200 + i, `shard ${i}`, "success")) : [job(300, "report", "success")] });
      });
      expect((await api.checks(target, 7, { partial: true })).total).toBe(103);
    });

    it("keeps the whole list when GitHub allows it, as it does in a public repository", async () => {
      const { api } = tokenFixture((path) =>
        path.includes("/check-runs") ? Response.json({ total_count: 0, check_runs: [] }) : undefined);
      const result = await api.checks(target, 7, { partial: true });
      expect(result).not.toHaveProperty("partial");
      expect(result.expected).toEqual([{ name: "test" }, { name: "Preview deployment" }]);
      expect(paths.some((path) => path.includes("/actions/"))).toBe(false);
    });

    it("still fails for an outage, an organization sign-in and a refusal to any other connection", async () => {
      const outage = tokenFixture((path) => path.includes("/actions/runs/12/jobs") ? new Response(null, { status: 502 }) : undefined);
      await expect(outage.api.checks(target, 7, { partial: true })).rejects.toMatchObject({ code: "github_unavailable" });
      const signIn = tokenFixture((path) =>
        path.includes("/check-runs") ? new Response(null, { status: 403, headers: { "x-github-sso": "required; url=https://github.com/" } }) : undefined);
      await expect(signIn.api.checks(target, 7, { partial: true })).rejects.toMatchObject({ code: "github_sso_required" });
      const app = tokenFixture(undefined, "synthetic-user-token");
      await expect(app.api.checks(target, 7, { partial: true })).rejects.toMatchObject({ code: "github_cloud_access_denied" });
      expect(paths.some((path) => path.includes("/actions/"))).toBe(false);
    });
  });

  it("carries a plain-text reason only for runs that failed, were cancelled, timed out or failed to start", async () => {
    const run = (name: string, conclusion: string, output?: unknown) => ({
      name, status: "completed", conclusion, details_url: null, html_url: null, started_at: null, completed_at: null,
      app: { slug: "github-actions" }, ...(output === undefined ? {} : { output }),
    });
    const { api } = fixture((path) => {
      if (path === "/repositories/42") return Response.json(repository);
      if (path.includes("/check-runs"))
        return Response.json({
          total_count: 6,
          check_runs: [
            run("test", "failure", { title: "Tests **failed**", summary: "## Summary\n\n- `3` <b>failing</b> in [run](https://example.test/run)" }),
            run("lint", "success", { title: "Lint passed", summary: "All good" }),
            run("deploy", "startup_failure", { title: null, summary: "The job was not started   because the runner label is unknown." }),
            run("e2e", "cancelled", { title: null, summary: null }),
            run("build", "timed_out"),
            run("huge", "failure", { title: 1, summary: "x".repeat(70_000) }),
          ],
        });
      if (path.includes("/statuses")) return Response.json([]);
      if (path.includes("/branches/")) return new Response(null, { status: 404 });
      return Response.json(pull);
    });
    const result = await api.checks(target, 7);
    expect(Object.fromEntries(result.checks.map((check) => [check.name, check.reason]))).toEqual({
      test: "Tests failed\nSummary 3 failing in run",
      lint: undefined,
      deploy: "The job was not started because the runner label is unknown.",
      e2e: undefined,
      build: undefined,
      huge: `${"x".repeat(499)}…`,
    });
    expect(result.checks.find((check) => check.name === "lint")).not.toHaveProperty("reason");
    expect(result.failed).toBe(5);
  });

  it("names each check run so its annotations can be read", async () => {
    const { api } = fixture((path) => {
      if (path === "/repositories/42") return Response.json(repository);
      if (path.includes("/check-runs"))
        return Response.json({ total_count: 1, check_runs: [{ id: 9001, name: "test", status: "completed", conclusion: "failure",
          details_url: null, html_url: null, started_at: null, completed_at: null, app: { slug: "github-actions" } }] });
      if (path.includes("/statuses"))
        return Response.json([{ context: "ci/legacy", state: "failure", target_url: null, description: null }]);
      if (path.includes("/branches/")) return new Response(null, { status: 404 });
      return Response.json(pull);
    });
    const result = await api.checks(target, 7);
    expect(result.checks.map(({ name, checkRunId }) => [name, checkRunId])).toEqual([["test", 9001], ["ci/legacy", undefined]]);
  });

  it("reads a failed check run's first page of annotations as one reason, for the workspace branch's PR", async () => {
    const paths: string[] = [];
    const { api } = fixture((path) => {
      paths.push(path);
      if (path === "/repositories/42") return Response.json(repository);
      if (path.startsWith("/repositories/42/check-runs/9001/annotations"))
        return Response.json([
          { path: ".github", annotation_level: "notice", title: null, message: "Cache restored", raw_details: null },
          { path: ".github", annotation_level: "failure", title: "", message: "Process completed with exit code 1." },
          { path: ".github", annotation_level: "failure", title: "", message: "Process completed with exit code 1." },
        ]);
      if (path.startsWith("/repositories/42/check-runs/9002/annotations")) return Response.json([]);
      return Response.json(pull);
    });
    await expect(api.checkAnnotations(target, 7, 9001)).resolves.toEqual({
      reason: "Process completed with exit code 1.\nCache restored",
    });
    expect(paths).toContain("/repositories/42/pulls/7");
    expect(paths).toContain("/repositories/42/check-runs/9001/annotations?per_page=50");
    await expect(api.checkAnnotations(target, 7, 9002)).resolves.toEqual({ reason: null });
    await expect(api.checkAnnotations(target, 7, 0)).rejects.toMatchObject({ status: 422 });
  });

  it("reads a job log through GitHub's redirect, keeping its end, and refuses an odd storage address", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    let location = "https://logs.example.test/job/9001?sig=synthetic";
    const respond = (url: string) => {
      const parsed = new URL(url);
      if (parsed.hostname === "logs.example.test") return new Response("line one\nline two\n");
      if (parsed.pathname === "/repositories/42") return Response.json(repository);
      if (parsed.pathname === "/repositories/42/actions/jobs/9001/logs") return new Response(null, { status: 302, headers: { location } });
      if (parsed.pathname === "/repositories/42/actions/jobs/9002/logs") return new Response(null, { status: 404 });
      return Response.json(pull);
    };
    const api = new CloudGithubApi({
      apiBaseUrl: "https://api.github.com", token: "synthetic-user-token", assertCurrent: async () => {},
      fetch: vi.fn(async (url: string | URL | Request, init?: RequestInit) => { seen.push({ url: String(url), init: init ?? {} }); return respond(String(url)); }),
    });
    await expect(api.checkLog(target, 7, 9001)).resolves.toEqual({ log: "line one\nline two\n", truncated: false });
    const asked = seen.find(({ url }) => url.endsWith("/actions/jobs/9001/logs"))!;
    expect(asked.init.redirect).toBe("manual");
    const stored = seen.find(({ url }) => url.startsWith("https://logs.example.test/"))!;
    expect(stored.init.redirect).toBe("error");
    expect(new Headers(stored.init.headers).has("authorization")).toBe(false);
    await expect(api.checkLog(target, 7, 9002)).rejects.toMatchObject({ status: 404 });
    location = "http://logs.example.test/job/9001";
    await expect(api.checkLog(target, 7, 9001)).rejects.toMatchObject({ code: "github_unavailable" });
    location = "https://user:secret@logs.example.test/job/9001";
    await expect(api.checkLog(target, 7, 9001)).rejects.toMatchObject({ code: "github_unavailable" });
    await expect(api.checkLog(target, 7, 0)).rejects.toMatchObject({ status: 422 });
  });

  it("reads no annotations for a PR that isn't the workspace branch's", async () => {
    const paths: string[] = [];
    const { api } = fixture((path) => {
      paths.push(path);
      if (path === "/repositories/42") return Response.json(repository);
      return Response.json({ ...pull, head: { ...pull.head, ref: "other" } });
    });
    await expect(api.checkAnnotations(target, 7, 9001)).rejects.toMatchObject({ code: "github_pr_identity_changed" });
    expect(paths.some((path) => path.includes("/annotations"))).toBe(false);
  });

  it("keeps the checks when the base branch's requirements cannot be read", async () => {
    const { api } = fixture((path) => {
      if (path === "/repositories/42") return Response.json(repository);
      if (path.includes("/check-runs")) return Response.json({ total_count: 0, check_runs: [] });
      if (path.includes("/statuses")) return Response.json([]);
      if (path.includes("/branches/") ) return new Response(null, { status: 404 });
      return Response.json(pull);
    });
    const result = await api.checks(target, 7);
    expect(result).not.toHaveProperty("expected");
  });

  it("counts a required deployment status that GitHub has already reported", async () => {
    const { api } = fixture((path) => {
      if (path === "/repositories/42") return Response.json(repository);
      if (path.includes("/check-runs")) return Response.json({ total_count: 0, check_runs: [] });
      if (path.includes("/statuses")) return Response.json([
        { context: "Preview deployment", state: "success", target_url: null, description: null },
      ]);
      if (path.includes("/rules/branches/")) return Response.json([]);
      if (path.includes("/branches/"))
        return Response.json({ protection: { required_status_checks: { contexts: ["Preview deployment"] } } });
      return Response.json(pull);
    });
    const result = await api.checks(target, 7);
    expect(result.expected).toEqual([]);
    expect(result.deployments).toMatchObject([{ environment: "Preview deployment", state: "success" }]);
    expect(result.checks).toMatchObject([{ name: "Preview deployment", required: true, conclusion: "success" }]);
  });
  it("adds the head commit's GitHub deployments without repeating a deployment status", async () => {
    let asked: unknown;
    const deployments = (oid: string) => Response.json({ data: { node: { commits: { nodes: [{ commit: { oid, deployments: { nodes: [
      { environment: "staging", state: "ACTIVE", description: null,
        latestStatus: { state: "SUCCESS", environmentUrl: "https://staging.example.test", description: "Deployed" } },
      { environment: "staging", state: "INACTIVE", description: null, latestStatus: { state: "INACTIVE", environmentUrl: null, description: null } },
      { environment: "Preview deployment", state: "ACTIVE", description: null, latestStatus: { state: "SUCCESS", environmentUrl: null, description: null } },
      { environment: "docs", state: "WAITING", description: null, latestStatus: { state: "WAITING", environmentUrl: "javascript:alert(1)", description: null } },
    ] } } }] } } } });
    let headOid = head;
    const { api } = fixture((path, init) => {
      if (path === "/repositories/42") return Response.json(repository);
      if (path === "/graphql") { asked = JSON.parse(String(init.body)); return deployments(headOid); }
      if (path.includes("/check-runs")) return Response.json({ total_count: 0, check_runs: [] });
      if (path.includes("/statuses")) return Response.json([
        { context: "Preview deployment", state: "success", target_url: "https://preview.example.test", description: null },
      ]);
      if (path.includes("/branches/")) return new Response(null, { status: 404 });
      return Response.json(pull);
    });
    const result = await api.checks(target, 7);
    expect(asked).toMatchObject({ variables: { id: "PR_example" } });
    expect(result.deployments).toEqual([
      { environment: "Preview deployment", state: "success", description: null, url: "https://preview.example.test" },
      { environment: "staging", state: "success", description: "Deployed", url: "https://staging.example.test" },
      { environment: "docs", state: "waiting", description: null, url: null },
    ]);
    headOid = "c".repeat(40);
    expect((await api.checks(target, 7)).deployments.map((d) => d.environment)).toEqual(["Preview deployment"]);
  });

  it("keeps the checks when the head commit's GitHub deployments cannot be read", async () => {
    const { api } = fixture((path) => {
      if (path === "/repositories/42") return Response.json(repository);
      if (path === "/graphql") return Response.json({ data: { node: { commits: { nodes: [{ commit: { oid: head, deployments: null } }] } } },
        errors: [{ type: "FORBIDDEN", message: "Resource not accessible by integration" }] });
      if (path.includes("/check-runs")) return Response.json({ total_count: 0, check_runs: [] });
      if (path.includes("/statuses")) return Response.json([]);
      if (path.includes("/branches/")) return new Response(null, { status: 404 });
      return Response.json(pull);
    });
    await expect(api.checks(target, 7)).resolves.toMatchObject({ deployments: [] });
  });

  it("re-runs the failed Actions runs of the head it was asked about", async () => {
    const posted: string[] = [];
    const { api } = fixture((path, init) => {
      if (path === "/repositories/42") return Response.json({ ...repository, permissions: { push: true } });
      if (path.startsWith("/repositories/42/actions/runs?"))
        return Response.json({
          workflow_runs: [
            { id: 11, head_sha: head, status: "completed", conclusion: "failure" },
            { id: 12, head_sha: head, status: "completed", conclusion: "success" },
            { id: 13, head_sha: head, status: "in_progress", conclusion: null },
          ],
        });
      if (init.method === "POST") {
        posted.push(path);
        return new Response(null, { status: 201 });
      }
      return Response.json(pull);
    });
    await expect(api.rerunFailed(target, 7, head)).resolves.toEqual({ rerun: 1 });
    expect(posted).toEqual(["/repositories/42/actions/runs/11/rerun-failed-jobs"]);
    await expect(api.rerunFailed(target, 7, "c".repeat(40))).rejects.toMatchObject({ code: "github_pr_changed" });
    expect(posted).toHaveLength(1);
  });
  it("counts the runs that restarted when GitHub refuses one, and fails only when it refuses all", async () => {
    let refuse = new Set([11]);
    const { api } = fixture((path, init) => {
      if (path === "/repositories/42") return Response.json({ ...repository, permissions: { push: true } });
      if (path.startsWith("/repositories/42/actions/runs?"))
        return Response.json({
          workflow_runs: [
            { id: 11, head_sha: head, status: "completed", conclusion: "failure" },
            { id: 13, head_sha: head, status: "completed", conclusion: "timed_out" },
          ],
        });
      if (init.method === "POST") {
        const id = Number(/runs\/(\d+)\//.exec(path)?.[1]);
        return refuse.has(id)
          ? Response.json({ message: "This workflow run cannot be rerun" }, { status: 403 })
          : new Response(null, { status: 201 });
      }
      return Response.json(pull);
    });
    await expect(api.rerunFailed(target, 7, head)).resolves.toEqual({ rerun: 1 });
    refuse = new Set([11, 13]);
    await expect(api.rerunFailed(target, 7, head)).rejects.toBeTruthy();
  });
  it("names each commit's combined check result and keeps the list when that read fails", async () => {
    const rows = ["1", "2"].map((ch) => ({
      sha: ch.repeat(40), author: null,
      commit: { message: "Change", author: { name: "Octo", date: "2026-01-01T00:00:00Z" }, committer: null },
    }));
    let graphqlDown = false;
    const { api } = fixture((path) => {
      if (path === "/repositories/42") return Response.json(repository);
      if (path.includes("/commits")) return Response.json(rows);
      if (path === "/graphql") return graphqlDown ? new Response(null, { status: 502 }) : Response.json({ data: { node: {
        id: pull.node_id,
        commits: { nodes: [
          { commit: { oid: "1".repeat(40), statusCheckRollup: { state: "ERROR" } } },
          { commit: { oid: "2".repeat(40), statusCheckRollup: { state: "EXPECTED" } } },
        ] },
      } } });
      return Response.json(pull);
    });
    expect((await api.commits(target, 7)).map(({ checks }) => checks)).toEqual(["failed", "pending"]);
    graphqlDown = true;
    expect((await api.commits(target, 7)).map(({ checks }) => checks)).toEqual([null, null]);
  });
  it("keeps checks from an old head out of a refreshed PR", async () => {
    let reads = 0;
    const { api } = fixture((path) => {
      if (path === "/repositories/42") return Response.json(repository);
      if (path.includes("/check-runs"))
        return Response.json({ check_runs: [], total_count: 0 });
      if (path.includes("/statuses")) return Response.json([]);
      return Response.json(
        ++reads === 1
          ? pull
          : { ...pull, head: { ...pull.head, sha: "c".repeat(40) } },
      );
    });
    await expect(api.checks(target, 7)).rejects.toMatchObject({
      code: "github_pr_changed",
    });
  });
  it("reads reviews, comments, commits and a PR opened, reviewed or assigned to GitHub App bots", async () => {
    const bot = (login: string) => ({ login, avatar_url: "https://avatars.githubusercontent.com/in/347564?v=4" });
    const opened = { ...pull, user: bot("renovate[bot]"), requested_reviewers: [bot("copilot-reviewer[bot]")], assignees: [bot("copilot-swe-agent[bot]")] };
    const { api } = fixture((path) => {
      if (path === "/repositories/42") return Response.json(repository);
      if (path.startsWith("/repositories/42/pulls/7/reviews")) return Response.json([{ id: 5, user: bot("coderabbitai[bot]"), body: "Looks fine",
        html_url: "https://github.com/new-owner/project/pull/7#pullrequestreview-5", state: "COMMENTED", submitted_at: "2026-01-03T00:00:00Z" }]);
      if (path.startsWith("/repositories/42/issues/7/comments")) return Response.json([{ id: 6, user: bot("coderabbitai[bot]"), body: "Summary",
        html_url: "https://github.com/new-owner/project/pull/7#issuecomment-6", created_at: "2026-01-02T12:00:00Z", updated_at: "2026-01-02T13:00:00Z" }]);
      if (path.startsWith("/repositories/42/pulls/7/commits")) return Response.json([{ sha: "1".repeat(40), author: bot("dependabot[bot]"),
        commit: { message: "Bump", author: { name: "dependabot[bot]", date: "2026-01-01T00:00:00Z" }, committer: null } }]);
      if (path === "/graphql") return new Response(null, { status: 502 });
      return Response.json(opened);
    });
    expect((await api.reviews(target, 7)).map(({ kind, author, editedAt }) => [kind, author, editedAt])).toEqual([
      ["comment", "coderabbitai[bot]", Date.parse("2026-01-02T13:00:00Z")], ["review", "coderabbitai[bot]", null]]);
    expect((await api.commits(target, 7))[0]).toMatchObject({ authorLogin: "dependabot[bot]", authorName: "dependabot[bot]" });
    expect(await api.get(target, 7)).toMatchObject({ authorLogin: "renovate[bot]", requestedReviewers: [{ login: "copilot-reviewer[bot]" }],
      assignees: [{ login: "copilot-swe-agent[bot]" }] });
  });

  it("still refuses an author login GitHub never issues", async () => {
    const { api } = fixture((path) => {
      if (path === "/repositories/42") return Response.json(repository);
      return Response.json({ ...pull, user: { login: "../[bot]" } });
    });
    await expect(api.get(target, 7)).rejects.toMatchObject({ code: "github_invalid_response" });
  });
});
