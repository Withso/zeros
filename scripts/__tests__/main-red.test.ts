import { readFileSync } from "node:fs";
import path from "node:path";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";
import { failedTests, updateMainRed } from "../ci/main-red.mjs";

const RED_SHA = "a".repeat(40), NEXT_SHA = "b".repeat(40), OLD_SHA = "c".repeat(40);
const run = (patch: Record<string, unknown> = {}) => ({ id: 7, head_sha: RED_SHA, conclusion: "failure", event: "push",
  head_branch: "main", html_url: "https://github.com/Withso/zeros/actions/runs/7", ...patch });

function fakeApi(issues: any[] = [], compare: Record<string, string> = {}) {
  const writes: [string, string, any][] = [];
  const api = async (method: string, route: string, body?: any) => {
    if (method !== "GET") { writes.push([method, route, body]); return method === "POST" && route === "/issues" ? { number: 55 } : {}; }
    if (route.startsWith("/issues?")) return issues;
    if (route.startsWith("/actions/runs/7/jobs")) return { jobs: [
      { name: "tests-ui-smoke (2/3)", conclusion: "failure", html_url: "https://github.com/x/job/1" },
      { name: "build", conclusion: "success", html_url: "https://github.com/x/job/2" }] };
    if (route.startsWith("/compare/")) return { status: compare[route] ?? "behind" };
    throw new Error(`unexpected ${route}`);
  };
  return { api, writes };
}
const openIssue = (sha: string) => ({ number: 42, title: `main is red at ${sha.slice(0, 12)}`, body: `<!-- main-red-sha: ${sha} -->\nold` });

describe("main red alert", () => {
  it("opens one issue naming the commit and its failed jobs", async () => {
    const { api, writes } = fakeApi();
    expect(await updateMainRed({ api, run: run(), log: () => {} })).toBe("opened");
    expect(writes).toHaveLength(1);
    const [method, route, body] = writes[0];
    expect([method, route]).toEqual(["POST", "/issues"]);
    expect(body.title).toBe(`main is red at ${RED_SHA.slice(0, 12)}`);
    expect(body.body).toContain("tests-ui-smoke (2/3)");
    expect(body.body).not.toContain("[build]");
  });

  it("refreshes the existing issue for a newer red commit instead of opening another", async () => {
    const { api, writes } = fakeApi([openIssue(RED_SHA)], { [`/compare/${RED_SHA}...${NEXT_SHA}`]: "ahead" });
    expect(await updateMainRed({ api, run: run({ head_sha: NEXT_SHA }), log: () => {} })).toBe("refreshed");
    expect(writes).toEqual([["PATCH", "/issues/42", expect.objectContaining({ title: `main is red at ${NEXT_SHA.slice(0, 12)}` })]]);
  });

  it("closes the issue on a green push at or after the red commit", async () => {
    const { api, writes } = fakeApi([openIssue(RED_SHA)], { [`/compare/${RED_SHA}...${NEXT_SHA}`]: "ahead" });
    expect(await updateMainRed({ api, run: run({ head_sha: NEXT_SHA, conclusion: "success" }), log: () => {} })).toBe("closed");
    expect(writes.at(-1)).toEqual(["PATCH", "/issues/42", { state: "closed", state_reason: "completed" }]);
  });

  it("ignores an older commit's green or red run that finishes late", async () => {
    for (const conclusion of ["success", "failure"]) {
      const { api, writes } = fakeApi([openIssue(RED_SHA)], { [`/compare/${RED_SHA}...${OLD_SHA}`]: "behind" });
      expect(await updateMainRed({ api, run: run({ head_sha: OLD_SHA, conclusion }), log: () => {} })).toMatch(/^older-/);
      expect(writes).toEqual([]);
    }
  });

  it.each([{ event: "pull_request" }, { head_branch: "release/1.2.3" }, { conclusion: "cancelled" }])("leaves issues alone for %j", async (patch) => {
    const { api, writes } = fakeApi([openIssue(RED_SHA)]);
    await updateMainRed({ api, run: run(patch), log: () => {} });
    expect(writes).toEqual([]);
  });

  const URL = "https://github.com/Withso/zeros/actions/runs/7";
  const job = (id: number, name: string, step = "", conclusion = "failure") => ({ id, name, conclusion, html_url: `https://github.com/x/job/${id}`,
    steps: [{ name: "Checkout", conclusion: "success" }, ...(step ? [{ name: step, conclusion: "failure" }, { name: "Secret scan (tracked files)", conclusion: "skipped" }] : [])] });
  const VITEST = job(1, "tests-vitest (2/4)", "Run vitest suite"), SERVER = job(2, "control-plane database (4)", "Control-plane tests (migrations + auth/invite contracts)"),
    SMOKE = job(3, "tests-ui-smoke (1/3)", "Run composer UI smoke shard");
  const TEST = job(4, "test", "Enforce the test result"), GATE = job(5, "alpha-gate", "Enforce the Alpha gate results"),
    PLANE = job(6, "control plane", "Enforce control-plane results"), SMOKES = job(7, "ui-smoke (composer)", "Enforce composer UI smoke result");
  const vitestLog = (...names: string[]) => ["\u001b[31m FAIL \u001b[39m printed by a test itself", "⎯⎯⎯ Failed Tests 1 ⎯⎯⎯", "",
    ...names.flatMap((name) => [`\u001b[41m\u001b[1m FAIL \u001b[22m\u001b[49m ${name}`, "Error: Hook timed out", ` FAIL  ${name}`])]
    .map((line) => `2026-12-25T11:23:23.3219595Z ${line}`).join("\n");
  const smokeLog = (last: string) => ["ui-smoke-composer: retrying team-sharing in a fresh page after: x", "ExpectError: x",
    "    at runTeamSharingSmoke (/home/runner/work/zeros/zeros/scripts/ui-smoke-team-sharing.mjs:31:3)",
    "    at async file:///home/runner/work/zeros/zeros/scripts/ui-smoke-composer.mjs:204:3 {", last].join("\n");
  const LOGS: Record<number, string> = { 1: vitestLog("a.test.ts > says no"), 2: vitestLog("src/b.integration.test.ts > closes the row"),
    3: smokeLog("ui-smoke-composer (shard 1/3): 1 failure(s): harness run crashed") };

  function world({ jobs, logs = LOGS, head = RED_SHA, issues = [], refuse = false }: { jobs: any[]; logs?: Record<number, string>; head?: string; issues?: any[]; refuse?: boolean }) {
    const writes: [string, string, any][] = [];
    const api = async (method: string, route: string, body?: any): Promise<any> => {
      if (method !== "GET") {
        if (refuse && route.endsWith("/rerun-failed-jobs")) throw new Error("403");
        writes.push([method, route, body]);
        return { number: 55 };
      }
      if (route.startsWith("/issues?state=open")) return issues.filter((issue) => issue.state !== "closed");
      if (route.startsWith("/issues?state=all&creator=github-actions%5Bbot%5D&since=2026-12-18T")) return issues;
      if (route.startsWith("/actions/runs/7/jobs")) return { jobs };
      const log = /^\/actions\/jobs\/(\d+)\/logs$/.exec(route);
      if (log) return logs[Number(log[1])];
      if (route === "/commits/main") return { sha: head };
      if (route.startsWith("/compare/")) return { status: "behind" };
      throw new Error(`unexpected ${route}`);
    };
    const update = (patch: Record<string, unknown> = {}) =>
      updateMainRed({ api, run: run({ run_attempt: 1, ...patch }), log: () => {}, now: () => Date.parse("2026-12-25T12:00:00Z") });
    return { update, writes, repeats: () => writes.filter(([, route]) => route === "/actions/runs/7/rerun-failed-jobs").length };
  }

  it("repeats the failed jobs once when only tests failed, and names those tests in the issue", async () => {
    const { update, writes, repeats } = world({ jobs: [VITEST, SERVER, SMOKE, TEST, PLANE, SMOKES, GATE] });
    expect(await update()).toBe("opened");
    expect(repeats()).toBe(1);
    const body = writes.at(-1)![2].body;
    expect(body).toContain("Only tests failed, so these jobs run once more.");
    for (const name of ["a.test.ts > says no", "src/b.integration.test.ts > closes the row", "scripts/ui-smoke-team-sharing.mjs"])
      expect(body).toContain(`- \`${name}\` at [${RED_SHA.slice(0, 12)}](${URL})`);
    expect(body).not.toContain("printed by a test itself");
  });

  it.each([
    ["the repeat itself failed", [VITEST, TEST, GATE], { run_attempt: 2 }, {}],
    ["the run timed out", [VITEST, TEST, GATE], { conclusion: "timed_out" }, {}],
    ["main has moved on", [VITEST, TEST, GATE], {}, { head: NEXT_SHA }],
    ["another job failed too", [VITEST, TEST, GATE, job(8, "secret scan (PR commit range)", "gitleaks")], {}, {}],
    ["the Alpha gate is green, so its release is publishing already", [SMOKE, SMOKES], {}, {}],
    ["a job was cancelled", [VITEST, TEST, GATE, job(8, "tests-vitest (3/4)", "", "cancelled")], {}, {}],
    ["a guard of the test job failed", [job(1, "tests-vitest (1/4)", "Secret scan (tracked files)"), TEST, GATE], {}, {}],
    ["a job failed before its tests", [job(2, "control-plane database (3)", "Setup pnpm"), PLANE, GATE], {}, {}],
    ["only a summing job failed", [GATE], {}, {}],
    ["a summing job failed without its own tests", [VITEST, TEST, PLANE, GATE], {}, {}],
    ["the log names no test", [VITEST, TEST, GATE], {}, { logs: { 1: "Process completed with exit code 1." } }],
    ["a migration's test failed", [SERVER, PLANE, GATE], {}, { logs: { 2: vitestLog("src/db/migrations.test.ts > runs every step") } }],
  ])("doesn't repeat when %s", async (_, jobs, patch, setup) => {
    const { update, writes, repeats } = world({ jobs, ...setup });
    expect(await update(patch)).toBe("opened");
    expect(repeats()).toBe(0);
    expect(writes.at(-1)![2].body).not.toContain("run once more");
  });

  it("still opens the issue when GitHub refuses the repeat", async () => {
    const { update, writes } = world({ jobs: [VITEST, TEST, GATE], refuse: true });
    expect(await update()).toBe("opened");
    expect(writes.at(-1)![2].body).not.toContain("run once more");
  });

  it("keeps an earlier commit's failed tests in the open issue, whichever run ends first", async () => {
    const known = `- \`old.test.ts > x\` at [${NEXT_SHA.slice(0, 12)}](${URL})`;
    const issue = { ...openIssue(NEXT_SHA), body: `<!-- main-red-sha: ${NEXT_SHA} -->\nold\n\nFailed tests:\n${known}` };
    const { update, writes, repeats } = world({ jobs: [VITEST, TEST, GATE], issues: [issue] });
    expect(await update()).toBe("older-red");
    expect(repeats()).toBe(0);
    expect(writes).toEqual([["PATCH", "/issues/42", { body: `${issue.body}\n- \`a.test.ts > says no\` at [${RED_SHA.slice(0, 12)}](${URL})` }]]);
  });

  it("opens an issue of its own for a test that failed twice within a week", async () => {
    const before = (created_at: string) => ({ number: 41, state: "closed", created_at, title: `main is red at ${OLD_SHA.slice(0, 12)}`,
      body: `Failed tests:\n- \`a.test.ts > says no\` at [${OLD_SHA.slice(0, 12)}](${URL})` });
    const title = "Test failed on main again: a.test.ts > says no";
    const jobs = [VITEST, TEST, GATE];
    const again = world({ jobs, issues: [before("2026-12-20T00:00:00Z")] });
    expect(await again.update()).toBe("opened");
    expect(again.writes[0]).toEqual(["POST", "/issues", { title, body: expect.stringContaining(OLD_SHA.slice(0, 12)) }]);
    for (const issues of [[before("2026-12-01T00:00:00Z")], [before("2026-12-20T00:00:00Z"), { number: 43, state: "open", created_at: "2026-12-21T00:00:00Z", title, body: "" }]]) {
      const quiet = world({ jobs, issues });
      await quiet.update();
      expect(quiet.writes.some(([, , body]) => body?.title === title)).toBe(false);
    }
  });

  it("reads a browser check's own name, and nothing from an empty log", () => {
    expect(failedTests("smoke", smokeLog("ui-smoke-composer (shard 1/3): 1 failure(s): a letter changes only the select"))).toEqual(["a letter changes only the select"]);
    expect(failedTests("smoke", "")).toEqual([]);
    expect(failedTests("vitest", "")).toEqual([]);
  });

  it("runs from the default branch after Preflight with least permissions and no PR access", () => {
    const workflow = load(readFileSync(path.resolve(import.meta.dirname, "../../.github/workflows/main-red.yml"), "utf8")) as any;
    expect(workflow.on).toEqual({ workflow_run: { workflows: ["Preflight"], types: ["completed"], branches: ["main"] } });
    expect(workflow.permissions).toEqual({});
    expect(workflow.jobs.alert.permissions).toEqual({ actions: "write", contents: "read", issues: "write" });
    expect(workflow.jobs.alert.if).toContain("workflow_run.event == 'push'");
  });
});
