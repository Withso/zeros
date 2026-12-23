import { access, chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEV_SESSION_ASSIGNMENT_ENV,
  importDevWorkOSDesktopSession,
  takeDevSessionAssignmentPath,
  type DevSessionImportDeps,
} from "../dev-workos-desktop-session";
import type { WorkOSDesktopSession } from "../workos-desktop-client";

const base = "https://dev-api.zeros.build/p/zd-fixture1/abcdef012345";
const gateway = "https://internal.zeros.build/dev-workos/v1/desktop-session";
const assignment = { kind: "desktop-session", preview: "fixture1", lease: "abcdef012345", fixture: "c", proof: "c".repeat(64) };
const issued = {
  access_token: "synthetic-issued-access",
  refresh_token: "synthetic-issued-refresh",
  user: { id: "user_fixture", email: "zd-test-1@zeros.build", email_verified: true },
};
const session: WorkOSDesktopSession = {
  accessToken: issued.access_token,
  refreshToken: issued.refresh_token,
  expiresAt: 4_000_000_000_000,
  providerSubject: "user_fixture",
  sessionId: "session_fixture",
  clientKind: "desktop",
  email: "zd-test-1@zeros.build",
  name: null,
  authenticationMethod: "Password",
};
let directory: string, file: string, clock: number;
const request = vi.fn<typeof fetch>();
const verifySession = vi.fn(async (_body: unknown) => session);
const resolveAccountId = vi.fn(async (_token: string) => "11111111-1111-4111-8111-111111111111");
const persistSession = vi.fn(async (_session: WorkOSDesktopSession & { accountId: string }) => undefined);
const revokeSession = vi.fn(async (_token: string) => undefined);
const isSignedIn = vi.fn(() => false);
const sleep = vi.fn(async (ms: number) => { clock += ms; });

function deps(overrides: Partial<DevSessionImportDeps> = {}): DevSessionImportDeps {
  return {
    channel: "dev", controlPlane: () => base, assignmentPath: file,
    isSignedIn, verifySession, resolveAccountId, persistSession, revokeSession,
    fetcher: request, sleep, now: () => clock, waitMs: 60_000, intervalMs: 5_000,
    ...overrides,
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  clock = 1_000_000;
  isSignedIn.mockReturnValue(false);
  request.mockReset().mockImplementation(async () => Response.json(issued));
  directory = await mkdtemp(join(tmpdir(), "zeros-dev-session-"));
  file = join(directory, "copy-a.json");
  await writeFile(file, JSON.stringify(assignment), { mode: 0o600 });
});
afterEach(async () => rm(directory, { recursive: true, force: true }));

describe("Zeros Dev desktop fixture session import", () => {
  it("presents the proof once and stores the verified session as a completed sign-in", async () => {
    const output = vi.spyOn(console, "info").mockImplementation(() => {});
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await importDevWorkOSDesktopSession(deps())).toBe("completed");
      expect(request.mock.calls).toMatchObject([[gateway, {
        method: "POST", credentials: "omit", redirect: "error",
        headers: {
          "x-zeros-preview-id": "fixture1",
          "x-zeros-preview-lease": "abcdef012345",
          "x-zeros-desktop-session-proof": assignment.proof,
        },
      }]]);
      const init = request.mock.calls[0]![1]!;
      expect(init.body).toBeUndefined();
      expect(Object.keys(init.headers as Record<string, string>)).not.toContain("authorization");
      expect(verifySession).toHaveBeenCalledWith(issued);
      expect(resolveAccountId).toHaveBeenCalledWith(issued.access_token);
      expect(persistSession).toHaveBeenCalledWith({ ...session, accountId: "11111111-1111-4111-8111-111111111111" });
      expect(revokeSession).not.toHaveBeenCalled();
      // The spent proof does not stay on disk.
      await expect(access(file)).rejects.toMatchObject({ code: "ENOENT" });
      const logged = JSON.stringify([...output.mock.calls, ...warnings.mock.calls]);
      for (const secret of [assignment.proof, issued.access_token, issued.refresh_token])
        expect(logged).not.toContain(secret);
    } finally {
      output.mockRestore();
      warnings.mockRestore();
    }
  });

  it("keeps the session of a spent proof while the server is busy, and gives up after a few tries", async () => {
    const busy = (status: number) => Object.assign(new Error("busy"), { status });
    resolveAccountId.mockRejectedValueOnce(busy(503)).mockRejectedValueOnce(busy(502));
    expect(await importDevWorkOSDesktopSession(deps())).toBe("completed");
    expect(resolveAccountId).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[1_000], [2_000]]);
    expect(revokeSession).not.toHaveBeenCalled();
    await writeFile(file, JSON.stringify(assignment), { mode: 0o600 });
    for (let n = 0; n < 4; n++) resolveAccountId.mockRejectedValueOnce(busy(503));
    expect(await importDevWorkOSDesktopSession(deps())).toBe("rejected");
    expect(resolveAccountId).toHaveBeenCalledTimes(7);
    expect(revokeSession).toHaveBeenCalledOnce();
    resolveAccountId.mockRejectedValueOnce(busy(403));
    expect(await importDevWorkOSDesktopSession(deps())).toBe("rejected");
    expect(resolveAccountId).toHaveBeenCalledTimes(8);
  });

  it("waits for the agent to register the challenge, then stops at the deadline", async () => {
    request.mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(new Response("busy", { status: 503 }));
    expect(await importDevWorkOSDesktopSession(deps())).toBe("completed");
    expect(request).toHaveBeenCalledTimes(4);
    expect(sleep.mock.calls).toEqual([[5_000], [5_000], [5_000]]);

    await writeFile(file, JSON.stringify(assignment), { mode: 0o600 });
    request.mockReset().mockImplementation(async () => new Response(null, { status: 403 }));
    sleep.mockClear();
    expect(await importDevWorkOSDesktopSession(deps())).toBe("expired");
    expect(request.mock.calls.length).toBeLessThanOrEqual(12);
    expect(persistSession).toHaveBeenCalledTimes(1);
  });

  it("is inert outside the Dev channel and a preview control plane", async () => {
    for (const channel of ["alpha", "stable", "local"])
      expect(await importDevWorkOSDesktopSession(deps({ channel }))).toBe("not_applicable");
    for (const controlPlane of [
      "https://api-alpha.zeros.build", "https://api.zeros.build", "http://localhost:8080",
      "https://evil.example/p/zd-fixture1/abcdef012345", base + "?x=1",
      "https://dev-api.zeros.build/p/zd-1/abcdef012345",
    ]) expect(await importDevWorkOSDesktopSession(deps({ controlPlane: () => controlPlane }))).toBe("not_applicable");
    expect(await importDevWorkOSDesktopSession(deps({ controlPlane: () => { throw new Error("invalid"); } })))
      .toBe("not_applicable");
    expect(await importDevWorkOSDesktopSession(deps({ assignmentPath: null }))).toBe("not_applicable");
    expect(request).not.toHaveBeenCalled();
  });

  it("refuses an assignment that is not a private regular file for this exact preview", async () => {
    await chmod(file, 0o644);
    expect(await importDevWorkOSDesktopSession(deps())).toBe("invalid_assignment");
    await chmod(file, 0o600);
    const link = join(directory, "link.json");
    await symlink(file, link);
    expect(await importDevWorkOSDesktopSession(deps({ assignmentPath: link }))).toBe("invalid_assignment");
    expect(await importDevWorkOSDesktopSession(deps({ assignmentPath: join(directory, "missing.json") })))
      .toBe("invalid_assignment");
    for (const variant of [
      { ...assignment, preview: "fixture2" },
      { ...assignment, lease: "abcdef012346" },
      { ...assignment, kind: undefined },
      { ...assignment, kind: "fixture-workflow" },
      { ...assignment, fixture: "g" },
      { ...assignment, proof: "C".repeat(64) },
      { ...assignment, extra: true },
      [assignment],
    ]) {
      await writeFile(file, JSON.stringify(variant), { mode: 0o600 });
      expect(await importDevWorkOSDesktopSession(deps())).toBe("invalid_assignment");
    }
    // The organization workflow's assignment shape is not a session assignment.
    const { kind: _kind, ...workflow } = assignment;
    await writeFile(file, JSON.stringify(workflow), { mode: 0o600 });
    expect(await importDevWorkOSDesktopSession(deps())).toBe("invalid_assignment");
    await writeFile(file, "x".repeat(2048), { mode: 0o600 });
    expect(await importDevWorkOSDesktopSession(deps())).toBe("invalid_assignment");
    expect(request).not.toHaveBeenCalled();
  });

  it("never replaces an existing or concurrently completed sign-in", async () => {
    isSignedIn.mockReturnValue(true);
    expect(await importDevWorkOSDesktopSession(deps())).toBe("signed_in");
    expect(request).not.toHaveBeenCalled();

    isSignedIn.mockReset().mockReturnValueOnce(false).mockReturnValue(true);
    expect(await importDevWorkOSDesktopSession(deps())).toBe("signed_in");
    expect(persistSession).not.toHaveBeenCalled();
    expect(revokeSession).toHaveBeenCalledWith(issued.access_token);
  });

  it("revokes and discards a session that fails verification, account lookup or storage", async () => {
    verifySession.mockRejectedValueOnce(new Error("token belongs to another client"));
    expect(await importDevWorkOSDesktopSession(deps())).toBe("rejected");
    resolveAccountId.mockRejectedValueOnce(new Error("account unavailable"));
    expect(await importDevWorkOSDesktopSession(deps())).toBe("rejected");
    persistSession.mockRejectedValueOnce(new Error("store locked"));
    expect(await importDevWorkOSDesktopSession(deps())).toBe("rejected");
    expect(revokeSession.mock.calls).toEqual([[issued.access_token], [issued.access_token], [issued.access_token]]);
    // A spent proof is never retried.
    expect(request).toHaveBeenCalledTimes(3);
    request.mockResolvedValueOnce(new Response("not json", { status: 200 }));
    verifySession.mockRejectedValueOnce(new Error("bad response"));
    expect(await importDevWorkOSDesktopSession(deps())).toBe("rejected");
    expect(revokeSession).toHaveBeenCalledTimes(3);
  });

  it("takes the assignment path out of the environment so children never inherit it", () => {
    const env: NodeJS.ProcessEnv = { [DEV_SESSION_ASSIGNMENT_ENV]: ` ${file} `, OTHER: "kept" };
    expect(takeDevSessionAssignmentPath(env)).toBe(file);
    expect(env).toEqual({ OTHER: "kept" });
    expect(takeDevSessionAssignmentPath({ [DEV_SESSION_ASSIGNMENT_ENV]: "relative.json" })).toBeNull();
    expect(takeDevSessionAssignmentPath({})).toBeNull();
  });
});
