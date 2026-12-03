import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureWorkflowTarget, runDevWorkOSFixtureWorkflow } from "../dev-workos-fixture-workflow";

const base = "https://dev-api.zeros.build/p/zd-fixture1/abcdef012345";
const target = fixtureWorkflowTarget("dev", base)!;
const gateway = "https://internal.zeros.build/dev-workos/v1/organization-workflow";
const assignment = { ...target, fixture: "b", proof: "b".repeat(64) };
let directory: string, file: string;
const token = vi.fn(async () => "synthetic-desktop-session");
const request = vi.fn<typeof fetch>();

beforeEach(async () => {
  vi.clearAllMocks();
  request.mockReset().mockImplementation(async () => new Response(null, { status: 204 }));
  directory = await mkdtemp(join(tmpdir(), "zeros-fixture-"));
  file = join(directory, "assignment.json");
  await writeFile(file, JSON.stringify(assignment), { mode: 0o600 });
});
afterEach(async () => rm(directory, { recursive: true, force: true }));

describe("private WorkOS desktop fixture workflow", () => {
  it("only exposes the target for an on-demand Dev preview", () => {
    expect(target).toEqual({ preview: "fixture1", lease: "abcdef012345" });
    for (const origin of [
      "https://api-alpha.zeros.build", "https://api.zeros.build", "http://localhost:8080",
      "https://evil.example/p/zd-fixture1/abcdef012345", base + "?x=1",
      "https://dev-api.zeros.build/p/zd-1/abcdef012345",
    ]) expect(fixtureWorkflowTarget("dev", origin)).toBeNull();
    for (const channel of ["alpha", "stable", "local"])
      expect(fixtureWorkflowTarget(channel, base)).toBeNull();
  });

  it("routes B exclusively to the fixed accept operation with the active session", async () => {
    expect(await runDevWorkOSFixtureWorkflow(target, file, token, request)).toBe("completed");
    expect(request.mock.calls).toMatchObject([[
      gateway + "/accept",
      { method: "POST", credentials: "omit", redirect: "error", headers: {
        authorization: "Bearer synthetic-desktop-session",
        "x-zeros-preview-id": target.preview,
        "x-zeros-preview-lease": target.lease,
        "x-zeros-fixture-workflow-proof": assignment.proof,
      } },
    ]]);
    expect(request.mock.calls[0]?.[1]?.body).toBeUndefined();
  });

  it("retries A with the same assignment after an unconfirmed invitation", async () => {
    await writeFile(file, JSON.stringify({ ...assignment, fixture: "a" }));
    request.mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response("private provider data", { status: 503 }));
    expect(await runDevWorkOSFixtureWorkflow(target, file, token, request)).toBe("unavailable");
    expect(await runDevWorkOSFixtureWorkflow(target, file, token, request)).toBe("completed");
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      gateway + "/create", gateway + "/invite", gateway + "/create", gateway + "/invite",
    ]);
  });

  it("refuses a missing session, an insecure file, a symlink, a foreign lease and client-supplied invitation IDs", async () => {
    expect(await runDevWorkOSFixtureWorkflow(target, file, async () => null, request)).toBe("sign_in_required");
    await chmod(file, 0o644);
    expect(await runDevWorkOSFixtureWorkflow(target, file, token, request)).toBe("invalid_assignment");
    await chmod(file, 0o600);
    const alias = join(directory, "alias.json");
    await symlink(file, alias);
    expect(await runDevWorkOSFixtureWorkflow(target, alias, token, request)).toBe("invalid_assignment");
    expect(await runDevWorkOSFixtureWorkflow({ ...target, lease: "012345abcdef" }, file, token, request))
      .toBe("invalid_assignment");
    await writeFile(file, JSON.stringify({ ...assignment, invitation: "invitation_foreign" }));
    expect(await runDevWorkOSFixtureWorkflow(target, file, token, request)).toBe("invalid_assignment");
    expect(token).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });
});
