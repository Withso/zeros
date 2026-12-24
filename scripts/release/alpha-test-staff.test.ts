import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as staff from "../../apps/control-plane/src/alpha-test-staff.js";
import { alphaTestStaffConfig, alphaTestStaffMain, alphaTestStaffReport } from "./alpha-test-staff";

vi.mock("../../apps/control-plane/src/alpha-test-staff.js", async original => ({ ...await original<typeof staff>(), changeAlphaTestStaff: vi.fn() }));
const change = vi.mocked(staff.changeAlphaTestStaff);
const accounts = (before: "developer" | null, now: "developer" | null) => staff.ALPHA_TEST_STAFF.map(({ email }) => ({ email, before, now }));
const sha = "1".repeat(40);
const environment = (extra: Record<string, string> = {}) => ({ RELEASE_CHANNEL: "alpha", RELEASE_SHA: sha, RELEASE_BRANCH: "main", GITHUB_SHA: sha, GITHUB_REPOSITORY: "example/project",
  GITHUB_EVENT_NAME: "workflow_dispatch", GITHUB_REF: "refs/heads/main", GITHUB_WORKFLOW_SHA: sha, GITHUB_WORKFLOW_REF: "example/project/.github/workflows/alpha-test-staff.yml@refs/heads/main",
  GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1", PLANETSCALE_ORG: "example", PLANETSCALE_DATABASE: "zeros-control-plane-alpha", PLANETSCALE_BRANCH: "main",
  PLANETSCALE_SERVICE_TOKEN_ID: "actor-fixture", PLANETSCALE_SERVICE_TOKEN: "synthetic-private-key", TEST_STAFF_CHANGE: "give", TEST_STAFF_MODE: "apply", ...extra });

function provider() {
  const role = { id: "role1", name: "zeros-alpha-runtime-123-1", username: "pscale_fixture.route1", password: "synthetic-role-password", access_host_url: "fixture.pg.psdb.cloud",
    expires_at: new Date(Date.now() + 3_600_000).toISOString(), ready: true, branch: { id: "branch1", name: "main" }, actor: { id: "actor-fixture" } };
  let made = false, deleted = false;
  const planetScale = vi.fn(async (method: string, path: string) => {
    if (path === "/databases/zeros-control-plane-alpha") return { status: 200, body: { id: "database1", name: "zeros-control-plane-alpha", kind: "postgresql", default_branch: "main" } };
    if (path.endsWith("/branches/main")) return { status: 200, body: { id: "branch1", name: "main", kind: "postgresql", production: true } };
    if (method === "POST") { made = true; return { status: 201, body: role }; }
    if (path.includes("?per_page=")) return { status: 200, body: { data: made && !deleted ? [role] : [] } };
    if (method === "DELETE") { deleted = true; return { status: 204, body: null }; }
    return deleted ? { status: 404, body: null } : { status: 200, body: role };
  });
  const saved: unknown[] = [], pool = { end: vi.fn(async () => {}) };
  const run = (extra?: Record<string, string>) => alphaTestStaffMain(environment(extra), { planetScale: planetScale as never, createPool: () => pool as never, save: async value => { saved.push(structuredClone(value)); } });
  return { run, planetScale, saved, pool, made: () => made, deleted: () => deleted };
}
beforeEach(() => change.mockReset());

describe("the command that changes the test accounts' role", () => {
  it("uses a login of its own that is gone afterwards, and keeps no secret in its record", async () => {
    const fixture = provider(); change.mockResolvedValue(accounts(null, "developer"));
    const done = await fixture.run();
    expect(change).toHaveBeenCalledExactlyOnceWith(fixture.pool, expect.stringContaining("fixture.pg.psdb.cloud"), "give", true);
    expect(fixture.deleted()).toBe(true); expect(fixture.pool.end).toHaveBeenCalledOnce();
    expect(JSON.stringify(fixture.saved)).not.toMatch(/synthetic/);
    expect(alphaTestStaffReport(done)).toBe("user-7@zeros.build: no role -> developer, read back\nuser-8@zeros.build: no role -> developer, read back");
  });

  it("only looks unless it is told to apply, and says when both are without role", async () => {
    const fixture = provider(); change.mockResolvedValue(accounts(null, null));
    const looked = await fixture.run({ TEST_STAFF_MODE: "look" });
    expect(change.mock.calls[0]![3]).toBe(false);
    expect(alphaTestStaffReport(looked)).toContain("user-7@zeros.build: no role, would get developer");
    expect(alphaTestStaffReport({ change: "take", mode: "apply", result: accounts("developer", null) })).toMatch(/developer -> no role, read back\nBoth without role\.$/);
    expect(alphaTestStaffReport({ change: "take", mode: "apply", result: [accounts("developer", null)[0]!, accounts("developer", "developer")[1]!] })).not.toContain("Both without role");
  });

  it("ends its login after a failure too, and shows only a reason that is meant to be read", async () => {
    const refused = provider(); change.mockRejectedValueOnce(new staff.AlphaTestStaffError("A test account is missing or has another address"));
    await expect(refused.run()).rejects.toThrow("A test account is missing"); expect(refused.deleted()).toBe(true);
    const broken = provider(); change.mockRejectedValueOnce(new Error("synthetic-connection-secret"));
    await expect(broken.run()).rejects.toThrow(/^(?!.*synthetic)/s); expect(broken.deleted()).toBe(true);
  });

  it("runs only from this workflow, by hand, from main, in Alpha", async () => {
    expect(alphaTestStaffConfig(environment())).toMatchObject({ change: "give", mode: "apply" });
    for (const [name, value] of [["RELEASE_CHANNEL", "production"], ["GITHUB_REF", "refs/heads/feature"], ["RELEASE_BRANCH", "feature"], ["GITHUB_EVENT_NAME", "push"], ["GITHUB_WORKFLOW_SHA", "2".repeat(40)],
      ["GITHUB_WORKFLOW_REF", "example/project/.github/workflows/other.yml@refs/heads/main"], ["TEST_STAFF_CHANGE", "platform_owner"], ["TEST_STAFF_MODE", "yes"]] as const)
      expect(() => alphaTestStaffConfig(environment({ [name]: value })), name).toThrow();
    const fixture = provider();
    await expect(fixture.run({ PLANETSCALE_DATABASE: "zeros-control-plane-production" })).rejects.toThrow(); expect(fixture.made()).toBe(false);
  });
});

describe("its workflow", () => {
  const text = readFileSync(".github/workflows/alpha-test-staff.yml", "utf8");
  it("is started by hand, looks and takes away unless told otherwise, and lets nobody name an account", () => {
    expect(text).not.toMatch(/^ {2}(?:push|pull_request|workflow_call|schedule|workflow_run):/m);
    const inputs = text.split("    inputs:\n")[1]!.split("\npermissions:")[0]!;
    expect([...inputs.matchAll(/^ {6}([a-z_]+):$/gm)].map(match => match[1])).toEqual(["change", "mode"]);
    expect(inputs).toContain("options: [take, give]\n        default: take"); expect(inputs).toContain("options: [look, apply]\n        default: look");
    expect(text).toContain("github.ref == 'refs/heads/main'"); expect(text).toContain("github.event.repository.fork == false");
    expect(text).toContain("environment: alpha"); expect(text).toContain("group: alpha-test-staff\n      cancel-in-progress: false"); expect(text).not.toContain("group: hosted-mutation");
    expect(text).not.toMatch(/: write|user-\d/);
  });
  it("gives the database key to the one step that needs it, never on a command line", () => {
    expect([...text.matchAll(/secrets\.([A-Z_]+)/g)].map(match => match[1])).toEqual(["PLANETSCALE_SERVICE_TOKEN_ID", "PLANETSCALE_SERVICE_TOKEN"]);
    for (const [, command] of text.matchAll(/run: (.*)/g)) expect(command).not.toMatch(/\$/);
    expect(text).toContain("if: always()");
  });
});
