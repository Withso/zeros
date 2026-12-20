import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IpcMainInvokeEvent } from "electron";

const deps = vi.hoisted(() => ({ session: vi.fn(), fetch: vi.fn(), secret: vi.fn() }));
vi.mock("../../../secret-store", () => ({ getSecret: deps.secret }));
vi.mock("../../../workos-desktop-account", () => ({ controlPlaneBaseUrl: () => "https://api.example.test" }));
vi.mock("../../../control-plane-fetch", () => ({ controlPlaneFetch: deps.fetch }));
vi.mock("../auth-session", () => ({ getValidSessionForMain: deps.session }));
import { cloudEnvironmentLocal } from "../cloud-environment-local";

const secretValue = "fixture-local-secret";
const vault = { version: 1, vars: { APP_API_KEY: secretValue, DATABASE_URL: "postgres://localhost:5432/app",
  HUGE: "x".repeat(16 * 1024 + 1), OTHER: "kept-in-main", "bad name": "x", COUNT: 3 } };
const local = (args: Record<string, unknown>) =>
  cloudEnvironmentLocal(args, {} as IpcMainInvokeEvent) as Promise<Record<string, unknown>>;
const copy = (names: string[]) => ({ action: "copy", organizationId: randomUUID(), repositoryId: "42",
  repository: "example/app", expectedRevision: 3, operationId: randomUUID(), names });
const metadata = { repositoryId: "42", revision: 4, versionId: randomUUID(), updatedAt: "2026-12-16T00:00:00.000Z",
  variables: [{ name: "APP_API_KEY", bytes: secretValue.length }], files: [] };

beforeEach(() => {
  vi.clearAllMocks();
  deps.secret.mockReturnValue(JSON.stringify(vault));
  deps.session.mockResolvedValue({ accessToken: "fixture-workos-access" });
  deps.fetch.mockImplementation(async () => Response.json({ environment: metadata }));
});

describe("copying Local variables to the cloud", () => {
  it("lists names with notes and never a value", async () => {
    const result = await local({ action: "list" });
    expect(deps.secret).toHaveBeenCalledExactlyOnceWith("envvault::user");
    expect(result).toEqual({ ok: true, variables: [
      { name: "APP_API_KEY", tooLarge: false, pointsToThisMac: false },
      { name: "DATABASE_URL", tooLarge: false, pointsToThisMac: true },
      { name: "HUGE", tooLarge: true, pointsToThisMac: false },
      { name: "OTHER", tooLarge: false, pointsToThisMac: false },
    ] });
    expect(JSON.stringify(result)).not.toMatch(/fixture-local-secret|kept-in-main|postgres/);
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  it("reads the chosen values in main and writes them in one request", async () => {
    const args = copy(["APP_API_KEY", "DATABASE_URL"]);
    const result = await local(args);
    expect(deps.fetch).toHaveBeenCalledOnce();
    const [url, input] = deps.fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`https://api.example.test/v1/cloud-v2/organizations/${args.organizationId}/environment/42?repository=example%2Fapp`);
    expect(input).toMatchObject({ method: "PATCH", redirect: "error",
      headers: { authorization: "Bearer fixture-workos-access", "Idempotency-Key": args.operationId } });
    expect(JSON.parse(String(input.body))).toEqual({ expectedRevision: 3,
      variables: { APP_API_KEY: secretValue, DATABASE_URL: "postgres://localhost:5432/app" } });
    expect(result).toEqual({ ok: true, environment: metadata });
    expect(JSON.stringify(result)).not.toContain(secretValue);
  });

  it("rejects renderer-supplied values before reading the vault", async () => {
    await expect(local({ ...copy(["APP_API_KEY"]), variables: { APP_API_KEY: "injected" } })).rejects.toThrow("Invalid cloud environment request.");
    expect(deps.secret).not.toHaveBeenCalled();
  });

  it("reports closed codes for a missing name, a reserved name, a signed-out session and an upstream failure", async () => {
    expect(await local(copy(["GONE"]))).toEqual({ ok: false, code: "local_environment_changed" });
    deps.secret.mockReturnValueOnce(JSON.stringify({ vars: { OPENAI_API_KEY: "sk" } }));
    expect(await local(copy(["OPENAI_API_KEY"]))).toEqual({ ok: false, code: "cloud_environment_reserved" });
    deps.session.mockResolvedValueOnce(null);
    expect(await local(copy(["APP_API_KEY"]))).toEqual({ ok: false, code: "signed_out" });
    deps.fetch.mockResolvedValueOnce(Response.json({ error: { code: "cloud_environment_changed", message: "x" } }, { status: 409 }));
    expect(await local(copy(["APP_API_KEY"]))).toEqual({ ok: false, code: "cloud_environment_changed" });
    deps.fetch.mockRejectedValueOnce(new Error(`echo ${secretValue}`));
    expect(await local(copy(["APP_API_KEY"]))).toEqual({ ok: false, code: "unavailable" });
    deps.secret.mockReturnValueOnce("not json");
    expect(await local({ action: "list" })).toEqual({ ok: false, code: "local_environment_unreadable" });
  });
});
