import { describe, expect, it, vi } from "vitest";
import { BoatApiClient, BoatBootPendingError, BoatNotReadyError, BoatSnapshotExpiredError } from "./boat-client.js";

function fixture() {
  const fetcher = vi.fn<typeof fetch>();
  const diagnostics = vi.fn<(line: string) => void>();
  return {
    fetcher,
    diagnostics,
    client: new BoatApiClient({
      apiKey: "boat_test-only-credential",
      timeoutMs: 1000,
      fetch: fetcher,
      diagnostics,
    }),
  };
}
describe("Boat API boundary", () => {
  it("sends the lease proof to the pinned preview gateway", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: true }));
    const preview = { id: "abcd1234", proof: "a".repeat(64) };
    await new BoatApiClient({ preview, fetch: fetcher, timeoutMs: 1000 }).request("/sandboxes");
    const [url, init] = fetcher.mock.calls[0]!;
    expect(url).toBe("https://internal.zeros.build/dev-boat/v1/sandboxes");
    expect(init?.redirect).toBe("error");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe("Bearer " + preview.proof);
    expect(headers.get("x-zeros-preview-id")).toBe(preview.id);
    expect(headers.has("x-boat-org")).toBe(false);
  });
  it.each(["/saved-snapshots", "/saved-snapshots/sample", "/saved-snapshots?limit=10", "/saved-snapshots-other"])(
    "translates only saved snapshot routes on the preview gateway (%s)", async path => {
      const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ ok: true }));
      const preview = { id: "abcd1234", proof: "a".repeat(64) };
      await new BoatApiClient({ preview, fetch: fetcher, timeoutMs: 1000 }).request(path);
      await new BoatApiClient({ apiKey: "synthetic-unused-key", fetch: fetcher, timeoutMs: 1000 }).request(path);
      const gatewayPath = path.endsWith("-other") ? path : path.replace("saved-snapshots", "named-snapshots");
      expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
        `https://internal.zeros.build/dev-boat/v1${gatewayPath}`, `https://boat.dev/api/v1${path}`,
      ]);
    },
  );
  it("permits a bounded saved-tree response above the ordinary API limit", async () => {
    const f = fixture();
    f.fetcher.mockResolvedValue(Response.json({ ok: true, type: "snapshot.tree", padding: "x".repeat(1_100_000) }));
    await expect(f.client.request("/snapshots/snapshot_fixture/tree", { maxResponseBytes: 64 * 1024 * 1024 }))
      .resolves.toMatchObject({ type: "snapshot.tree" });
  });
  it("cannot widen non-tree responses or exceed the saved-tree ceiling", async () => {
    const f = fixture();
    await expect(f.client.request("/sandboxes", { maxResponseBytes: 2 * 1024 * 1024 })).rejects.toThrow();
    await expect(f.client.request("/snapshots/snapshot_fixture/tree", { maxResponseBytes: 65 * 1024 * 1024 })).rejects.toThrow();
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it.each(["/sandboxes", "/sandboxes/bx_23456789/fork"])("keeps an old %s receipt uncertain after a request change", async path => {
    const f = fixture();
    f.fetcher.mockResolvedValue(Response.json({ ok: false, code: "idempotency_key_reused" }, { status: 409 }));
    await expect(f.client.request(path, { method: "POST", idempotencyKey: "same", body: { noEnv: true } }))
      .rejects.toMatchObject({ code: "provider_idempotency_conflict", retryable: true, httpStatus: 409 });
    expect(f.fetcher).toHaveBeenCalledOnce();
  });
  it("separates a stopped or failed machine from one still booting", async () => {
    const f = fixture();
    f.fetcher.mockResolvedValue(Response.json({ ok: false, code: "sandbox_not_ready" }, { status: 409 }));
    await expect(f.client.request("/sandboxes/bx_23456789/commands", { method: "POST" })).rejects.toBeInstanceOf(BoatNotReadyError);
  });
  it.each(["boat_starting", "boat_restoring", "sandbox_securing", "sandbox_starting"])("retains only the closed boot classification for %s", async code => {
    const f = fixture();
    f.fetcher.mockResolvedValue(Response.json({ ok: false, code, message: "private-canary" }, { status: 409 }));
    const error = await f.client.request("/sandboxes/bx_23456789/commands", { method: "POST" }).catch(error => error);
    expect(error).toBeInstanceOf(BoatBootPendingError);
    expect(error).toMatchObject({ code: "provider_request_failed", retryable: true, httpStatus: 409 });
    expect(JSON.stringify(error)).not.toContain("private-canary");
  });
  it.each([
    [402, "credit_required", "computer_snapshot_credit_required", "provider_budget_exhausted"],
    [403, "plan_required", "computer_snapshot_plan_required", "provider_credential_rejected"],
    [409, "save_in_progress", "computer_snapshot_save_in_progress", "provider_request_failed"],
    [409, "snapshot_name_exists", "provider_request_failed", "provider_request_failed"],
  ] as const)("limits %i %s classification to saving a snapshot", async (status, code, saveCode, otherCode) => {
    const f = fixture();
    f.fetcher.mockImplementation(async () => Response.json({ ok: false, type: "sandbox.error", status, code,
      message: "private-canary", error: { code, status } }, { status }));
    const error = await f.client.request("/saved-snapshots", { method: "POST" }).catch(error => error);
    expect(error).toMatchObject({ code: saveCode, retryable: false, httpStatus: status });
    expect(JSON.stringify(error)).not.toContain("private-canary");
    await expect(f.client.request("/saved-snapshots")).rejects.toMatchObject({ code: otherCode });
    await expect(f.client.request("/sandboxes", { method: "POST" })).rejects.toMatchObject({ code: otherCode });
  });
  it("carries only the HTTP status class into lifecycle diagnostics", async () => {
    const f=fixture();
    f.fetcher.mockResolvedValue(Response.json({ok:false,message:"credential-canary"},{status:503}));
    const error=await f.client.request("/sandboxes").catch(error=>error);
    expect(error.httpStatus).toBe(503);
    expect(JSON.stringify(error)).not.toContain("credential-canary");
  });
  it.each([
    "short",
    "boat_credential_with_é",
    "boat_credential_with_\nnewline",
  ])(
    "rejects malformed credentials before constructing request headers",
    (apiKey) => {
      const fetcher = vi.fn<typeof fetch>();
      expect(
        () => new BoatApiClient({ apiKey, timeoutMs: 1000, fetch: fetcher }),
      ).toThrow("Invalid Boat credential");
      expect(fetcher).not.toHaveBeenCalled();
    },
  );
  it("pins the credential destination and forbids redirects", async () => {
    const f = fixture();
    f.fetcher.mockResolvedValue(Response.json({ ok: true }));
    await f.client.request("/sandboxes", {
      method: "POST",
      body: { noEnv: true },
    });
    const [url, init] = f.fetcher.mock.calls[0]!;
    expect(url).toBe("https://boat.dev/api/v1/sandboxes");
    expect(init!.redirect).toBe("error");
    expect(new Headers(init!.headers).get("authorization")).toBe(
      "Bearer boat_test-only-credential",
    );
    for (const path of [
      "//attacker.example/",
      "/../me",
      "/sandboxes#fragment",
      "https://attacker.example/",
    ]) {
      await expect(f.client.request(path)).rejects.toThrow(
        "Invalid Boat API path",
      );
    }
    expect(f.fetcher).toHaveBeenCalledOnce();
  });
  it("scopes sandbox and snapshot requests to the configured wallet, including idempotent replays", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ ok: true }));
    const client = new BoatApiClient({
      apiKey: "boat_test-only-credential",
      timeoutMs: 1000,
      billingOrg: "team_0f5c2a9e-4b1d-4c8e-9a70-3d2b1e6f8c41",
      fetch: fetcher,
    });
    const create = { method: "POST" as const, body: { from: "release-base", noEnv: true }, idempotencyKey: "test-create" };
    const requests: Array<[string, Parameters<BoatApiClient["request"]>[1]]> = [
      ["/sandboxes", create],
      ["/sandboxes", create],
      ["/sandboxes/bx_23456789", undefined],
      ["/sandboxes/bx_23456789/resume", { method: "POST", body: { ttlSeconds: 600 } }],
      ["/sandboxes/bx_23456789/stop", { method: "POST" }],
      ["/sandboxes/bx_23456789", { method: "PATCH", body: { ttlSeconds: 600 } }],
      ["/sandboxes/bx_23456789/usage", undefined],
      ["/sandboxes/bx_23456789", { method: "DELETE", confirmDelete: "bx_23456789" }],
      ["/deletion-operations/bdop_test", undefined],
      ["/saved-snapshots", { method: "POST", body: { sandboxId: "bx_23456789", name: "test-snapshot" } }],
      ["/saved-snapshots", undefined],
      ["/saved-snapshots/test-snapshot", undefined],
      ["/saved-snapshots/test-snapshot", { method: "DELETE", confirmDelete: "test-snapshot" }],
      ["/limits", undefined],
    ];
    for (const [path, input] of requests) await client.request(path, input);
    const headers = fetcher.mock.calls.map(([, init]) => new Headers(init!.headers));
    expect(headers.map(header => header.get("x-boat-org"))).toEqual(requests.map(() => "team_0f5c2a9e-4b1d-4c8e-9a70-3d2b1e6f8c41"));
    expect(JSON.parse(String(fetcher.mock.calls[0]![1]!.body))).toEqual(create.body);
    expect([...headers[0]!.entries()]).toEqual([...headers[1]!.entries()]);
    expect(headers[7]!.get("x-ascii-confirm-delete")).toBe("bx_23456789");
    const f = fixture();
    f.fetcher.mockResolvedValue(Response.json({ ok: true }));
    await f.client.request("/sandboxes", { method: "POST", body: { noEnv: true } });
    expect(new Headers(f.fetcher.mock.calls[0]![1]!.headers).has("x-boat-org")).toBe(false);
  });
  it.each([
    "Zeros",
    "team_",
    "team_0f5c2a9e-4b1d-4c8e-9a70-3d2b1e6f8c41\n",
    "TEAM_0F5C2A9E-4B1D-4C8E-9A70-3D2B1E6F8C41",
    "71526620-8a69-44ca-bbef-1a71267c4350",
  ])("rejects a malformed or personal billing wallet before any request: %j", (billingOrg) => {
    const fetcher = vi.fn<typeof fetch>();
    expect(
      () => new BoatApiClient({ apiKey: "boat_test-only-credential", timeoutMs: 1000, billingOrg, fetch: fetcher }),
    ).toThrow("Invalid Boat billing organization");
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("bounds streamed response bytes", async () => {
    const f = fixture();
    f.fetcher.mockResolvedValue(new Response("x".repeat(1024 * 1024 + 1)));
    await expect(f.client.request("/sandboxes")).rejects.toMatchObject({
      code: "provider_response_too_large",
      retryable: false,
    });
  });
  it("extends one long operation's deadline without changing subsequent short reads", async () => {
    const f = fixture(), timeout = vi.spyOn(AbortSignal, "timeout");
    f.fetcher.mockImplementation(async () => Response.json({ ok: true }));
    try {
      await f.client.request("/saved-snapshots", { method: "POST", timeoutMs: 120_000 });
      await f.client.request("/saved-snapshots");
      expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([120_000, 1000]);
    } finally { timeout.mockRestore(); }
  });
  it.each([99, 610_001, 1.5, Infinity])("rejects an unsafe per-request deadline before dispatch: %s", async timeoutMs => {
    const f = fixture();
    await expect(f.client.request("/saved-snapshots", { timeoutMs })).rejects.toThrow("Invalid Boat request deadline");
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it.each([
    [401, false],
    [402, false],
    [429, true],
    [503, true],
    [409, false],
  ])(
    "normalizes HTTP %s without retaining provider secrets",
    async (status, retryable) => {
      const f = fixture();
      f.fetcher.mockResolvedValue(
        Response.json(
          {
            ok: false,
            message: "secret-account-token",
            code: "sensitive-error",
          },
          { status: status as number },
        ),
      );
      const error = await f.client
        .request("/sandboxes")
        .catch((error: unknown) => error);
      expect(error).toMatchObject({ retryable });
      expect(String(error)).not.toContain("secret-account-token");
      expect(String(error)).not.toContain("sensitive-error");
    },
  );
  it("retries an in-progress duplicate create and bounds Retry-After", async () => {
    const f = fixture();
    f.fetcher.mockResolvedValue(
      Response.json(
        { ok: false, code: "idempotency_in_progress" },
        { status: 409, headers: { "retry-after": "999999" } },
      ),
    );
    await expect(f.client.request("/sandboxes")).rejects.toMatchObject({
      retryable: true,
      retryAfterMs: 300_000,
    });
  });
  it.each(["boat_restoring", "boat_starting"])("retries a command while Boat reports %s", async code => {
    const f = fixture();
    f.fetcher.mockResolvedValue(Response.json({ ok: false, code }, { status: 409, headers: { "retry-after": "7" } }));
    await expect(f.client.request("/sandboxes/bx_23456789/commands", {
      method: "POST", body: { command: "true", timeoutSeconds: 30 },
    })).rejects.toMatchObject({
      code: "provider_request_failed", httpStatus: 409, retryable: true, retryAfterMs: 7000,
    });
  });
  // Boat sends no Retry-After header; its waits are in the body, at a
  // position the documentation does not pin down.
  it.each([
    ["the envelope", (hint: Record<string, unknown>) => hint],
    ["the error", (hint: Record<string, unknown>) => ({ error: { code: "out_of_capacity", status: 503, ...hint } })],
    ["the error details", (hint: Record<string, unknown>) => ({ error: { code: "out_of_capacity", status: 503, details: hint } })],
  ])("reads a capacity wait from %s without a Retry-After header", async (_position, place) => {
    const f = fixture();
    f.fetcher.mockResolvedValue(Response.json({ ok: false, type: "sandbox.error", status: 503, code: "out_of_capacity",
      ...place({ retryAfterSeconds: 120 }) }, { status: 503 }));
    await expect(f.client.request("/sandboxes/bx_23456789/resume", { method: "POST" })).rejects.toMatchObject({
      code: "provider_request_failed", httpStatus: 503, retryable: true, retryAfterMs: 120_000,
    });
  });
  it("waits out the per-IP request limit for the body's retryAfter seconds", async () => {
    const f = fixture();
    f.fetcher.mockResolvedValue(Response.json({ ok: false, code: "IP_RATE_LIMIT_EXCEEDED", retryAfter: 42 }, { status: 429 }));
    await expect(f.client.request("/sandboxes")).rejects.toMatchObject({
      code: "provider_rate_limited", retryable: true, retryAfterMs: 42_000,
    });
  });
  it.each([["minute", 60_000], ["hour", 300_000], ["day", 300_000]])(
    "paces a refused start in the rolling %s window instead of retrying at once",
    async (window, retryAfterMs) => {
      const f = fixture();
      f.fetcher.mockResolvedValue(Response.json({ ok: false, type: "sandbox.error", status: 429, code: "rate_limited",
        error: { code: "rate_limited", status: 429, details: { window, limit: 12 } } }, { status: 429 }));
      await expect(f.client.request("/sandboxes/bx_23456789/resume", { method: "POST" })).rejects.toMatchObject({
        code: "provider_rate_limited", retryable: true, retryAfterMs,
      });
    },
  );
  it("takes the wait Boat names for a refused start, not its whole window", async () => {
    const f = fixture();
    f.fetcher.mockResolvedValue(Response.json({ ok: false, code: "rate_limited", window: "hour", retryAfterSeconds: 7 }, { status: 429, headers: { "retry-after": "7" } }));
    await expect(f.client.request("/sandboxes/bx_23456789/resume", { method: "POST" })).rejects.toMatchObject({ retryAfterMs: 7_000 });
    f.fetcher.mockResolvedValue(Response.json({ ok: false, code: "limit_reached" }, { status: 429, headers: { "retry-after": "30" } }));
    await expect(f.client.request("/sandboxes/bx_23456789/resume", { method: "POST" })).rejects.toMatchObject({ retryAfterMs: 30_000 });
  });
  it.each([
    ["/sandboxes", 429, "limit_reached", true], ["/sandboxes", 429, "member_limit_reached", true], ["/sandboxes", 429, "rate_limited", true],
    ["/sandboxes/bx_23456789/fork", 429, "limit_reached", true], ["/sandboxes/bx_23456789/resume", 429, "rate_limited", true],
    // One machine's, one request's or the trial's own refusal never holds others back.
    ["/sandboxes", 429, "trial_compute_limit_reached", false], ["/sandboxes", 429, "IP_RATE_LIMIT_EXCEEDED", false],
    ["/sandboxes", 503, "service_unavailable", false], ["/sandboxes", 404, "not_found", false], ["/sandboxes", 402, "credit_required", false],
    ["/sandboxes/bx_23456789/resume", 409, "snapshot_data_expired", false], ["/sandboxes/bx_23456789/exec", 429, "rate_limited", false],
  ])("tells no place and too many starts from every other refusal: %s %i %s", async (path, status, code, refused) => {
    const f = fixture();
    f.fetcher.mockResolvedValue(Response.json({ ok: false, code, error: { code, status } }, { status }));
    const error = await f.client.request(path, { method: "POST", body: {}, idempotencyKey: "start" }).catch((value: unknown) => value);
    expect((error as { startRefused?: boolean }).startRefused === true).toBe(refused);
  });
  it.each([
    { code: "out_of_capacity", retryAfterSeconds: -5 },
    { code: "out_of_capacity", retryAfterSeconds: 0 },
    { code: "out_of_capacity", retryAfterSeconds: "soon" },
    { code: "out_of_capacity", retryAfterSeconds: null },
    { code: "out_of_capacity", retryAfter: { seconds: 5 } },
    { code: "out_of_capacity", retryAfterSeconds: true },
    { code: "limit_reached", window: "minute" },
    { code: "rate_limited", window: "week" },
  ])("ignores an unusable body retry hint %j", async body => {
    const f = fixture();
    f.fetcher.mockResolvedValue(Response.json({ ok: false, ...body }, { status: 503 }));
    const error = await f.client.request("/sandboxes").catch((error: unknown) => error);
    expect(error).toMatchObject({ retryable: true });
    expect((error as { retryAfterMs?: number }).retryAfterMs).toBeUndefined();
  });
  it("bounds a body retry hint and keeps the longer of the body and a header", async () => {
    const f = fixture();
    f.fetcher.mockResolvedValueOnce(Response.json({ ok: false, code: "out_of_capacity", retryAfterSeconds: 86_400 }, { status: 503 }));
    await expect(f.client.request("/sandboxes")).rejects.toMatchObject({ retryAfterMs: 300_000 });
    f.fetcher.mockResolvedValueOnce(Response.json({ ok: false, code: "no_ready_machine", retryAfterSeconds: 5 },
      { status: 503, headers: { "retry-after": "9" } }));
    await expect(f.client.request("/sandboxes")).rejects.toMatchObject({ retryAfterMs: 9000 });
    f.fetcher.mockResolvedValueOnce(Response.json({ ok: false, code: "no_ready_machine", retryAfterSeconds: "5" },
      { status: 503, headers: { "retry-after": "2" } }));
    await expect(f.client.request("/sandboxes")).rejects.toMatchObject({ retryAfterMs: 5000 });
  });
  it("retains only the closed expired-data classification when Boat deleted a stopped sandbox's disk", async () => {
    const f = fixture();
    f.fetcher.mockResolvedValue(Response.json({ ok: false, type: "sandbox.error", status: 409, code: "snapshot_data_expired",
      message: "private-canary", error: { code: "snapshot_data_expired", status: 409, message: "private-canary" } }, { status: 409 }));
    const error = await f.client.request("/sandboxes/bx_23456789/resume", { method: "POST" }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(BoatSnapshotExpiredError);
    expect(error).toMatchObject({ code: "provider_request_failed", retryable: false, httpStatus: 409 });
    expect(JSON.stringify(error)).not.toContain("private-canary");
    expect(String(error)).not.toContain("private-canary");
  });
  it("treats the trial's total compute cap as exhausted budget even when HTTP reports 429", async () => {
    const f = fixture();
    f.fetcher.mockResolvedValue(Response.json({ok:false,code:"trial_compute_limit_reached",message:"private provider account details"},{status:429}));
    const error = await f.client.request("/sandboxes").catch((error: unknown) => error);
    expect(error).toMatchObject({code:"provider_budget_exhausted",retryable:false});
    expect(String(error)).not.toContain("private provider account details");
  });

  it("retains only a qualified, request-bound create rejection", async () => {
    const f = fixture();
    f.fetcher.mockResolvedValue(Response.json({
      ok: false, type: "sandbox.error", status: 429, requestId: "req_test_rejected_create",
      code: "trial_compute_limit_reached",
      error: { code: "trial_compute_limit_reached", status: 429, message: "private details" },
    }, { status: 429 }));
    const error = await f.client.request("/sandboxes", {
      method: "POST", body: {}, idempotencyKey: "test-attempt",
    }).catch((error: unknown) => error);
    expect(error).toMatchObject({ createRejectionCode: "trial_compute_limit_reached", retryable: false });
    expect(JSON.stringify(error)).not.toContain("private details");
  });

  it.each([
    { method: "GET" }, { path: "/sandboxes/bx_23456789/resume" },
    { httpStatus: 503 }, { code: "unqualified_error" }, { ok: true },
    { status: 200 }, { type: "sandbox.created" }, { sandbox: { id: "bx_23456789" } },
    { error: { code: "different_error", status: 429 } },
    { requestId: "" }, { requestId: "x".repeat(300) },
    { sandboxId: "bx_23456789" }, { operation: { id: "unexpected-allocation" } },
    { error: { code: "trial_compute_limit_reached", status: 429, details: { sandboxId: "bx_23456789" } } },
    { id: "bx_23456789" }, { message: { sandbox: { id: "bx_23456789" } } },
    { error: { code: "trial_compute_limit_reached", status: 429, sandbox: { id: "bx_23456789" } } },
    { error: { code: "trial_compute_limit_reached", status: 429, message: { operation: "accepted" } } },
    { error: { code: "trial_compute_limit_reached", status: 429, details: { newProviderField: true } } },
    { code: "member_limit_reached", error: { code: "member_limit_reached", status: 429,
      details: { memberMaxActiveSandboxes: 0, sandboxId: "bx_23456789" } } },
    { code: "member_limit_reached", error: { code: "member_limit_reached", status: 429,
      details: { memberMaxActiveSandboxes: 0, newProviderField: true } } },
    { code: "member_limit_reached", error: { code: "limit_reached", status: 429,
      details: { memberMaxActiveSandboxes: 0 } } },
    { error: { code: "trial_compute_limit_reached", status: 429,
      details: { memberMaxActiveSandboxes: { key: "bx_23456789", status: "running" } } } },
    { error: { code: "trial_compute_limit_reached", status: 429,
      details: { currentLimits: { message: "operation bdop_0123456789abcdef accepted" } } } },
    { error: { code: "trial_compute_limit_reached", status: 429,
      details: { currentLimits: { note: "id_bx_23456789" } } } },
    { message: "sandbox bx_23456789 accepted" },
    { error: { code: "trial_compute_limit_reached", status: 429, message: "operation id_bdop_0123456789abcdef" } },
  ])("does not certify ambiguous or unrelated rejection evidence: %j", async (override) => {
    const f = fixture();
    const { method = "POST", path = "/sandboxes", httpStatus = 429, ...body } = override;
    f.fetcher.mockResolvedValue(Response.json({
      ok: false, type: "sandbox.error", status: 429, code: "trial_compute_limit_reached", requestId: "req_test_rejected_create",
      error: { code: "trial_compute_limit_reached", status: 429 }, ...body,
    }, { status: httpStatus }));
    const error = await f.client.request(path, {
      method: method as "POST" | "GET", idempotencyKey: "test-attempt",
    }).catch((error: unknown) => error);
    expect(error).not.toHaveProperty("createRejectionCode");
  });

  it("certifies the live member concurrent-cap refusal and its member diagnostics", async () => {
    // Shape observed from Boat on 2026-09-23 when an organization owner set a
    // member's concurrent-sandbox cap to 0.
    const f=fixture();
    f.fetcher.mockResolvedValue(Response.json({
      ok:false,type:"sandbox.error",status:429,code:"member_limit_reached",message:"private member policy",requestId:"req_test_member_limit",
      error:{code:"member_limit_reached",message:"private member policy",status:429,details:{
        accessTier:"standard",blockedReason:null,currentLimits:{activeSandboxes:100,creationRatePerMinute:12},
        maxActiveSandboxes:100,canStart:true,startBlockedReason:null,error:"member_limit_reached",status:"blocked",
        activeSandboxes:0,memberMaxActiveSandboxes:0,message:"private member policy",
      }},
    },{status:429}));
    const error=await f.client.request("/sandboxes",{method:"POST",body:{},idempotencyKey:"member-limit"}).catch((value:unknown)=>value);
    expect(error).toMatchObject({code:"provider_rate_limited",createRejectionCode:"member_limit_reached",retryable:true});
    expect(JSON.stringify(error)).not.toContain("private member policy");
    expect(JSON.stringify(error)).not.toContain("memberMaxActiveSandboxes");
  });

  describe("uncertified create refusal diagnostics", () => {
    const refusal = (error: Record<string, unknown>, top: Record<string, unknown> = {}) => Response.json({
      ok: false, type: "sandbox.error", status: 429, code: error.code, requestId: "req_test_uncertified",
      error: { status: 429, ...error }, ...top,
    }, { status: 429 });
    const create = (f: ReturnType<typeof fixture>) =>
      f.client.request("/sandboxes", { method: "POST", body: {}, idempotencyKey: "diagnosed" }).catch((value: unknown) => value);
    it("names the unrecognized diagnostic fields, never their values", async () => {
      const f = fixture();
      f.fetcher.mockResolvedValue(refusal({ code: "member_limit_reached", message: "private text",
        details: { memberMaxActiveSandboxes: 0, brandNewField: "private-value", nested: { alsoNew: 1 } } }));
      expect(await create(f)).not.toHaveProperty("createRejectionCode");
      expect(f.diagnostics).toHaveBeenCalledOnce();
      const line = String(f.diagnostics.mock.calls[0]![0]);
      expect(line).toBe("[boat] create refusal not certified (member_limit_reached): unknown_detail_key:alsoNew,unknown_detail_key:brandNewField,unknown_detail_key:nested");
      expect(line).not.toMatch(/private/);
    });
    it("reports unrecognized codes, identifiers and envelope changes", async () => {
      const f = fixture();
      f.fetcher.mockResolvedValueOnce(refusal({ code: "rate_limited" }));
      f.fetcher.mockResolvedValueOnce(refusal({ code: "limit_reached", details: { note: "bx_23456789" } }));
      f.fetcher.mockResolvedValueOnce(refusal({ code: "limit_reached" }, { sandbox: { id: "bx_23456789" } }));
      await create(f); await create(f); await create(f);
      expect(f.diagnostics.mock.calls.map(([line]) => String(line))).toEqual([
        "[boat] create refusal not certified (rate_limited): unrecognized_code",
        "[boat] create refusal not certified (limit_reached): identifier_in_details",
        "[boat] create refusal not certified (limit_reached): unknown_envelope_key:sandbox",
      ]);
    });
    it("bounds the report and redacts field names that are not plain identifiers", async () => {
      const f = fixture();
      const details = Object.fromEntries([...Array.from({ length: 12 }, (_, i) => [`extra${String.fromCharCode(65 + i)}`, i]), ["bad key!", 1]]);
      f.fetcher.mockResolvedValue(refusal({ code: "limit_reached", details }));
      await create(f);
      const line = String(f.diagnostics.mock.calls[0]![0]);
      expect(line.split(":").slice(1).join(":").split(",")).toHaveLength(9);
      expect(line).toContain("unknown_detail_key:<redacted>");
      expect(line).toMatch(/,\+\d+ more$/);
      expect(line).not.toContain("bad key");
    });
    it("cannot change a refusal's classification when diagnostics fail", async () => {
      const fetcher = vi.fn<typeof fetch>();
      const client = new BoatApiClient({ apiKey: "boat_test-only-credential", timeoutMs: 1000, fetch: fetcher,
        diagnostics: () => { throw new Error("sink closed"); } });
      fetcher.mockResolvedValue(refusal({ code: "trial_compute_limit_reached", details: { brandNewField: 1 } }));
      const error = await client.request("/sandboxes", { method: "POST", body: {}, idempotencyKey: "diagnosed" }).catch((value: unknown) => value);
      expect(error).toMatchObject({ code: "provider_budget_exhausted", retryable: false });
      expect(error).not.toHaveProperty("createRejectionCode");
    });
    it("redacts identifier- or token-shaped field names and codes it cannot name", async () => {
      const f = fixture();
      f.fetcher.mockResolvedValue(refusal({ code: "bx_2345abcd", details: { bx_23456789abcd: 1, sk_live_secret: 2 } }));
      await create(f);
      const line = String(f.diagnostics.mock.calls[0]![0]);
      expect(line).toBe("[boat] create refusal not certified (other): unrecognized_code,unknown_detail_key:<redacted>");
    });
    it("orders reasons by severity before truncating", async () => {
      const f = fixture();
      const details = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`field${String.fromCharCode(65 + i)}`, i]));
      f.fetcher.mockResolvedValue(refusal({ code: "limit_reached", details }, { sandbox: { state: "created" } }));
      await create(f);
      expect(String(f.diagnostics.mock.calls[0]![0])).toMatch(/^\[boat\] create refusal not certified \(limit_reached\): unknown_envelope_key:sandbox,unknown_detail_key:fieldA,/);
    });
    it("reports a repeated explanation once", async () => {
      const f = fixture();
      f.fetcher.mockImplementation(async () => refusal({ code: "rate_limited" }));
      await create(f); await create(f);
      expect(f.diagnostics).toHaveBeenCalledOnce();
    });
    it("explains a top-level identifier even when the error object is malformed", async () => {
      const f = fixture();
      f.fetcher.mockResolvedValue(Response.json({ ok: false, type: "sandbox.error", status: 429, code: "limit_reached",
        requestId: "req_test_uncertified", message: "see bx_abc123", error: null }, { status: 429 }));
      await create(f);
      expect(String(f.diagnostics.mock.calls[0]![0])).toBe("[boat] create refusal not certified (limit_reached): error_shape,identifier_in_message");
    });
    it("stays quiet for certified refusals and for requests other than create", async () => {
      const f = fixture();
      f.fetcher.mockResolvedValueOnce(refusal({ code: "member_limit_reached", details: { memberMaxActiveSandboxes: 0 } }));
      f.fetcher.mockResolvedValueOnce(refusal({ code: "rate_limited" }));
      await create(f);
      await f.client.request("/sandboxes/bx_23456789/resume", { method: "POST", idempotencyKey: "resume" }).catch(() => undefined);
      expect(f.diagnostics).not.toHaveBeenCalled();
    });
  });

  it("accepts the known bounded limit diagnostics without retaining their values", async () => {
    const f=fixture();
    f.fetcher.mockResolvedValue(Response.json({
      ok:false,type:"sandbox.error",status:429,code:"limit_reached",requestId:"req_test_limit",
      error:{code:"limit_reached",status:429,message:"private account",details:{
        currentLimits:{activeSandboxes:2,startsPerDay:75},maxActiveSandboxes:2,
        sandboxPlanTiers:[{key:"trial",dollars:0}],status:"blocked",
      }},
    },{status:429}));
    const error=await f.client.request("/sandboxes",{method:"POST",idempotencyKey:"known-limit"}).catch((value:unknown)=>value);
    expect(error).toMatchObject({createRejectionCode:"limit_reached",retryable:true});
    expect(JSON.stringify(error)).not.toContain("private account");
    expect(JSON.stringify(error)).not.toContain("currentLimits");
  });
});
