import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { manageAccountPro } from "../../apps/control-plane/src/account-pro.js";
import { alphaTestProConfig, changeTestPro } from "./alpha-test-pro";

vi.mock("../../apps/control-plane/src/account-pro.js", () => ({ manageAccountPro: vi.fn() }));
vi.mock("../../apps/control-plane/src/db.js", () => ({ withSystemTx: async (pool: unknown, run: (tx: unknown) => unknown) => run(pool) }));
const manage = vi.mocked(manageAccountPro);
const sha = "a".repeat(40);
const env = {
  RELEASE_CHANNEL: "alpha", RELEASE_SHA: sha, RELEASE_BRANCH: "main", GITHUB_SHA: sha, GITHUB_REPOSITORY: "example/project",
  GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main", GITHUB_WORKFLOW_SHA: sha,
  GITHUB_WORKFLOW_REF: "example/project/.github/workflows/alpha-test-pro.yml@refs/heads/main",
};
const until = "2027-01-10T00:00:00.000Z";
const options = { mode: "look" as const, change: "give" as const, reason: "approved fixture operation" };
const start = new Date("2026-12-27T00:00:00Z");
function fixture() {
  const rows = [1, 2, 3, 4, 5].map(slot => ({ slot, id: String(slot), email: slot + "@example.invalid", actor: "owner", state: "absent" }));
  const pool = { query: vi.fn(async () => ({ rows })) };
  const run = (apply = false, take = false) => changeTestPro(pool as never, "test", {
    ...options, mode: apply ? "apply" : "look", change: take ? "take" : "give",
  }, start);
  manage.mockImplementation(async (_pool, input, opts) => {
    const request = input as { subjectUserId: string; enabled: boolean };
    const row = rows.find(r => r.id === request.subjectUserId)!;
    if (opts.execute) row.state = request.enabled ? "active" : "cancelled";
    return { state: opts.execute ? "changed" : "planned", planSha256: "plan-" + row.id, targetSha256: "target",
      previous: request.enabled ? null : { revision: "1", validUntil: until } } as never;
  });
  return { rows, run, pool };
}
afterEach(() => vi.clearAllMocks());

it("plans all accounts first, reuses each exact approval, verifies the result and can retire only these grants", async () => {
  const { run } = fixture();
  await run();
  expect(manage.mock.calls).toHaveLength(5);
  expect(manage.mock.calls.every(([, , opts]) => !opts.execute)).toBe(true);
  manage.mockClear();
  await run(true);
  expect(manage.mock.calls.map(([, , opts]) => opts.approval)).toEqual([undefined, undefined, undefined, undefined, undefined, "plan-1", "plan-2", "plan-3", "plan-4", "plan-5"]);
  for (const [, input] of manage.mock.calls)
    expect(input).toMatchObject({ channel: "alpha", actorUserId: "owner", enabled: true, validUntil: until, reason: options.reason });
  manage.mockClear();
  await run(true);
  expect(manage).not.toHaveBeenCalled();
  await run(true, true);
  expect(manage).toHaveBeenCalledTimes(10);
  expect(manage.mock.calls.every(([, input]) => (input as { enabled: boolean }).enabled === false)).toBe(true);
});

it("refuses missing identities, unrelated entitlements, stale plans, incomplete readback and expiry", async () => {
  const missing = fixture();
  missing.rows.pop();
  await expect(missing.run(true)).rejects.toThrow();
  const foreign = fixture();
  foreign.rows[4]!.state = "foreign";
  await expect(foreign.run(true, true)).rejects.toThrow();
  expect(manage).not.toHaveBeenCalled();
  const changed = fixture();
  manage.mockResolvedValueOnce({ state: "planned", previous: { revision: "2" } } as never);
  await expect(changed.run(true)).rejects.toThrow();
  expect(manage).toHaveBeenCalledTimes(1);
  const lost = fixture();
  lost.pool.query.mockResolvedValueOnce({ rows: lost.rows }).mockResolvedValueOnce({ rows: [] });
  await expect(lost.run(true)).rejects.toThrow();
  await expect(changeTestPro(lost.pool as never, "test", options, new Date(until))).rejects.toThrow();
});

it("restricts dispatch, environment, revision, inputs and workflow permissions", () => {
  const config = (extra = {}) => alphaTestProConfig({ ...env, ...extra });
  expect(config().channel).toBe("alpha");
  for (const extra of [{ RELEASE_CHANNEL: "production" }, { GITHUB_REF: "refs/heads/topic" }, { GITHUB_EVENT_NAME: "push" },
    { GITHUB_WORKFLOW_REF: "other" }, { GITHUB_WORKFLOW_SHA: "0".repeat(40) }]) expect(() => config(extra)).toThrow();
  const text = readFileSync(".github/workflows/alpha-test-pro.yml", "utf8");
  expect(text).toContain("environment: alpha");
  expect(text).toContain("github.ref == 'refs/heads/main'");
  expect(text).toContain("default: look");
  expect(text).not.toMatch(/: write|^  (?:push|schedule|workflow_call|pull_request):|user-\d/m);
});
