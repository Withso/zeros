import { describe, expect, it, vi } from "vitest";

import {
  createWorkOSNativeRevocationRoutes,
  revokeWorkOSDesktopSessions,
} from "./workos-desktop-revocation.js";
import type { WorkOSDesktopProvider, WorkOSSessionPage } from "./workos-provider.js";
import { KeySetUnavailable } from "./auth-key-set.js";

function provider(
  overrides: Partial<WorkOSDesktopProvider> = {},
): WorkOSDesktopProvider {
  return {
    async verifyDesktopBearer() {
      return { subject: "user_example", sessionId: "session_exact" };
    },
    async listSessions() {
      return { data: [{ id: "session_exact", status: "active" }], listMetadata: { after: null } };
    },
    async revokeSession() {},
    ...overrides,
  };
}

describe("Railway WorkOS desktop revocation", () => {
  function revokeAll(
    rows: Omit<WorkOSSessionPage["data"][number], "createdAt">[],
    revokeSession: WorkOSDesktopProvider["revokeSession"],
  ) {
    const auth = provider({
      revokeSession,
      async listSessions() {
        return {
          data: rows.map(row => ({ ...row, createdAt: new Date(0).toISOString() })),
          listMetadata: { after: null },
        };
      },
    });
    return revokeWorkOSDesktopSessions({ scope: "all", subject: "fixture", sessionId: "caller", provider: auth });
  }

  it("revokes both active sessions beside an odd status, trying each identifiable target", async () => {
    const revoke = vi.fn();
    const result = await revokeAll([
      { id: "unrecognized", status: "unrecognized" },
      { id: "", status: "active" },
      { id: "caller", status: "active" },
      { id: "other", status: "active" },
    ], revoke);
    expect(result).toEqual({ revoked: 3 });
    expect(revoke.mock.calls.flat().sort()).toEqual(["caller", "other", "unrecognized"]);
  });

  it.each(["1970-01-01T00:00:01Z", "unparseable"])("still revokes an active target with expiry %s", async (expiresAt) => {
    const revoke = vi.fn();
    const result = await revokeAll([{ id: "caller", status: "active" }, { id: "other", status: "active", expiresAt }], revoke);
    expect(result).toEqual({ revoked: 2 });
    expect(revoke.mock.calls.flat().sort()).toEqual(["caller", "other"]);
  });

  it.each([
    { status: "unrecognized" }, { status: "active", expiresAt: "unparseable" },
  ])("requires positive proof of the caller's status and expiry", async (caller) => {
    const revoke = vi.fn();
    await expect(revokeAll([{ id: "other", status: "active" }, { id: "caller", ...caller }], revoke))
      .rejects.toMatchObject({ code: "session_inactive" });
    expect(revoke).not.toHaveBeenCalled();
  });

  it("refuses owner mismatches even on an unrecognized row", async () => {
    const revoke = vi.fn();
    await expect(revokeAll([{ id: "caller", status: "active" }, { id: "other", status: "unrecognized", userId: "another" }], revoke))
      .rejects.toThrow("owner mismatch");
    expect(revoke).not.toHaveBeenCalled();
  });

  it("attempts every later target if the provider refuses an odd row in an earlier batch", async () => {
    const revoke = vi.fn(async (id: string) => {
      if (id === "unrecognized") throw new Error("unsupported");
    });
    const other = Array.from({ length: 12 }, (_, i) => ({ id: String(i), status: "active" }));
    await expect(revokeAll([{ id: "caller", status: "active" }, { id: "unrecognized", status: "unknown" }, ...other], revoke))
      .rejects.toThrow("incomplete");
    expect(revoke).toHaveBeenCalledTimes(14);
  });

  it("requires the authorizing session to be within a known provider expiry", async () => {
    const revokeSession = vi.fn();
    await expect(revokeWorkOSDesktopSessions({
      scope: "all", subject: "fixture", sessionId: "current",
      provider: provider({ revokeSession, async listSessions() {
        return { data: [{ id: "current", status: "active", createdAt: new Date(0).toISOString(),
          expiresAt: new Date(1000).toISOString() }], listMetadata: { after: null } };
      } }),
    })).rejects.toMatchObject({ code: "session_inactive" });
    expect(revokeSession).not.toHaveBeenCalled();
  });
  it("refuses an incomplete provider page before using it as a complete account inventory", async () => {
    const revokeSession = vi.fn();
    await expect(revokeWorkOSDesktopSessions({
      scope: "all", subject: "fixture", sessionId: "current",
      provider: provider({ revokeSession, async listSessions() {
        return { data: [{ id: "current", status: "active", createdAt: new Date().toISOString() }],
          listMetadata: { after: "" } };
      } }),
    })).rejects.toThrow();
    expect(revokeSession).not.toHaveBeenCalled();
  });
  it("refuses global revocation from a revoked but unexpired bearer", async () => {
    const revokeSession = vi.fn();
    const app = createWorkOSNativeRevocationRoutes(provider({
      revokeSession,
      async listSessions() { return { data: [{ id: "session_other", status: "active" }], listMetadata: { after: null } }; },
    }));
    const response = await app.request("/auth/desktop-revoke", {
      method: "POST", headers: { authorization: "Bearer signed-access-token", "content-type": "application/json" }, body: JSON.stringify({ scope: "all" }),
    });
    expect(response.status).toBe(401);
    expect(revokeSession).not.toHaveBeenCalled();
  });
  it("targets the exact cryptographically verified current session", async () => {
    const revoked: string[] = [];
    expect(
      await revokeWorkOSDesktopSessions({
        scope: "current",
        subject: "user_example",
        sessionId: "session_exact",
        provider: provider({
          async revokeSession(sessionId) {
            revoked.push(sessionId);
          },
        }),
      }),
    ).toEqual({ revoked: 1 });
    expect(revoked).toEqual(["session_exact"]);
  });

  it("paginates and revokes every active session for all-device logout", async () => {
    const revoked: string[] = [];
    const calls: Array<{ subject: string; after?: string }> = [];
    const auth = provider({
      async listSessions(subject, options) {
        calls.push({
          subject,
          ...(options.after ? { after: options.after } : {}),
        });
        return options.after
          ? {
              data: [{ id: "session_2", status: "active" }],
              listMetadata: { after: null },
            }
          : {
              data: [
                { id: "session_1", status: "active" },
                { id: "session_old", status: "revoked" },
              ],
              listMetadata: { after: "next" },
            };
      },
      async revokeSession(sessionId) {
        revoked.push(sessionId);
      },
    });

    expect(
      await revokeWorkOSDesktopSessions({
        scope: "all",
        subject: "user_example",
        sessionId: "session_1",
        provider: auth,
      }),
    ).toEqual({ revoked: 2 });
    expect(revoked.sort()).toEqual(["session_1", "session_2"]);
    expect(calls).toEqual([
      { subject: "user_example" },
      { subject: "user_example", after: "next" },
    ]);
  });

  it("says it isn't finished when the other devices keep the person's computers, and leaves those alone for one device", async () => {
    const revokeSession = vi.fn(), otherDevicesOff = vi.fn(async () => { throw new Error("database"); });
    const app = createWorkOSNativeRevocationRoutes(provider({ revokeSession }), { otherDevicesOff });
    const send = (scope: string) => app.request("/auth/desktop-revoke", { method: "POST",
      headers: { authorization: "Bearer token", "content-type": "application/json" }, body: JSON.stringify({ scope }) });
    expect((await send("all")).status).toBe(503);
    expect([revokeSession.mock.calls, otherDevicesOff.mock.calls]).toEqual([[["session_exact"]], [["user_example", "session_exact"]]]);
    expect((await send("current")).status).toBe(200);
    expect(otherDevicesOff).toHaveBeenCalledTimes(1);
  });

  it("signs a device out when that couldn't be noted", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const revokeSession = vi.fn(async () => {});
      const app = createWorkOSNativeRevocationRoutes(provider({ revokeSession }), { signsOut: async () => { throw new Error("database"); } });
      const response = await app.request("/auth/desktop-revoke", { method: "POST",
        headers: { authorization: "Bearer token", "content-type": "application/json" }, body: JSON.stringify({ scope: "current" }) });
      expect(response.status).toBe(200);
      expect(revokeSession).toHaveBeenCalledWith("session_exact");
      expect(errorLog).toHaveBeenCalledExactlyOnceWith("[auth] device sign-out not noted");
    } finally {
      errorLog.mockRestore();
    }
  });

  it("queues a security notification only after all-device revocation succeeds", async () => {
    const notify = vi.fn(async () => {});
    const app = createWorkOSNativeRevocationRoutes(provider(), {
      onAllSessionsRevoked: notify,
    });

    const response = await app.request("/auth/desktop-revoke", {
      method: "POST",
      headers: {
        authorization: "Bearer signed-access-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ scope: "all" }),
    });

    expect(response.status).toBe(200);
    expect(notify).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledWith({
      providerSubject: "user_example",
      revoked: 1,
    });
  });

  it("does not queue a notification when provider revocation fails", async () => {
    const notify = vi.fn(async () => {});
    const app = createWorkOSNativeRevocationRoutes(
      provider({
        async listSessions() {
          throw new Error("provider unavailable");
        },
      }),
      { onAllSessionsRevoked: notify },
    );

    const response = await app.request("/auth/desktop-revoke", {
      method: "POST",
      headers: {
        authorization: "Bearer signed-access-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ scope: "all" }),
    });

    expect(response.status).toBe(503);
    expect(notify).not.toHaveBeenCalled();
  });

  it("keeps a successful logout successful when notification enqueue fails", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const app = createWorkOSNativeRevocationRoutes(provider(), {
        async onAllSessionsRevoked() {
          throw new Error("recipient@example.com must never reach the log");
        },
      });

      const response = await app.request("/auth/desktop-revoke", {
        method: "POST",
        headers: {
          authorization: "Bearer signed-access-token",
          "content-type": "application/json",
        },
        body: JSON.stringify({ scope: "all" }),
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ revoked: 1 });
      expect(errorLog).toHaveBeenCalledOnce();
      expect(errorLog).toHaveBeenCalledWith(
        "[auth] sessions-revoked notification enqueue failed",
      );
    } finally {
      errorLog.mockRestore();
    }
  });

  it("validates the bounded scope before verifying the bearer", async () => {
    let verifications = 0;
    const app = createWorkOSNativeRevocationRoutes(
      provider({
        async verifyDesktopBearer() {
          verifications += 1;
          return { subject: "user_example", sessionId: "session_exact" };
        },
      }),
    );
    const response = await app.request("/auth/desktop-revoke", {
      method: "POST",
      headers: {
        authorization: "Bearer signed-access-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ scope: "invented" }),
    });

    expect(response.status).toBe(400);
    expect(verifications).toBe(0);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("accepts only a verified desktop bearer", async () => {
    const app = createWorkOSNativeRevocationRoutes(
      provider({
        async verifyDesktopBearer() {
          throw new Error("wrong client");
        },
      }),
    );
    const response = await app.request("/auth/desktop-revoke", {
      method: "POST",
      headers: {
        authorization: "Bearer signed-access-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ scope: "current" }),
    });
    expect(response.status).toBe(401);
  });

  it("reports a bearer it can't verify while signing keys are unavailable as unavailable, not signed out", async () => {
    const revokeSession = vi.fn(async () => {});
    const app = createWorkOSNativeRevocationRoutes(
      provider({
        revokeSession,
        async verifyDesktopBearer() {
          throw new KeySetUnavailable("ERR_JWKS_TIMEOUT", 30);
        },
      }),
    );
    const response = await app.request("/auth/desktop-revoke", {
      method: "POST",
      headers: { authorization: "Bearer signed-access-token", "content-type": "application/json" },
      body: JSON.stringify({ scope: "current" }),
    });
    expect(response.status).toBe(503);
    expect(revokeSession).not.toHaveBeenCalled();
  });
});
