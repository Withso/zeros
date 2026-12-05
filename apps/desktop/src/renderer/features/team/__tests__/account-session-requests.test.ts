import { afterEach, expect, it, vi } from "vitest";
import type { AuthUser } from "../../auth/auth-store";

const io = vi.hoisted(() => ({ session: vi.fn(), fetch: vi.fn() }));
vi.mock("../../auth/auth-store", () => ({ getSession: io.session }));
vi.mock("../../update/control-plane-fetch", () => ({
  controlPlaneFetch: io.fetch,
}));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it("binds session management reads and mutations to the account and sign-in that opened Settings", async () => {
  vi.stubEnv("VITE_CONTROL_PLANE_URL", "https://api.example.test");
  const { controlPlane, accountSessionKey } = await import("../control-plane");
  const user: AuthUser = {
    sub: "test-person",
    accountId: "A",
    email: "a@example.test",
    name: null,
    provider: "workos",
    sessionId: "first",
  };
  const key = accountSessionKey(user)!;
  for (const replacement of [
    { ...user, accountId: "B" },
    { ...user, sessionId: "second" },
  ]) {
    io.session.mockResolvedValue({
      user: replacement,
      access_token: crypto.randomUUID(),
    });
    await expect(controlPlane.listAccountSessions(key)).rejects.toMatchObject({
      code: "account_changed",
    });
    await expect(
      controlPlane.revokeOtherAccountSessions(key),
    ).rejects.toMatchObject({ code: "account_changed" });
    await expect(
      controlPlane.revokeAccountSession(key, "device"),
    ).rejects.toMatchObject({ code: "account_changed" });
  }
  expect(io.fetch).not.toHaveBeenCalled();
  io.session.mockResolvedValue({ user, access_token: crypto.randomUUID() });
  io.fetch.mockImplementation(async () => Response.json({ sessions: [] }));
  await expect(controlPlane.listAccountSessions(key)).resolves.toEqual({
    sessions: [],
  });
  expect(io.fetch).toHaveBeenCalledOnce();
});
