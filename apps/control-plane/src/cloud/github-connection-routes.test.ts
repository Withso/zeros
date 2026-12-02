import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describe, expect, it, vi } from "vitest";
import { HttpError } from "../authz.js";
import { createCloudGithubConnectionRoutes } from "./github-connection-routes.js";
import type { CloudGithubConnections } from "./github-connections.js";
import { createDevGithubChooser, type DevGithubChooser } from "./dev-github-chooser.js";

const organizationId = "11111111-1111-4111-8111-111111111111";
const generation = "a".repeat(64);
const status = {
  generation,
  selectedMethod: null,
  appAvailable: true,
  installUrl: "https://github.com/apps/example/installations/new",
  methods: {
    "github-app": { configured: false, health: "not-connected" },
    pat: { configured: false, health: "not-connected" },
  },
};

function fixture(chooser?: DevGithubChooser) {
  const userId = randomUUID();
  const service = {
    status: vi.fn(async () => ({
      ...status,
      accessToken: "secret-projection-canary",
    })),
    repositories: vi.fn(async () => ({
      generation,
      repositories: [],
      nextPage: null,
      complete: true,
      token: "secret-projection-canary",
    })),
    begin: vi.fn(async () => ({
      generation,
      url: "https://github.com/login/oauth/authorize?state=synthetic",
      verifier: "secret-projection-canary",
    })),
    connectPat: vi.fn(async () => {}),
    select: vi.fn(async () => {}),
    store: {
      disconnect: vi.fn(async () => {}),
      deselect: vi.fn(async () => {}),
      cancelOauth: vi.fn(async () => {}),
    },
  };
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("user", { id: userId } as never);
    await next();
  });
  app.onError((error, c) =>
    error instanceof HttpError
      ? c.json({ error: { code: error.code } }, error.status)
      : error instanceof HTTPException
        ? error.getResponse()
        : c.json({ error: { code: "internal" } }, 500),
  );
  app.route(
    "/",
    createCloudGithubConnectionRoutes(
      service as unknown as CloudGithubConnections,
      chooser,
    ),
  );
  const post = (body: unknown) =>
    app.request("/v1/cloud-v2/github/connection", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer synthetic-workos" },
      body: JSON.stringify(body),
    });
  return { app, post, service, scope: { organizationId, userId } };
}

describe("Dev cloud repository chooser", () => {
  const preview = { kind: "preview", id: "abcd1234", slot: "zd-abcd1234", lease: "0123456789ab", commit: "f".repeat(40) } as const;
  const proof = "b".repeat(64);
  const headers = { authorization: "Bearer synthetic-workos" };
  const readConnection = "/v1/cloud-v2/github/connection?organizationId=" + organizationId;
  const readRepositories = "/v1/cloud-v2/github/repositories?organizationId=" + organizationId;

  it("checks Cloud membership, uses the fixed lease and returns only normal chooser fields", async () => {
    const fingerprint = vi.fn(async () => generation);
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toMatch(/^https:\/\/dev-api.zeros.build\/p\/zd-abcd1234\/0123456789ab\/v1\/github\/fixture\//);
      expect(new URL(String(url)).searchParams.get("organization_id")).toBe(organizationId);
      expect(new Headers(init?.headers).get("X-Zeros-Fixture-Lease-Proof")).toBe(proof);
      expect(new Headers(init?.headers).get("Authorization")).toBe(headers.authorization);
      expect(init?.redirect).toBe("error");
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/disconnect")) {
        expect(init?.method).toBe("POST");
        expect(new URL(String(url)).searchParams.get("expected")).toBe(generation);
        return new Response(null, { status: 204 });
      }
      if (path.endsWith("/status"))
        return Response.json({ generation, available: true, login: "zeros-dev-tester-1", accessToken: "projection-canary" });
      return Response.json({ generation, repositories: Array.from({ length: 101 }, (_, index) => ({
        id: index + 1, full_name: `zeros-dev-tester-1/zd-fixture-${index + 1}`, default_branch: "main",
        private: true, token: "projection-canary", canPush: true,
      })) });
    });
    const chooser = createDevGithubChooser({ development: preview, previewRouterProof: proof }, { fingerprint }, fetcher);
    const { app, post, scope, service } = fixture(chooser);
    const connected = await app.request(readConnection, { headers });
    expect(await connected.json()).toEqual({
      generation, selectedMethod: "github-app", appAvailable: true, fixtureOnly: true, installUrl: null,
      methods: { "github-app": { configured: true, health: "connected", login: "zeros-dev-tester-1" },
        pat: { configured: false, health: "not-connected" } },
    });
    const read = await app.request(readRepositories + "&page=2", { headers });
    expect(await read.json()).toEqual({ generation, complete: true, nextPage: null,
      repositories: [{ id: "101", owner: "zeros-dev-tester-1", name: "zd-fixture-101", defaultBranch: "main", private: true, canPush: false }] });
    expect((await app.request(readRepositories, { headers }).then(res => res.json())).nextPage).toBe(2);
    const oauth = await post({ organizationId, expected: generation, action: "oauth", install: true });
    expect(await oauth.json()).toEqual({ fixtureBroker: true });
    expect((await post({ organizationId, expected: generation, action: "pat", token: "synthetic" })).status).toBe(422);
    expect((await post({ organizationId, expected: generation, action: "disconnect", method: "github-app" })).status).toBe(200);
    expect(fingerprint).toHaveBeenCalledWith(scope);
    expect(service.begin).not.toHaveBeenCalled();
    expect(service.repositories).not.toHaveBeenCalled();
    expect(service.connectPat).not.toHaveBeenCalled();
  });

  it("fails closed before the broker on denied membership and filters broker errors", async () => {
    const fingerprint = vi.fn(async () => { throw new HttpError(404, "not_found", "Organization not found."); });
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ detail: "provider-secret" }, { status: 503 }));
    const store = { fingerprint };
    const chooser = createDevGithubChooser({ development: preview, previewRouterProof: proof }, store, fetcher);
    const { app, post } = fixture(chooser);
    expect((await app.request(readConnection, { headers })).status).toBe(404);
    expect((await post({ organizationId, expected: generation, action: "oauth" })).status).toBe(404);
    expect(fetcher).not.toHaveBeenCalled();
    fingerprint.mockResolvedValue(generation);
    const unavailable = await app.request(readRepositories, { headers });
    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toEqual({ error: { code: "github_not_configured" } });
    fetcher.mockResolvedValueOnce(Response.json({ generation, repositories: [
      { id: 1, full_name: "other-owner/zd-fixture-1", default_branch: "main", private: true },
    ] }));
    expect((await app.request(readRepositories, { headers })).status).toBe(503);
    for (const development of [undefined, { owner: "local", runId: "personal" }])
      expect(createDevGithubChooser({ ...(development && { development }), previewRouterProof: proof }, store, fetcher)).toBeUndefined();
  });

  it("keeps numbered preview slots on the existing Cloud GitHub path", async () => {
    const chooser = createDevGithubChooser(
      { development: { ...preview, slot: "zd-1" }, previewRouterProof: proof },
      { fingerprint: vi.fn(async () => generation) },
    );
    expect(chooser).toBeUndefined();
    const { post, service } = fixture(chooser);
    const response = await post({ organizationId, expected: generation, action: "oauth" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ generation, url: "https://github.com/login/oauth/authorize?state=synthetic" });
    expect(service.begin).toHaveBeenCalledOnce();
  });
});

describe("cloud GitHub connection HTTP boundary", () => {
  it("scopes reads to the authenticated person and strips fields outside the public schemas", async () => {
    const f = fixture();
    for (const path of ["connection", "repositories"]) {
      const response = await f.app.request(
        `/v1/cloud-v2/github/${path}?organizationId=${organizationId}`,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.text()).not.toContain("secret-projection-canary");
    }
    expect(f.service.status).toHaveBeenCalledWith(f.scope);
    expect(f.service.repositories).toHaveBeenCalledWith(f.scope, 1);
  });

  it("passes a PAT only to its scoped save operation and never includes it in a response", async () => {
    const f = fixture();
    const response = await f.post({
      organizationId,
      expected: generation,
      action: "pat",
      token: "synthetic-personal-token",
    });
    expect(response.status).toBe(200);
    expect(f.service.connectPat).toHaveBeenCalledExactlyOnceWith(
      f.scope,
      generation,
      "synthetic-personal-token",
    );
    expect(await response.json()).toEqual(status);
  });

  it("starts an install-first attempt only when the client asks for one", async () => {
    const f = fixture();
    const response = await f.post({ organizationId, expected: generation, action: "oauth", install: true });
    expect(response.status).toBe(200);
    expect(f.service.begin).toHaveBeenCalledExactlyOnceWith(f.scope, generation, true);
    const invalid = await f.post({ organizationId, expected: generation, action: "oauth", install: false });
    expect(invalid.status).toBe(422);
  });

  it.each(["select", "disconnect", "cancel", "oauth"] as const)(
    "fences %s with the supplied generation and authenticated scope",
    async (action) => {
      const f = fixture();
      const response = await f.post({
        organizationId,
        expected: generation,
        action,
        ...(["select", "disconnect"].includes(action) ? { method: "pat" } : {}),
      });
      expect(response.status).toBe(200);
      if (action === "oauth")
        expect(f.service.begin).toHaveBeenCalledExactlyOnceWith(
          f.scope,
          generation,
          false,
        );
      else if (action === "cancel")
        expect(f.service.store.cancelOauth).toHaveBeenCalledExactlyOnceWith(
          f.scope,
          generation,
        );
      else
        expect(action === "select" ? f.service.select : f.service.store.disconnect).toHaveBeenCalledExactlyOnceWith(
          f.scope,
          generation,
          "pat",
        );
      expect(await response.text()).not.toContain("secret-projection-canary");
    },
  );

  it("stops using the Cloud method through the generation-fenced deselect", async () => {
    const f = fixture();
    const response = await f.post({ organizationId, expected: generation, action: "deselect" });
    expect(response.status).toBe(200);
    expect(f.service.store.deselect).toHaveBeenCalledExactlyOnceWith(f.scope, generation);
  });

  it("rejects supplied identities, invalid generations, extra fields and oversized input before calling services", async () => {
    const f = fixture();
    for (const body of [
      {
        organizationId,
        expected: generation,
        action: "pat",
        token: "synthetic",
        userId: randomUUID(),
      },
      { organizationId, expected: "stale", action: "select", method: "pat" },
      {
        organizationId,
        expected: generation,
        action: "oauth",
        unexpected: true,
      },
    ])
      expect((await f.post(body)).status).toBe(422);
    expect(
      (
        await f.post({
          organizationId,
          expected: generation,
          action: "pat",
          token: "x".repeat(9000),
        })
      ).status,
    ).toBe(413);
    expect(f.service.connectPat).not.toHaveBeenCalled();
    expect(f.service.select).not.toHaveBeenCalled();
    expect(f.service.begin).not.toHaveBeenCalled();
    for (const page of ["0", "101", "NaN"])
      expect(
        (
          await f.app.request(
            `/v1/cloud-v2/github/repositories?organizationId=${organizationId}&page=${page}`,
          )
        ).status,
      ).toBe(422);
    expect(f.service.repositories).not.toHaveBeenCalled();
  });

  it("retains generation and membership rejections instead of returning a connection snapshot", async () => {
    const f = fixture();
    f.service.store.disconnect.mockRejectedValueOnce(
      new HttpError(409, "github_authorization_changed", "Changed"),
    );
    expect(
      (
        await f.post({
          organizationId,
          expected: generation,
          action: "disconnect",
          method: "pat",
        })
      ).status,
    ).toBe(409);
    expect(f.service.status).not.toHaveBeenCalled();
    f.service.status.mockRejectedValueOnce(
      new HttpError(404, "not_found", "Unavailable"),
    );
    expect(
      (
        await f.app.request(
          `/v1/cloud-v2/github/connection?organizationId=${organizationId}`,
        )
      ).status,
    ).toBe(404);
  });
});

describe("desktop GitHub token (Conductor's /github/token)", () => {
  const read = (app: Hono, body: unknown) => app.request("/v1/cloud-v2/github/token", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  it("returns the person's own App token for the organization, renewing it after a reported failure", async () => {
    const { app, service, scope } = fixture();
    const desktopToken = vi.fn(async () => ({ accessToken: "ghu_synthetic", expiresAtMs: 1_900_000_000_000, login: "contributor", generation }));
    Object.assign(service, { desktopToken });
    const response = await read(app, { organizationId });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ accessToken: "ghu_synthetic", expiresAtMs: 1_900_000_000_000, login: "contributor", generation });
    expect(desktopToken).toHaveBeenCalledWith(scope, undefined);
    await read(app, { organizationId, rejectedTokenHash: "c".repeat(64) });
    expect(desktopToken).toHaveBeenLastCalledWith(scope, "c".repeat(64));
    expect((await read(app, { organizationId, rejectedTokenHash: "not-a-hash" })).status).toBe(422);
  });

  it("refuses a Dev fixture connection, which keeps the server path", async () => {
    const chooser = { status: vi.fn() } as unknown as DevGithubChooser;
    const { app } = fixture(chooser);
    const response = await read(app, { organizationId });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: { code: "github_method_unsupported" } });
  });
});
