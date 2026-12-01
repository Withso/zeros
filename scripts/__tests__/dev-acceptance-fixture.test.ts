import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { executeDevFixturePr } from "../../apps/control-plane/src/cloud/dev-github-pr.js";
import { fullStages, runFullScenario } from "../dev-acceptance/full.mjs";
const fixtureAction = createRequire(import.meta.url)("../dev-acceptance/renderer-fixture.cjs");

const git = async (path: string, ...args: string[]) =>
  (await promisify(execFile)("git", ["-C", path, ...args])).stdout.trim();

it("uses the full runner and renderer validators for a real fixture Git checkout, push and draft PR", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zeros-fixture-runner-"));
  try {
    const id = "ghfix001", repository = "zeros-dev-tester-1/zd-fixture-1";
    const run = { branch: `zd-${id}-87abc123555545558555555555555555`, baseBranch: "main",
      repository, repositoryId: 19, capability: "d".repeat(64), expiresAt: Date.now() + 60_000 };
    const workspaceId = "aaaaaaaa-1234-4123-8123-012345678abc", organizationId = "bbbbbbbb-1234-4123-8123-012345678abc";
    const remote = join(directory, "remote.git"), checkout = join(directory, "checkout");
    const marker = "a".repeat(24);
    await git(directory, "init", "--bare", "--initial-branch=main", remote);
    await git(directory, "clone", remote, checkout);
    await git(checkout, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-m", "base");
    await git(checkout, "push", "origin", "main");
    await git(checkout, "push", "origin", "main:refs/heads/unrelated");
    const base = await git(checkout, "rev-parse", "HEAD");
    await git(checkout, "switch", "-c", run.branch);
    const context = { workspaceId, organizationId, creatorUserId: "creator", repository, repositoryId: "19",
      branch: run.branch, baseBranch: run.baseBranch, headSha: base, revision: "1" };
    let authority: Awaited<ReturnType<typeof executeDevFixturePr>>["authority"] | undefined;
    const repo = { id: 19, full_name: repository, private: true };
    let state: "open" | "closed" | undefined;
    const requests: string[] = [];
    const pr = async (op: string, params: object) => {
      const value = await executeDevFixturePr({ async pullRequests(_receipt, action, body) {
        requests.push(action);
        const head = await git(remote, "rev-parse", run.branch);
        if (action === "pr-open") {
          expect(body).toMatchObject({ title: `Zeros Dev fixture ${marker}`, headSha: head });
          state = "open";
        } else if (action === "pr-close") {
          expect(body).toEqual({ number: 1, headSha: head, baseSha: base });
          state = "closed";
        }
        const pull = { number: 1, html_url: `https://github.com/${repository}/pull/1`,
          title: `Zeros Dev fixture ${marker}`, body: "Dev acceptance fixture.", state, draft: true,
          user: { login: "zeros-dev-tester-1" }, merged_at: null, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
          head: { ref: run.branch, sha: head, repo }, base: { ref: run.baseBranch, sha: base, repo } };
        return action === "pr-list" ? state ? [pull] : [] : pull;
      } }, run, context, { op, params, ...(op === "gh.prSync" ? {} : { expected: authority }) },
      async () => {}, async () => {});
      authority = value.authority;
      return value.result;
    };
    const modules: Record<string, unknown> = {
      "active-bridge": { getActiveBridge: () => ({}) },
      "cloud-workspace-key": { cloudWorkspaceKey: () => workspaceId },
      "active-workspace-folder": { getActiveWorkspaceFolder: () => workspaceId },
      "cloud-workspace-catalog": { cloudWorkspaceDocument: () => ({
        status: "ready", sharing: { viewerRole: "creator" }, capabilities: { canWrite: true },
        repository: { forge: "github", owner: "zeros-dev-tester-1", name: "zd-fixture-1" },
        github: { branch: run.branch, baseBranch: run.baseBranch },
      }) },
      "workspace-bridge": {
        async bridgeGitCommit(_bridge: unknown, input: { files: string[]; message: string }) {
          await git(checkout, "add", ...input.files);
          await git(checkout, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", input.message);
          return { branch: await git(checkout, "branch", "--show-current"), sha: await git(checkout, "rev-parse", "HEAD") };
        },
        async workspaceOp(_bridge: unknown, op: string, input: { branch: string; baseBranch: string }) {
          expect(op).toBe("workspace.prepareGithub");
          expect(input).toMatchObject({ branch: run.branch, baseBranch: run.baseBranch });
          await git(checkout, "push", "origin", "HEAD:refs/heads/" + input.branch);
          context.headSha = await git(checkout, "rev-parse", "HEAD");
          return { branch: run.branch, baseBranch: run.baseBranch, headSha: context.headSha };
        },
        bridgeGhPrCreate: (_bridge: unknown, { title, body, draft }: { title: string; body: string; draft: boolean }) =>
          pr("gh.prCreate", { title, body, draft }),
      },
      "cloud-github-pr": { requestCloudGithubPr: (_target: unknown, op: string, params: object) => pr(op, params),
        cloudGithubPrAuthority: () => authority },
    };
    // The desktop compiles this exact function in the renderer. Replace its module loader
    // with bridge doubles so the runner can execute it without a native app or live services.
    const execute = new Function("loadRendererModule", `return (${fixtureAction.toString().replaceAll("await import(", "await loadRendererModule(")})`)(
      (path: string) => modules[path.split("/").at(-1)!.replace(/\.ts$/, "")],
    ) as (action: string, value: object) => Promise<unknown>;
    const fixture = { workspaceId, organizationId, repository, branch: run.branch, baseBranch: run.baseBranch, marker, commit: "" };
    await expect(execute("commit", { ...fixture, branch: "zr-1234abcd-other" })).resolves.toBeNull();
    const steps = Object.fromEntries(fullStages.map(name => [name, { status: "unverified", reason: "prerequisite_not_completed" }]));
    const errors = new Map<string, unknown>();
    await runFullScenario({
      id, target: {}, cloudWorkspace: "Fixture", report: { steps }, Unverified: Error, signal: undefined,
      gateway: { seedSharedWorkspace: async () => fixture },
      async step(name: string, reason: string, action: () => Promise<unknown>) {
        try { const value = await action(); steps[name] = { status: "passed", reason }; return value; }
        catch (error) { steps[name] = { status: "failed", reason }; errors.set(name, error); throw error; }
      },
      desktop: {
        proGrant: async () => true, organization: async () => ({ id: organizationId }),
        sharedWorkspace: async (_organization: unknown, scope: object) => {
          expect(scope).toEqual({ workspaceId, repository, branch: run.branch, baseBranch: run.baseBranch });
          return fixture;
        },
        reconnect: async () => {},
        editFile: () => writeFile(join(checkout, `zd-acceptance-${marker}.txt`), "synthetic fixture"),
        terminal: async () => {},
        async commit() { fixture.commit = String(await execute("commit", fixture)); },
        async push() { expect(await execute("push", fixture)).toBe(true); },
        async openPr() { expect(await execute("pr-open", fixture)).toBe(true); },
        async closePr() { expect(await execute("pr-close", fixture)).toBe(true); },
      },
    });
    for (const stage of ["shared_workspace", "commit", "push", "pr_open", "pr_close"])
      expect(steps[stage]?.status, `${stage}: ${String(errors.get(stage) ?? "did not run")}`).toBe("passed");
    expect(state).toBe("closed");
    expect(requests).toEqual(["pr-list", "pr-open", "pr-list", "pr-close"]);
    expect(await git(remote, "rev-parse", "main")).toBe(base);
    expect(await git(remote, "rev-parse", "unrelated")).toBe(base);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
