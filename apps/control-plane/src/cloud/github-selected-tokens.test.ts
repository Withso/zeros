import { generateKeyPairSync } from "node:crypto";
import type pg from "pg";
import { describe, expect, it, vi } from "vitest";
import type { GithubBackendConfig } from "../config.js";
import { CloudGithubConnections } from "./github-connections.js";
import type {
  CloudGithubConnectionStore,
  CloudGithubCredentialSnapshot,
} from "./github-connections-store.js";
import { createSelectedCloudGithubTokens, GITHUB_HELD_TOKEN_RENEW_MS, heldGithubDeadline } from "./github-selected-tokens.js";

const scope = { organizationId: "organization", userId: "creator" };
const target = { repository: "former/project", repositoryId: "42" };
const config = {
  appId: 5,
  clientId: "fixture-client",
  apiBaseUrl: "https://api.github.com",
  variantKey: "github.com",
  privateKey: generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString(),
} as GithubBackendConfig;

function fixture(method: "github-app" | "pat" = "github-app") {
  let owner = "current";
  let expiresAt = Date.now() + 3_600_000;
  const assertCurrent = vi.fn(async () => {});
  const snapshot: CloudGithubCredentialSnapshot = {
    generation: "fixture-generation",
    identity: { id: "12", login: "contributor" },
    assertCurrent,
    material:
      method === "pat"
        ? { method, accessToken: "fixture-personal", expiresAt: null }
        : {
            method,
            accessToken: "fixture-human-app",
            refreshToken: "fixture-refresh",
            expiresAt: Date.now() + 3_600_000,
            refreshExpiresAt: Date.now() + 86_400_000,
          },
  };
  const issued: Record<string, unknown>[] = [],
    revoked: string[] = [];
  const fetcher = vi.fn(
    async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path === "/user")
        return Response.json({ id: 12, login: "contributor" });
      if (path === "/repositories/42")
        return Response.json({
          id: 42,
          name: "project",
          owner: { login: owner },
          default_branch: "main",
          private: true,
          archived: false,
          permissions: { push: true },
        });
      if (path === "/repos/current/project")
        return Response.json({ id: 42, full_name: `${owner}/project` });
      if (path.endsWith("/branches")) return Response.json([]);
      if (path === "/user/installations")
        return Response.json({
          installations: [
            { id: 7, app_id: 5, account: { login: owner }, suspended_at: null },
          ],
        });
      if (path.endsWith("/access_tokens")) {
        const body = JSON.parse(String(init?.body));
        issued.push(body);
        return Response.json(
          {
            token: `fixture-installation-${issued.length}`,
            permissions: body.permissions,
            expires_at: new Date(expiresAt).toISOString(),
          },
          { status: 201 },
        );
      }
      if (path === "/installation/token") {
        revoked.push(new Headers(init?.headers).get("authorization")!);
        return new Response(null, { status: 204 });
      }
      if (path.endsWith("/collaborators/contributor/permission"))
        return Response.json({
          permission: "write",
          user: { id: 12, login: "contributor" },
        });
      throw new Error(`Unexpected fixture request ${path}`);
    },
  );
  const pool = { query: vi.fn() } as unknown as pg.Pool;
  const connections = new CloudGithubConnections(
    {
      credential: async () => snapshot,
    } as unknown as CloudGithubConnectionStore,
    config,
    fetcher,
  );
  return {
    token: createSelectedCloudGithubTokens(pool, connections, fetcher),
    issued,
    revoked,
    fetcher,
    assertCurrent,
    snapshot,
    expiresAt: () => expiresAt,
    expiry: (value: number) => { expiresAt = value; },
    move: () => {
      owner = "successor";
    },
  };
}

describe("cloud Git and gh actors", () => {
  it("issues only contents-read for a sync command, with the actual one-hour GitHub expiry", async () => {
    const f = fixture();
    const result = await f.token(scope, target, "read", "sync");
    expect(result).toEqual({ token: "fixture-installation-2", expiresAt: f.expiresAt(), repository: "current/project" });
    expect(f.issued).toEqual([
      { repository_ids: [42], permissions: { metadata: "read" } },
      { repository_ids: [42], permissions: { metadata: "read", contents: "read" } },
    ]);
    expect(f.revoked).toEqual(["Bearer fixture-installation-1"]);
  });
  it.each([["user", "git"], ["user", "gh"], ["read", "sync"]] as const)("checks a %s token for %s by the repository's number, never by what its old name stands for today", async (access, purpose) => {
    const f = fixture(), original = f.fetcher.getMockImplementation()!;
    f.fetcher.mockImplementation(async (input, init) => new URL(String(input)).pathname.startsWith("/repos/former/project")
      ? Response.json({ id: 99, full_name: "former/project" }) : original(input, init));
    expect(await f.token(scope, target, access, purpose)).toHaveProperty("token");
    const asked = f.fetcher.mock.calls.map(([input]) => new URL(String(input)).pathname);
    expect(asked).toContain("/repositories/42");
    expect(asked.filter(path => path.includes("former") || /^\/repositories\/(?!42(\/|$))/.test(path))).toEqual([]);
    expect(f.issued.every(body => JSON.stringify(body.repository_ids) === "[42]")).toBe(true);
  });
  it("never converts a PAT into a supposedly restricted sync credential", async () => {
    const f = fixture("pat");
    await expect(f.token(scope, target, "read", "sync")).rejects.toMatchObject({ status: 403, code: "github_access_required" });
    expect(f.issued).toEqual([]);
  });
  it.each(["write", "user"] as const)("rejects a %s sync request before provider access", async access => {
    const f = fixture();
    await expect(f.token(scope, target, access, "sync")).rejects.toMatchObject({ status: 403, code: "github_access_required" });
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("requires an immutable repository id before issuing a sync credential", async () => {
    const f = fixture();
    await expect(f.token(scope, { repository: target.repository }, "read", "sync")).rejects.toMatchObject({ status: 403, code: "github_access_required" });
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("revokes a sync credential whose actual provider expiry exceeds one hour", async () => {
    const f = fixture(); f.expiry(Date.now() + 61 * 60_000);
    await expect(f.token(scope, target, "read", "sync")).rejects.toMatchObject({ status: 503, code: "github_unavailable" });
    expect(f.revoked).toContain("Bearer fixture-installation-2");
  });
  it("finishes with the sync caller's exact-Mac admission after all mint and cleanup waits", async () => {
    const f = fixture(), steps: string[] = [];
    f.assertCurrent.mockImplementation(async () => { steps.push("connection"); });
    await f.token(scope, target, "read", "sync", async () => { steps.push("mac"); });
    expect(f.issued).toHaveLength(2);
    expect(steps.at(-1)).toBe("mac");
  });
  it("does not release a sync credential that expired while the final Mac check waited", async () => {
    const f = fixture(), now = vi.spyOn(Date, "now");
    try {
      await expect(f.token(scope, target, "read", "sync", async () => { now.mockReturnValue(f.expiresAt() + 1); }))
        .rejects.toMatchObject({ status: 503, code: "github_unavailable" });
      expect(f.revoked).toContain("Bearer fixture-installation-2");
    } finally { now.mockRestore(); }
  });
  it.each(["read", "write", "user"] as const)("delivers the selected App user for every VM %s credential, including legacy requests", async access => {
    const f = fixture();
    for (const purpose of [undefined, "git", "gh"] as const) {
      const result = await f.token(scope, target, access, purpose);
      expect(result.token).toBe("fixture-human-app");
      expect(result.expiresAt).toBeLessThanOrEqual(Date.now() + 120_000);
    }
    expect(f.issued).toEqual([]);
  });
  it("holds a VM credential for a hold-capable worker as asked, ending five minutes before the credential's own expiry", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    try {
      const at = Date.now(), long = 2 * 60 * 60_000, v1 = 15 * 60_000;
      for (const method of ["github-app", "pat"] as const) {
        const f = fixture(method);
        // A fresh eight-hour GitHub user token (or a PAT, which never expires) is held two hours, as Conductor's worker holds it.
        if (method === "github-app") (f.snapshot.material as { expiresAt: number }).expiresAt = at + 8 * 60 * 60_000;
        expect((await f.token(scope, target, "user", "git", async () => {}, undefined, undefined, long)).expiresAt).toBe(at + long);
        expect((await f.token(scope, target, "user", "git", async () => {}, undefined, undefined, v1)).expiresAt).toBe(at + v1);
        if (method === "github-app") {
          // Later in its life it is held until five minutes before it expires; the worker stops handing it out at ten.
          (f.snapshot.material as { expiresAt: number }).expiresAt = at + 100 * 60_000;
          expect((await f.token(scope, target, "user", "gh", async () => {}, undefined, undefined, long)).expiresAt).toBe(at + 95 * 60_000);
          // Too close to expiry for a long grant, a short one that ends when every holder of this token (held grants
          // and the Mac) has stopped handing it out (ten minutes before expiry), so its early renewal (GitHub then
          // retires it) strands nobody. A grant is long only over eleven minutes, so latency or skew never makes the
          // worker read it as short and hand it out until ten seconds before its deadline.
          (f.snapshot.material as { expiresAt: number }).expiresAt = at + 16.5 * 60_000;
          expect((await f.token(scope, target, "user", "gh", async () => {}, undefined, undefined, long)).expiresAt).toBe(at + 11.5 * 60_000);
          (f.snapshot.material as { expiresAt: number }).expiresAt = at + 15.5 * 60_000;
          expect((await f.token(scope, target, "user", "gh", async () => {}, undefined, undefined, long)).expiresAt).toBe(at + 120_000);
          (f.snapshot.material as { expiresAt: number }).expiresAt = at + 15 * 60_000;
          expect((await f.token(scope, target, "user", "gh", async () => {}, undefined, undefined, long)).expiresAt).toBe(at + 120_000);
          (f.snapshot.material as { expiresAt: number }).expiresAt = at + 11.5 * 60_000;
          expect((await f.token(scope, target, "user", "gh", async () => {}, undefined, undefined, long)).expiresAt).toBe(at + 90_000);
          // Past the renewal point without a renewal (a cooling-down pair or a failed early renewal): the two-minute deadline.
          (f.snapshot.material as { expiresAt: number }).expiresAt = at + 10.5 * 60_000;
          expect((await f.token(scope, target, "user", "gh", async () => {}, undefined, undefined, long)).expiresAt).toBe(at + 120_000);
          (f.snapshot.material as { expiresAt: number }).expiresAt = at + 60_000;
          expect((await f.token(scope, target, "user", "gh", async () => {}, undefined, undefined, long)).expiresAt).toBe(at + 60_000);
          // Served after a renewal whose answer was lost (GitHub may have retired it), even a long-lived token is not held.
          (f.snapshot.material as { expiresAt: number }).expiresAt = at + 8 * 60 * 60_000;
          f.snapshot.renewalUncertain = true;
          expect((await f.token(scope, target, "user", "gh", async () => {}, undefined, undefined, long)).expiresAt).toBe(at + 120_000);
          delete f.snapshot.renewalUncertain;
        }
        expect((await f.token(scope, target, "user", "gh")).expiresAt).toBeLessThanOrEqual(at + 120_000);
        expect(f.issued).toEqual([]);
      }
    } finally { now.mockRestore(); }
  });
  it("stops every holder handing out a token, within a minute, before an early renewal can retire it at GitHub", () => {
    // GitHub: once a refresh token is used, the old user access token no longer works. Another workspace of the same
    // person may hold it (the worker hands a grant out until five minutes, over ten-minute grants, or ten seconds
    // before its deadline), and so may that person's Mac, which shares the account row: it hands its account token out
    // until ten minutes before expiry and asks for eleven (github-app-controller/github-app-client).
    const ends = 1_800_000_000_000 + 8 * 60 * 60_000, macStops = 10 * 60_000, macAsks = 11 * 60_000;
    // The earliest any holder renews: a held grant here, or the Mac's own request.
    const renewal = ends - Math.max(GITHUB_HELD_TOKEN_RENEW_MS, macAsks);
    expect(GITHUB_HELD_TOKEN_RENEW_MS).toBe(macAsks);
    // The worker reads a grant's length on its own clock, after the request's latency (or skew) of up to a minute.
    const worker = (holdMs: number, lag: number) => (now: number) => {
      const deadline = heldGithubDeadline(ends, holdMs, now);
      return deadline - (deadline - (now + lag) > 10 * 60_000 ? 5 * 60_000 : 10_000);
    };
    const holders: Record<string, (now: number) => number | null> = {
      "2 h": worker(2 * 60 * 60_000, 0), "2 h, read a minute late": worker(2 * 60 * 60_000, 60_000),
      "15 min": worker(15 * 60_000, 0), "15 min, read a minute late": worker(15 * 60_000, 60_000),
      Mac: now => ends - now > macStops ? ends - macStops : null,
    };
    for (const [holder, lastUseFrom] of Object.entries(holders)) {
      for (let now = ends - 8 * 60 * 60_000; now < renewal; now += 5_000) {
        const lastUse = lastUseFrom(now);
        if (lastUse === null) continue;
        expect(lastUse - now, holder).toBeGreaterThanOrEqual(50_000);
        expect(lastUse, holder).toBeLessThanOrEqual(renewal + 60_000);
        // Every hand-out has at least ten minutes of the token left, as the Mac's own token does.
        expect(ends - lastUse, holder).toBeGreaterThanOrEqual(10 * 60_000);
      }
    }
  });
  it("asks for an early renewal of the connection's App pair only for a held VM credential", async () => {
    const f = fixture(), credential = vi.fn(async () => f.snapshot);
    const connections = new CloudGithubConnections({ credential } as unknown as CloudGithubConnectionStore, config, f.fetcher);
    const token = createSelectedCloudGithubTokens({ query: vi.fn() } as unknown as pg.Pool, connections, f.fetcher);
    await token(scope, target, "user", "git", async () => {}, undefined, undefined, 2 * 60 * 60_000);
    expect(credential).toHaveBeenLastCalledWith(scope, expect.anything(), undefined, undefined, 11 * 60_000);
    await token(scope, target, "user", "git");
    expect(credential).toHaveBeenLastCalledWith(scope, expect.anything(), undefined);
  });
  it("narrows shared Computer builds to the pinned repository while workspaces keep the selected human", async () => {
    const f = fixture();
    expect(await f.token(scope, target, "user", "computer")).toMatchObject({
      token: "fixture-installation-2",
    });
    expect(f.issued).toEqual([
      { repository_ids: [42], permissions: { metadata: "read" } },
      {
        repository_ids: [42],
        permissions: {
          metadata: "read",
          contents: "write",
          pull_requests: "write",
        },
      },
    ]);
    expect(await f.token(scope, target, "user", "gh")).toMatchObject({
      token: "fixture-human-app",
    });
    expect(f.issued).toHaveLength(2);
  });
  it.each(["git", "gh"] as const)(
    "delivers the selected PAT for %s without inventing reduced GitHub scope",
    async (purpose) => {
      const f = fixture("pat"),
        before = Date.now();
      const result = await f.token(scope, target, "user", purpose);
      expect(result.token).toBe("fixture-personal");
      expect(result.expiresAt).toBeGreaterThanOrEqual(before);
      expect(result.expiresAt).toBeLessThanOrEqual(Date.now() + 120_000);
      expect(f.issued).toEqual([]);
    },
  );
  it.each(["computer", "sync"] as const)("revokes a %s token if the repository moves again during mint cleanup", async purpose => {
    const f = fixture(),
      original = f.fetcher.getMockImplementation()!;
    f.fetcher.mockImplementation(async (input, init) => {
      const response = await original(input, init);
      if (new URL(String(input)).pathname === "/installation/token") f.move();
      return response;
    });
    await expect(f.token(scope, target, "read", purpose)).rejects.toMatchObject({
      code: "github_cloud_access_denied",
    });
    expect(f.revoked).toContain("Bearer fixture-installation-2");
  });
  it("rejects App delivery after the selected connection is disconnected", async () => {
    const f = fixture(),
      original = f.fetcher.getMockImplementation()!;
    f.fetcher.mockImplementation(async (input, init) => {
      const response = await original(input, init);
      if (new URL(String(input)).pathname === "/installation/token")
        f.assertCurrent.mockRejectedValue(new Error("disconnected"));
      return response;
    });
    await expect(f.token(scope, target, "read", "computer")).rejects.toThrow("disconnected");
    expect(f.revoked).toContain("Bearer fixture-installation-2");
  });
  it("requires the installation to remain visible to the exact human after mint cleanup", async () => {
    const f = fixture(),
      original = f.fetcher.getMockImplementation()!;
    let removed = false;
    f.fetcher.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      if (removed && path === "/user/installations")
        return Response.json({ installations: [] });
      const result = await original(input, init);
      if (path === "/installation/token") removed = true;
      return result;
    });
    await expect(f.token(scope, target, "read", "computer")).rejects.toMatchObject({
      code: "github_app_access_required",
    });
    expect(f.revoked).toContain("Bearer fixture-installation-2");
  });
  it("rechecks the full workspace source scope before releasing a newly minted credential", async () => {
    const f = fixture();
    await expect(
      f.token(scope, target, "read", "computer", async () => {
        throw new Error("another source was revoked");
      }),
    ).rejects.toThrow("another source was revoked");
    expect(f.revoked).toContain("Bearer fixture-installation-2");
  });
});
