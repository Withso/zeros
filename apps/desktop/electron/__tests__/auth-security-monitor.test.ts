import { afterEach, describe, expect, it, vi } from "vitest";
import { resetSignedOutLogForTests } from "../auth-signed-out-log";

import {
  WorkOSDesktopSecurityMonitor,
  consumeSecurityEventStream,
  securityStreamEndLog,
  desktopSecurityEventAction,
  readyAnnouncesCatalogEvents,
  readyOffersAccountStream,
  snapshotOffersAccountStream,
  cloudCatalogChange,
} from "../auth-security-monitor";

function stream(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

describe("desktop WorkOS security lifecycle", () => {
  it("invalidates discovery after a truncated reconnect snapshot even with an unchanged prefix",async()=>{
    let cursor=1;
    const emit=vi.fn(),monitor=new WorkOSDesktopSecurityMonitor({baseUrl:"https://api.example.test",connectStreams:false,
      getSession:async()=>({provider:"workos",accessToken:"test-access",accountId:"account",sessionId:"session"}),clearSession:()=>false,emit,
      fetch:async()=>Response.json({account:{id:"account",status:"active",revision:1},session:{id:"session",status:"active"},organizations:[],
        workspaces:[{id:"workspace",organizationId:"org",role:"viewer",accessRevision:1}],workspacesTruncated:true,cursor})});
    expect(await monitor.revalidate("launch",true)).toBe("active");cursor=2;
    expect(await monitor.revalidate("reconnect",true)).toBe("active");
    expect(emit).toHaveBeenCalledWith("auth-security-event",expect.objectContaining({kind:"snapshot.changed"}));
    await monitor.stop();
  });
  it("says whether a changed reconciliation snapshot moved the account's own revision, or only organization and workspace data",async()=>{
    let accountRevision=1,dataRevision=1;
    const emit=vi.fn(),monitor=new WorkOSDesktopSecurityMonitor({baseUrl:"https://api.example.test",connectStreams:false,
      getSession:async()=>({provider:"workos",accessToken:"test-access",accountId:"account",sessionId:"session"}),clearSession:()=>false,emit,
      fetch:async()=>Response.json({account:{id:"account",status:"active",revision:accountRevision},session:{id:"session",status:"active"},organizations:[],
        workspaces:[{id:"workspace",organizationId:"org",role:"viewer",accessRevision:1,dataRevision}],workspacesTruncated:false,cursor:1})});
    expect(await monitor.revalidate("launch",true)).toBe("active");
    dataRevision=2;
    expect(await monitor.revalidate("reconnect",true)).toBe("active");
    expect(emit).toHaveBeenLastCalledWith("auth-security-event",expect.objectContaining({kind:"snapshot.changed",accountRevisionChanged:false}));
    accountRevision=2;
    expect(await monitor.revalidate("reconnect",true)).toBe("active");
    expect(emit).toHaveBeenLastCalledWith("auth-security-event",expect.objectContaining({kind:"snapshot.changed",accountRevisionChanged:true}));
    await monitor.stop();
  });
  it("keeps a Zeros Dev preview's router path and refuses any other path", async () => {
    const preview = "https://dev-api.zeros.build/p/zd-2/0123456789ab";
    const fetcher = vi.fn(async () => Response.json({ error: { code: "unavailable" } }, { status: 503 }));
    const monitor = new WorkOSDesktopSecurityMonitor({ baseUrl: preview, connectStreams: false,
      getSession: async () => ({ provider: "workos", accessToken: "test-access", accountId: "account", sessionId: "session" }),
      clearSession: () => false, emit: vi.fn(), fetch: fetcher as unknown as typeof fetch });
    await monitor.revalidate("launch", true);
    expect((fetcher.mock.calls[0] as unknown[])[0]).toBe(`${preview}/v1/auth/snapshot`);
    await monitor.stop();
    for (const baseUrl of [`${preview}/v1`, "https://dev-api.example.test/p/zd-2/0123456789ab", "https://api.example.test/prefix"])
      expect(() => new WorkOSDesktopSecurityMonitor({ baseUrl, connectStreams: false, emit: vi.fn() } as never)).toThrow(/origin/);
  });
  it("re-reads the session after an account switch that lands during a check in flight", async () => {
    let active = "account-b";
    const read = vi.fn(async () => ({ provider: "workos" as const, accessToken: `token-${active}`, accountId: active, sessionId: `session-${active}` }));
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const seen: string[] = [];
    const monitor = new WorkOSDesktopSecurityMonitor({
      baseUrl: "https://api.example.test",
      connectStreams: false,
      getSession: read,
      clearSession: () => false,
      emit: vi.fn(),
      fetch: (async (_url: string, init: RequestInit) => {
        const bearer = String((init.headers as Record<string, string>).authorization).replace("Bearer token-", "");
        seen.push(bearer);
        if (seen.length === 1) await held;
        return Response.json({ account: { id: bearer, status: "active", revision: 1 }, session: { id: `session-${bearer}`, status: "active" },
          organizations: [], workspaces: [], workspacesTruncated: false, cursor: 1 });
      }) as unknown as typeof fetch,
    });
    const first = monitor.revalidate("session_changed", true);
    await vi.waitFor(() => expect(seen).toEqual(["account-b"]));
    active = "account-a";
    void monitor.revalidate("session_changed", true);
    release();
    await first;
    await vi.waitFor(() => expect(seen).toEqual(["account-b", "account-a"]));
    await monitor.stop();
  });

  it("parses bounded SSE frames across arbitrary transport chunks", async () => {
    const frames: Array<{ event: string; id: string | null; data: string }> = [];
    await consumeSecurityEventStream(
      stream([
        "event: ready\nda",
        "ta: {\"cursor\":4}\n\nid: 5\nevent: organization.access_",
        "revoked\ndata: {\"sequence\":5,\"organizationId\":\"org-a\"}\n\n",
      ]),
      (frame) => {
        frames.push(frame);
      },
    );
    expect(frames).toEqual([
      { event: "ready", id: null, data: '{"cursor":4}' },
      {
        event: "organization.access_revoked",
        id: "5",
        data: '{"sequence":5,"organizationId":"org-a"}',
      },
    ]);
  });

  it("rejects an oversized SSE event instead of buffering it", async () => {
    await expect(
      consumeSecurityEventStream(
        stream([`event: organization.data_changed\ndata: ${"x".repeat(65 * 1024)}\n\n`]),
        () => undefined,
      ),
    ).rejects.toThrow(/exceeded its bound/);
  });

  it("treats account/session revocation as terminal and organization changes as refreshes", () => {
    expect(desktopSecurityEventAction("account.revoked")).toBe("sign_out");
    expect(desktopSecurityEventAction("session.revoked")).toBe("sign_out");
    expect(
      desktopSecurityEventAction("organization.authorization_changed"),
    ).toBe("refresh");
    expect(desktopSecurityEventAction("heartbeat")).toBe("none");
  });

  it("clears only the captured WorkOS session on a definitive snapshot rejection", async () => {
    const clear = vi.fn(() => true);
    const emit = vi.fn();
    const monitor = new WorkOSDesktopSecurityMonitor({
      baseUrl: "https://api-alpha.zeros.build",
      getSession: async () => ({
        provider: "workos",
        accessToken: "access",
        accountId: "00000000-0000-4000-8000-000000000001",
        sessionId: "session_example",
      }),
      clearSession: clear,
      emit,
      fetch: vi.fn(async () =>
        Response.json({ error: { code: "session_revoked" } }, { status: 401 }),
      ) as unknown as typeof fetch,
      connectStreams: false,
    });

    await expect(monitor.revalidate("launch", true)).resolves.toBe("signed_out");
    expect(clear).toHaveBeenCalledWith({
      accountId: "00000000-0000-4000-8000-000000000001",
      sessionId: "session_example",
    });
    expect(emit).toHaveBeenCalledWith("auth-security-revoked", {
      reason: "session_revoked",
    });
  });

  it("logs one signed-out line for a snapshot rejection, with its code and status and no identity", async () => {
    resetSignedOutLogForTests();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const monitor = new WorkOSDesktopSecurityMonitor({
        baseUrl: "https://api-alpha.zeros.build",
        getSession: async () => ({ provider: "workos", accessToken: "access", accountId: "00000000-0000-4000-8000-000000000001", sessionId: "session_example" }),
        clearSession: () => true, emit: vi.fn(),
        fetch: vi.fn(async () => Response.json({ error: { code: "session_revoked" } }, { status: 401 })) as unknown as typeof fetch,
        connectStreams: false,
      });
      await expect(monitor.revalidate("launch", true)).resolves.toBe("signed_out");
      const lines = warn.mock.calls.map(([line]) => String(line)).filter(line => line.startsWith("[auth] signed out"));
      expect(lines).toEqual(["[auth] signed out reason=snapshot_401 code=session_revoked status=401"]);
      expect(warn.mock.calls.flat().join(" ")).not.toMatch(/session_example|00000000-0000-4000-8000-000000000001|access/);
    } finally { warn.mockRestore(); }
  });

  it("retains the session across network and server outages", async () => {
    const clear = vi.fn(() => true);
    const session = {
      provider: "workos" as const,
      accessToken: "access",
      accountId: "00000000-0000-4000-8000-000000000001",
      sessionId: "session_example",
    };
    const unavailable = new WorkOSDesktopSecurityMonitor({
      baseUrl: "https://api-alpha.zeros.build",
      getSession: async () => session,
      clearSession: clear,
      emit: vi.fn(),
      fetch: vi.fn(async () => {
        throw new TypeError("offline");
      }) as unknown as typeof fetch,
      connectStreams: false,
    });
    await expect(unavailable.revalidate("resume", true)).resolves.toBe(
      "transient",
    );
    expect(clear).not.toHaveBeenCalled();

    const serverError = new WorkOSDesktopSecurityMonitor({
      baseUrl: "https://api-alpha.zeros.build",
      getSession: async () => session,
      clearSession: clear,
      emit: vi.fn(),
      fetch: vi.fn(async () => new Response("unavailable", { status: 503 })) as unknown as typeof fetch,
      connectStreams: false,
    });
    await expect(serverError.revalidate("focus", true)).resolves.toBe(
      "transient",
    );
    expect(clear).not.toHaveBeenCalled();
  });

  it("keeps the snapshot timeout active while a response body is stalled", async () => {
    vi.useFakeTimers();
    try {
      const monitor = new WorkOSDesktopSecurityMonitor({
        baseUrl: "https://api-alpha.zeros.build",
        getSession: async () => ({
          provider: "workos",
          accessToken: "access",
          accountId: "00000000-0000-4000-8000-000000000001",
          sessionId: "session_example",
        }),
        clearSession: vi.fn(() => true),
        emit: vi.fn(),
        fetch: vi.fn(async (_url, init) => {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              init?.signal?.addEventListener("abort", () => {
                controller.error(new Error("aborted"));
              });
            },
          });
          return new Response(body, {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }) as unknown as typeof fetch,
        connectStreams: false,
      });
      const outcome = monitor.revalidate("launch", true);

      await vi.advanceTimersByTimeAsync(10_001);
      await expect(outcome).resolves.toBe("transient");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a network-dropped stream as a reconnect, not a warning", () => {
    expect(securityStreamEndLog(new TypeError("fetch failed"))).toEqual({
      level: "log",
      message: "[auth-security] stream interrupted by the network; reconnecting",
    });
    expect(securityStreamEndLog(new Error("security stream unavailable"))).toEqual({
      level: "warn",
      message: "[auth-security] stream ended: Error",
    });
  });
});

describe("R1 catalog-events-v1 on the account events stream", () => {
  it("reads the feature from the ready frame only", () => {
    expect(readyAnnouncesCatalogEvents('{"cursor":4,"features":["catalog-events-v1"]}')).toBe(true);
    expect(readyAnnouncesCatalogEvents('{"cursor":4}')).toBe(false);
    expect(readyAnnouncesCatalogEvents('{"features":"catalog-events-v1"}')).toBe(false);
    expect(readyAnnouncesCatalogEvents("not json")).toBe(false);
    expect(readyAnnouncesCatalogEvents("")).toBe(false);
  });

  it("turns organization.data_changed for a cloud workspace into a catalog change carrying no content", () => {
    const base = { sequence: 5, kind: "organization.data_changed" as const, organizationId: "org", workspaceId: null, accountRevision: null,
      authorizationRevision: null, dataRevision: 3, createdAt: "2026-11-13T00:00:00Z" };
    for (const change of ["created", "document", "lifecycle", "pull_request", "deleted"])
      expect(cloudCatalogChange({ ...base, payload: { resource: "cloud_workspace", workspaceId: "ws", change } })).toEqual({ organizationId: "org", workspaceId: "ws", change });
    expect(cloudCatalogChange({ ...base, payload: { resource: "members" } })).toBeNull();
    expect(cloudCatalogChange({ ...base, payload: { resource: "cloud_workspace", workspaceId: "ws", change: "renamed" } })).toBeNull();
    expect(cloudCatalogChange({ ...base, kind: "organization.access_revoked" as never, payload: { resource: "cloud_workspace", workspaceId: "ws", change: "document" } })).toBeNull();
    expect(cloudCatalogChange({ ...base, organizationId: null, payload: { resource: "cloud_workspace", workspaceId: "ws", change: "document" } })).toBeNull();
  });

  it("keeps an upstream-only hint's detail:false (AUTH_EVENTS_CATALOG_SCOPE) and ignores any other detail value", () => {
    const base = { sequence: 5, kind: "organization.data_changed" as const, organizationId: "org", workspaceId: null, accountRevision: null,
      authorizationRevision: null, dataRevision: 3, createdAt: "2026-11-13T00:00:00Z" };
    const change = (detail: unknown) => cloudCatalogChange({ ...base, payload: { resource: "cloud_workspace", workspaceId: "ws", change: "pull_request", detail } });
    expect(change(false)).toEqual({ organizationId: "org", workspaceId: "ws", change: "pull_request", detail: false });
    for (const detail of [true, "false", 0, null, undefined]) expect(change(detail)).toEqual({ organizationId: "org", workspaceId: "ws", change: "pull_request" });
  });
});

describe("R1 catalog-events-v1 current state", () => {
  it("reports the stream's current catalog-events state to a renderer that subscribes late", async () => {
    const { cloudCatalogStreamState } = await import("../auth-security-monitor");
    const emit = vi.fn();
    const monitor = new WorkOSDesktopSecurityMonitor({ baseUrl: "https://api.example.test", connectStreams: false, emit } as never);
    expect(cloudCatalogStreamState()).toEqual({ catalogEvents: false });
    (monitor as unknown as { setCatalogEvents(on: boolean): void }).setCatalogEvents(true);
    expect(cloudCatalogStreamState()).toEqual({ catalogEvents: true });
    expect(emit).toHaveBeenCalledWith("cloud-catalog-stream", { catalogEvents: true });
    (monitor as unknown as { setCatalogEvents(on: boolean): void }).setCatalogEvents(false);
    expect(cloudCatalogStreamState()).toEqual({ catalogEvents: false });
  });
});

describe("account-stream-v1 offer on the account events stream", () => {
  const API = "https://api-alpha.zeros.build";
  const ready = (value: Record<string, unknown>) => JSON.stringify({ cursor: 4, ...value });
  it("takes the socket URL only with the feature, over wss, on the API's own host: the bearer token goes nowhere else", () => {
    const url = "wss://api-alpha.zeros.build/v2/cloud/account-stream";
    // Hosts that share only a suffix, including a public one such as a hosting provider's, are different services.
    for (const [api, other] of [[API, "wss://realtime-alpha.zeros.build/v2/cloud/account-stream"],
      ["https://zeros-api.up.railway.app", "wss://someone-else.up.railway.app/v2/cloud/account-stream"],
      ["https://zeros.pages.dev", "wss://other.pages.dev/s"], [API, "wss://api-alpha.zeros.build:8443/s"]] as const)
      expect(readyOffersAccountStream(ready({ features: ["account-stream-v1"], accountStreamUrl: other }), api), other).toBeNull();
    expect(readyOffersAccountStream(ready({ features: ["account-stream-v1"], accountStreamUrl: "wss://dev-api.zeros.build/p/zd-ab12cd34/0123456789ab/v2/cloud/account-stream" }),
      "https://dev-api.zeros.build/p/zd-ab12cd34/0123456789ab")).toBe("wss://dev-api.zeros.build/p/zd-ab12cd34/0123456789ab/v2/cloud/account-stream");
    expect(readyOffersAccountStream(ready({ features: ["account-stream-v1"], accountStreamUrl: url }), API)).toBe(url);
    expect(readyOffersAccountStream(ready({ features: [], accountStreamUrl: url }), API)).toBeNull();
    expect(readyOffersAccountStream(ready({ features: ["account-stream-v1"] }), API)).toBeNull();
    for (const other of ["ws://api-alpha.zeros.build/v2/cloud/account-stream", "wss://realtime.example.test/v2/cloud/account-stream",
      "wss://zeros.build.example.test/s", "wss://user:pass@api-alpha.zeros.build/s", "https://api-alpha.zeros.build/s", "not a url"])
      expect(readyOffersAccountStream(ready({ features: ["account-stream-v1"], accountStreamUrl: other }), API), other).toBeNull();
    expect(readyOffersAccountStream("not json", API)).toBeNull();
  });

  it("opens the account stream from the snapshot only where it offers topics-v1, under the ready offer's URL rules", async () => {
    const url = `wss://${new URL(API).host}/v2/cloud/account-stream`;
    expect(snapshotOffersAccountStream({ accountStreamUrl: url, accountStreamFeatures: ["topics-v1"] }, API)).toBe(url);
    expect(snapshotOffersAccountStream({ accountStreamUrl: url }, API)).toBeNull();
    expect(snapshotOffersAccountStream({ accountStreamUrl: url, accountStreamFeatures: ["account-stream-v1"] }, API)).toBeNull();
    expect(snapshotOffersAccountStream({ accountStreamFeatures: ["topics-v1"] }, API)).toBeNull();
    for (const other of [url.replace("wss:", "ws:"), "wss://evil.example.test/v2/cloud/account-stream",
      url.replace("wss://", "wss://user:pass@"), url.replace(new URL(API).host, `${new URL(API).hostname}:444`), "not a url"])
      expect(snapshotOffersAccountStream({ accountStreamUrl: other, accountStreamFeatures: ["topics-v1"] }, API), other).toBeNull();
    expect(snapshotOffersAccountStream(null, API)).toBeNull();

    const snapshot = { account: { id: "account", status: "active", revision: 1 }, session: { id: "session", status: "active" },
      organizations: [], workspaces: [], workspacesTruncated: false, cursor: 4 };
    const opened = async (body: Record<string, unknown>) => {
      const accountStream = vi.fn();
      const monitor = new WorkOSDesktopSecurityMonitor({ baseUrl: API, connectStreams: false, emit: vi.fn(), clearSession: vi.fn(() => false),
        getSession: async () => ({ provider: "workos", accessToken: "access", accountId: "account", sessionId: "session" }), accountStream,
        fetch: async () => Response.json(body) } as never);
      expect(await monitor.revalidate("launch", true)).toBe("active");
      return accountStream.mock.calls;
    };
    expect(await opened({ ...snapshot, accountStreamUrl: url, accountStreamFeatures: ["topics-v1"] })).toEqual([[url]]);
    expect(await opened(snapshot)).toEqual([]);
    expect(await opened({ ...snapshot, accountStreamUrl: "wss://evil.example.test/x", accountStreamFeatures: ["topics-v1"] })).toEqual([]);
  });

  it("ends the offer when the session is gone or revoked, never by itself signing out", async () => {
    const accountStream = vi.fn(), clearSession = vi.fn(() => false);
    const idle = new WorkOSDesktopSecurityMonitor({ baseUrl: API, connectStreams: false, emit: vi.fn(), clearSession,
      getSession: async () => null, accountStream } as never);
    expect(await idle.revalidate("launch", true)).toBe("idle");
    expect(accountStream).toHaveBeenLastCalledWith(null);
    const revoked = new WorkOSDesktopSecurityMonitor({ baseUrl: API, connectStreams: false, emit: vi.fn(), clearSession,
      getSession: async () => ({ provider: "workos", accessToken: "access", accountId: "account", sessionId: "session" }), accountStream } as never);
    accountStream.mockClear();
    (revoked as unknown as { terminate(binding: unknown, reason: string): void }).terminate({ accountId: "account", sessionId: "session" }, "session.revoked");
    expect(accountStream).toHaveBeenCalledWith(null);
  });
});

describe("catalog continuity at bearer renewal", () => {
  async function fixture(firstTokenSeconds = 32, features: string[] = ["catalog-events-v1"], tokenSeconds = 300) {
    vi.useFakeTimers();
    const snapshot = { account: { id: "account", status: "active", revision: 1 }, session: { id: "s", status: "active" },
      organizations: [], workspaces: [], workspacesTruncated: false, cursor: 4 };
    const emit = vi.fn(), clearSession = vi.fn(() => true), after: number[] = [];
    let snapshotGate: Promise<void> | undefined, sessionGate: Promise<void> | undefined, snapshots = 0, eventsStatus = 200,
      eventsCode = "session_revoked", snapshotStatus = 200, eventsFailure = false;
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const monitor = new WorkOSDesktopSecurityMonitor({
      baseUrl: "https://api.example.test", emit, clearSession,
      getSession: async () => (await sessionGate, { provider: "workos", accountId: snapshot.account.id, sessionId: snapshot.session.id,
        accessToken: "." + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now()/1000) + (after.length ? tokenSeconds : firstTokenSeconds) })).toString("base64url") + "." }),
      fetch: async (url, init) => {
        if (String(url).endsWith("/snapshot")) {
          snapshots++; await snapshotGate;
          return snapshotStatus === 200 ? Response.json(snapshot) : Response.json({ error: { code: "session_revoked" } }, { status: snapshotStatus });
        }
        after.push(Number(new URL(String(url)).searchParams.get("after")));
        if (eventsFailure) throw new TypeError("fetch failed");
        if (eventsStatus !== 200) return Response.json({ error: { code: eventsCode } }, { status: eventsStatus });
        return new Response(new ReadableStream({ start(controller) {
          body = controller;
          init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")), { once: true });
        } }), { headers: { "content-type": "text/event-stream" } });
      },
    });
    const frame = (event: string, data: object) => body.enqueue(new TextEncoder().encode(
      'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'));
    const ready = () => frame("ready", { features, cursor: after.at(-1) });
    const event = (kind: string, sequence: number) => frame(kind, { sequence, kind, accountRevision: null, dataRevision: null,
      authorizationRevision: null, organizationId: "org", createdAt: "2026-01-01", payload: { resource: "cloud_workspace", workspaceId: "ws", change: "document" } });
    await monitor.revalidate("launch", true);
    ready();
    await vi.advanceTimersByTimeAsync(0);
    const modes = () => emit.mock.calls.filter(([name]) => name === "cloud-catalog-stream").map(([,v]) => v.catalogEvents);
    return { snapshot, emit, clearSession, after, ready, event, frame, modes, monitor, pauseSnapshot: (gate: Promise<void>) => { snapshotGate = gate; },
      drop: () => body.close(), snapshots: () => snapshots,
      refuseEvents: (status: number, code = "session_revoked") => { eventsStatus = status; eventsCode = code; },
      failEvents: (on: boolean) => { eventsFailure = on; }, refuseSnapshot: (status: number) => { snapshotStatus = status; },
      pauseSession: (gate: Promise<void> | undefined) => { sessionGate = gate; } };
  }
  afterEach(() => vi.useRealTimers());
  it.each(["unchanged", "advanced", "revoked"])("resumes the consumed cursor during renewal (%s)", async scenario => {
    const f = await fixture();
    try {
      f.event("organization.data_changed", 5);
      await vi.advanceTimersByTimeAsync(0);
      f.snapshot.cursor = scenario === "unchanged" ? 5 : 6;
      await vi.advanceTimersByTimeAsync(3000);
      expect(f.after).toEqual([4, 5]);
      f.ready();
      if (scenario !== "unchanged") f.event(scenario.startsWith("revoked") ? "session.revoked" : "organization.data_changed", 6);
      await vi.advanceTimersByTimeAsync(0);
      if (scenario.startsWith("revoked")) expect(f.clearSession).toHaveBeenCalledOnce();
      else expect(f.modes()).toEqual([true]);
      expect(f.emit.mock.calls.filter(([name]) => name === "cloud-catalog-changed")).toHaveLength(scenario === "advanced" ? 2 : 1);
    } finally { await f.monitor.stop(); }
  });
  it("states catalog delivery only while the server does, refreshes contact each heartbeat, and ends it with the stream", async () => {
    const f = await fixture();
    const states = () => f.emit.mock.calls.filter(([name]) => name === "cloud-catalog-stream").map(([, value]) => value);
    try {
      // Without catalog-delivery-v1 the renderer sees exactly the catalog-events-v1 announcements.
      f.frame("heartbeat", {});
      await vi.advanceTimersByTimeAsync(0);
      expect(states()).toEqual([{ catalogEvents: true }]);
      f.frame("ready", { features: ["catalog-events-v1"], cursor: 4, delivery: "proven" });
      await vi.advanceTimersByTimeAsync(0);
      const proven = states().at(-1) as { epoch: number; contactAt: number };
      expect(proven).toEqual({ catalogEvents: true, delivery: "proven", epoch: expect.any(Number), contactAt: Date.now() });
      await vi.advanceTimersByTimeAsync(500);
      f.frame("heartbeat", { delivery: "proven" });
      await vi.advanceTimersByTimeAsync(0);
      expect(states().at(-1)).toEqual({ ...proven, contactAt: Date.now() });
      expect((await import("../auth-security-monitor")).cloudCatalogStreamState()).toEqual({ ...proven, contactAt: Date.now() });
      f.frame("heartbeat", { delivery: "polled" });
      await vi.advanceTimersByTimeAsync(0);
      expect(states().at(-1)).toMatchObject({ catalogEvents: true, delivery: "polled", epoch: proven.epoch });
      f.frame("heartbeat", { delivery: "proven" });
      await vi.advanceTimersByTimeAsync(0);
      // A planned renewal keeps catalog events on, but the ended stream's delivery ends at once with a new epoch.
      await vi.advanceTimersByTimeAsync(3000);
      expect(states().at(-1)).toEqual({ catalogEvents: true });
      f.frame("ready", { features: ["catalog-events-v1"], cursor: f.after.at(-1), delivery: "proven" });
      await vi.advanceTimersByTimeAsync(0);
      const renewed = states().at(-1) as { epoch: number };
      expect(renewed).toMatchObject({ catalogEvents: true, delivery: "proven" });
      expect(renewed.epoch).toBeGreaterThan(proven.epoch);
      f.drop();
      await vi.advanceTimersByTimeAsync(0);
      expect(states().at(-1)).toEqual({ catalogEvents: false });
    } finally { await f.monitor.stop(); }
  });
  it("hands main's own consumers the same hints and stream state the renderer receives", async () => {
    const { onCloudCatalogSignal, cloudCatalogLive } = await import("../cloud-catalog-signals");
    const signals: unknown[] = [];
    const off = onCloudCatalogSignal(signal => signals.push(signal));
    const f = await fixture();
    try {
      expect(cloudCatalogLive()).toBe(true);
      f.event("organization.data_changed", 5);
      await vi.advanceTimersByTimeAsync(0);
      expect(signals).toEqual([{ kind: "stream", live: true }, { kind: "hint", workspaceId: "ws" }]);
    } finally { off(); await f.monitor.stop(); }
    expect(cloudCatalogLive()).toBe(false);
  });
  it("gives main's consumers no hint for an upstream-only move, while the renderer still hears it", async () => {
    const { onCloudCatalogSignal } = await import("../cloud-catalog-signals");
    const signals: unknown[] = [];
    const off = onCloudCatalogSignal(signal => signals.push(signal));
    const f = await fixture();
    try {
      f.frame("organization.data_changed", { sequence: 5, kind: "organization.data_changed", accountRevision: null, dataRevision: null,
        authorizationRevision: null, organizationId: "org", createdAt: "2026-01-01",
        payload: { resource: "cloud_workspace", workspaceId: "ws", change: "pull_request", detail: false } });
      await vi.advanceTimersByTimeAsync(0);
      expect(f.emit).toHaveBeenCalledWith("cloud-catalog-changed", { organizationId: "org", workspaceId: "ws", change: "pull_request", detail: false });
      expect(signals).toEqual([{ kind: "stream", live: true }]);
    } finally { off(); await f.monitor.stop(); }
  });
  it("reconnects a valid session after an unsequenced authentication change", async () => {
    const f = await fixture();
    try {
      await vi.advanceTimersByTimeAsync(3000);
      f.ready();
      f.frame("session.revoked", { reason: "authentication_changed" });
      f.drop();
      await vi.advanceTimersByTimeAsync(1100);
      expect(f.clearSession).not.toHaveBeenCalled();
      expect(f.emit).not.toHaveBeenCalledWith("auth-security-revoked", expect.anything());
      expect(f.after).toHaveLength(3);
      f.ready();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.modes()).toEqual([true, false, true]);
    } finally { await f.monitor.stop(); }
  });
  it("connects the replacement session when the old one is revoked during its snapshot", async () => {
    const f = await fixture();
    let release!: () => void;
    try {
      f.snapshot.session.id = "replacement";
      f.clearSession.mockReturnValue(false);
      f.pauseSnapshot(new Promise(resolve => { release = resolve; }));
      const checking = f.monitor.revalidate("switch", true);
      await vi.advanceTimersByTimeAsync(0);
      f.event("session.revoked", 5);
      await vi.advanceTimersByTimeAsync(0);
      expect(f.clearSession).toHaveBeenCalledWith({ accountId: "account", sessionId: "s" });
      release();
      await checking;
      await vi.advanceTimersByTimeAsync(0);
      expect(f.after).toHaveLength(2);
      f.ready();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.modes()).toEqual([true, false, true]);
    } finally { release(); await f.monitor.stop(); }
  });
  it.each(["unplanned drop", "late snapshot", "scope change"])("reads once from the new snapshot cursor after a %s", async reason => {
    const f = await fixture();
    let release: (() => void) | undefined;
    try {
      f.snapshot.cursor = 9;
      if (reason === "unplanned drop") f.drop();
      if (reason === "scope change") f.snapshot.account.revision++;
      if (reason === "late snapshot") {
        f.pauseSnapshot(new Promise(resolve => { release = resolve; }));
        await vi.advanceTimersByTimeAsync(8000);
        release!();
      }
      await vi.advanceTimersByTimeAsync(3000);
      expect(f.after).toEqual([4, 9]);
      f.ready();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.modes()).toEqual([true, false, true]);
    } finally { release?.(); await f.monitor.stop(); }
  });
  it.each([false, true])("disconnects after 150 seconds of silence (intervening heartbeat: %s)", async heartbeat => {
    const f = await fixture(300);
    try {
      if (heartbeat) {
        await vi.advanceTimersByTimeAsync(60_000);
        f.frame("heartbeat", {});
        await vi.advanceTimersByTimeAsync(0);
      }
      await vi.advanceTimersByTimeAsync(149_000);
      expect(f.modes()).toEqual([true]);
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.modes()).toEqual([true, false]);
      await vi.advanceTimersByTimeAsync(1000);
      expect(f.after).toHaveLength(2);
    } finally { await f.monitor.stop(); }
  });
  it("keeps a quiet catalog live through ten minutes of heartbeats and token renewals", async () => {
    const f = await fixture(300);
    try {
      let streams = 1;
      for (let second = 1; second <= 600; second++) {
        await vi.advanceTimersByTimeAsync(1000);
        if (f.after.length !== streams) { streams = f.after.length; f.ready(); }
        if (second % 60 === 0) f.frame("heartbeat", {});
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(f.modes()).toEqual([true]);
      expect(f.emit.mock.calls.some(([name]) => name === "cloud-catalog-changed")).toBe(false);
    } finally { await f.monitor.stop(); }
  });
  describe("security-resume-v1 (AUTH_EVENTS_RESUME)", () => {
    const RESUME = ["catalog-events-v1", "security-resume-v1"];
    it("reopens a planned renewal at the consumed cursor without a snapshot, keeping the catalog live", async () => {
      const f = await fixture(32, RESUME);
      try {
        f.event("organization.data_changed", 5);
        await vi.advanceTimersByTimeAsync(3000);
        expect(f.after).toEqual([4, 5]);
        expect(f.snapshots()).toBe(1);
        f.ready();
        await vi.advanceTimersByTimeAsync(0);
        expect(f.modes()).toEqual([true]);
        f.event("session.revoked", 6);
        await vi.advanceTimersByTimeAsync(0);
        expect(f.clearSession).toHaveBeenCalledOnce();
      } finally { await f.monitor.stop(); }
    });
    it("takes the snapshot at a renewal when the stream did not offer it", async () => {
      const f = await fixture(32);
      try {
        await vi.advanceTimersByTimeAsync(3000);
        expect(f.after).toEqual([4, 4]);
        expect(f.snapshots()).toBe(2);
      } finally { await f.monitor.stop(); }
    });
    it.each(["unplanned drop", "session changed"])("still takes the snapshot after a %s", async reason => {
      const f = await fixture(32, RESUME);
      try {
        if (reason === "unplanned drop") f.drop();
        if (reason === "session changed") f.snapshot.session.id = "other";
        await vi.advanceTimersByTimeAsync(3000);
        // A resume binds only the session its stream was opened for; another one goes back through the snapshot.
        expect(f.snapshots()).toBe(2);
        expect(f.after).toEqual([4, 4]);
      } finally { await f.monitor.stop(); }
    });
    it("signs out with the refusal's own reason when the resumed stream is refused", async () => {
      const f = await fixture(32, RESUME);
      try {
        f.refuseEvents(401, "account_deactivated");
        await vi.advanceTimersByTimeAsync(3000);
        expect(f.snapshots()).toBe(1);
        expect(f.clearSession).toHaveBeenCalledOnce();
        expect(f.emit).toHaveBeenCalledWith("auth-security-revoked", { reason: "account_deactivated" });
      } finally { await f.monitor.stop(); }
    });
    it.each(["status 503", "network error"])("goes back through the snapshot after a resumed open fails with a %s", async failure => {
      const f = await fixture(32, RESUME);
      try {
        if (failure === "status 503") f.refuseEvents(503); else f.failEvents(true);
        await vi.advanceTimersByTimeAsync(3000);
        expect(f.after).toEqual([4, 4]);
        expect(f.snapshots()).toBe(1);
        f.refuseEvents(200); f.failEvents(false);
        await vi.advanceTimersByTimeAsync(2000);
        expect(f.snapshots()).toBe(2);
        expect(f.clearSession).not.toHaveBeenCalled();
      } finally { await f.monitor.stop(); }
    });
    it("stops resuming once a resumed stream's ready withdraws the offer", async () => {
      const f = await fixture(32, RESUME);
      try {
        await vi.advanceTimersByTimeAsync(3000);
        expect(f.snapshots()).toBe(1);
        f.frame("ready", { features: ["catalog-events-v1"], cursor: 4 });
        while (f.after.length < 3) await vi.advanceTimersByTimeAsync(1000);
        expect(f.snapshots()).toBe(2);
      } finally { await f.monitor.stop(); }
    });
    it("takes the snapshot when the session read outlasts the handoff", async () => {
      const f = await fixture(32, RESUME);
      let release!: () => void;
      try {
        f.pauseSession(new Promise(resolve => { release = resolve; }));
        await vi.advanceTimersByTimeAsync(8000);
        f.pauseSession(undefined); release();
        await vi.advanceTimersByTimeAsync(0);
        expect(f.snapshots()).toBe(2);
        expect(f.after).toEqual([4, 4]);
      } finally { release?.(); await f.monitor.stop(); }
    });
    it("reruns a forced check that arrives during a resume through the snapshot", async () => {
      const f = await fixture(32, RESUME);
      let release!: () => void;
      try {
        f.pauseSession(new Promise(resolve => { release = resolve; }));
        await vi.advanceTimersByTimeAsync(2500);
        void f.monitor.revalidate("session_changed", true);
        f.pauseSession(undefined); release();
        await vi.advanceTimersByTimeAsync(0);
        expect(f.snapshots()).toBe(2);
        expect(f.after.at(-1)).toBe(4);
      } finally { release?.(); await f.monitor.stop(); }
    });
    it.each([["eight resumes", 60, 8], ["thirty minutes", 300, 6]])("reconciles through the snapshot after %s", async (_bound, seconds, resumes) => {
      const f = await fixture(seconds, RESUME, seconds);
      try {
        // The snapshot restarts the count: the renewal after it resumes again.
        for (let cycle = 1; cycle <= resumes + 2; cycle++) {
          const streams = f.after.length;
          for (let second = 0; f.after.length === streams; second++) {
            await vi.advanceTimersByTimeAsync(1000);
            if (second % 60 === 59) f.frame("heartbeat", {});
          }
          f.ready();
          await vi.advanceTimersByTimeAsync(0);
          expect([cycle, f.snapshots()]).toEqual([cycle, cycle <= resumes ? 1 : 2]);
        }
        expect(f.modes()).toEqual([true]);
      } finally { await f.monitor.stop(); }
    });
    it.each(["closes the stream", "the renewal comes first"])("judges an unsequenced revocation through the snapshot when the server %s", async order => {
      const f = await fixture(32, RESUME);
      try {
        await vi.advanceTimersByTimeAsync(3000);
        f.ready();
        await vi.advanceTimersByTimeAsync(0);
        expect(f.snapshots()).toBe(1);
        f.refuseSnapshot(401);
        f.frame("session.revoked", { reason: "authentication_changed" });
        if (order === "closes the stream") { f.drop(); await vi.advanceTimersByTimeAsync(1100); }
        else for (let second = 1; f.snapshots() < 2 && f.after.length < 3; second++) {
          await vi.advanceTimersByTimeAsync(1000);
          if (second % 60 === 0) f.frame("heartbeat", {});
        }
        expect(f.snapshots()).toBe(2);
        expect(f.after).toHaveLength(2);
        expect(f.clearSession).toHaveBeenCalledOnce();
      } finally { await f.monitor.stop(); }
    });
    it("keeps ten quiet minutes of renewals to the launch snapshot", async () => {
      const f = await fixture(300, RESUME);
      try {
        let streams = 1;
        for (let second = 1; second <= 600; second++) {
          await vi.advanceTimersByTimeAsync(1000);
          if (f.after.length !== streams) { streams = f.after.length; f.ready(); }
          if (second % 60 === 0) f.frame("heartbeat", {});
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(f.after.length).toBeGreaterThanOrEqual(3);
        expect(f.snapshots()).toBe(1);
        expect(f.modes()).toEqual([true]);
      } finally { await f.monitor.stop(); }
    });
  });
  it.each(["network", "late", "scope", "identity", "cursor reset"])("requires repair after %s", async reason => {
    const f = await fixture();
    try {
      if (reason === "network") f.drop();
      if (reason === "scope") f.snapshot.account.revision++;
      if (reason === "identity") f.snapshot.session.id = "other";
      if (reason === "cursor reset") f.snapshot.cursor = 1;
      await vi.advanceTimersByTimeAsync(reason === "network" ? 1100 : 3000);
      if (reason === "late") {
        // Keep the replacement connection alive while its ready is delayed.
        await vi.advanceTimersByTimeAsync(5001);
      }
      f.ready();
      await vi.advanceTimersByTimeAsync(0);
      expect(f.modes()).toEqual([true, false, true]);
    } finally { await f.monitor.stop(); }
  });
});

describe("the security topic on the account stream (AUTH_EVENTS_TOPIC)", () => {
  const API = "https://api.example.test", URL_ = "wss://api.example.test/v2/cloud/account-stream";
  type Handler = Parameters<NonNullable<ConstructorParameters<typeof WorkOSDesktopSecurityMonitor>[0]["securityTopic"]>>[0];
  async function fixture(options: { offered?: boolean } = {}) {
    const offer = { accountStreamUrl: URL_, accountStreamFeatures: ["topics-v1"] };
    const snapshot: Record<string, unknown> & { cursor: number; session: { id: string; status: string } } = {
      account: { id: "account", status: "active", revision: 1 }, session: { id: "session", status: "active" },
      organizations: [], workspaces: [], workspacesTruncated: false, cursor: 4, ...(options.offered === false ? {} : offer) };
    const emit = vi.fn(), clearSession = vi.fn(() => true), accountStream = vi.fn(), routes: number[] = [], handlers: Handler[] = [], closes: number[] = [];
    const routeSignals: AbortSignal[] = [];
    let snapshots = 0, snapshotStatus = 200, session: { provider: string; accountId: string; sessionId: string; accessToken: string } | null =
      { provider: "workos", accountId: "account", sessionId: "session", accessToken: "access" };
    const monitor = new WorkOSDesktopSecurityMonitor({
      baseUrl: API, emit, clearSession, accountStream, logger: { warn: vi.fn(), error: vi.fn(), log: vi.fn() },
      getSession: async () => session as never,
      securityTopic: handler => { const index = handlers.push(handler) - 1; return { close: () => { closes.push(index); } }; },
      fetch: async (url, init) => {
        if (String(url).endsWith("/snapshot")) {
          snapshots++;
          return snapshotStatus === 200 ? Response.json(snapshot) : Response.json({ error: { code: "session_revoked" } }, { status: snapshotStatus });
        }
        routes.push(Number(new URL(String(url)).searchParams.get("after")));
        if (init?.signal) routeSignals.push(init.signal);
        return new Response(new ReadableStream({ start(controller) {
          init?.signal?.addEventListener("abort", () => controller.error(new Error("aborted")), { once: true });
        } }), { headers: { "content-type": "text/event-stream" } });
      },
    });
    const event = (kind: string, sequence: number) => ({ sequence, kind, accountRevision: null, dataRevision: null, authorizationRevision: null,
      organizationId: "org", createdAt: "2026-01-01", payload: { resource: "cloud_workspace", workspaceId: "ws", change: "document" } });
    expect(await monitor.revalidate("launch", true)).toBe("active");
    return { monitor, emit, clearSession, accountStream, routes, routeSignals, handlers, closes, event, snapshot, snapshots: () => snapshots,
      refuseSnapshot: (status: number) => { snapshotStatus = status; },
      offer: (on: boolean) => { if (on) Object.assign(snapshot, offer); else { delete snapshot.accountStreamUrl; delete snapshot.accountStreamFeatures; } },
      session: (sessionId: string | null) => { session = sessionId ? { ...session!, sessionId } : null; if (sessionId) snapshot.session.id = sessionId; } };
  }
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  afterEach(() => vi.useRealTimers());

  it("carries the stream on the topic from the consumed cursor, and opens the route there only after a fallback", async () => {
    const f = await fixture();
    try {
      expect([f.handlers.length, f.routes]).toEqual([1, []]);
      const topic = f.handlers[0]!;
      expect(topic.request()).toEqual({ topic: "security", afterOffset: 4 });
      topic.subscribed({ cursor: 4, features: ["catalog-events-v1", "account-stream-v1"], accountStreamUrl: URL_ });
      expect(f.accountStream).toHaveBeenLastCalledWith(URL_);
      topic.message("organization.data_changed", f.event("organization.data_changed", 5), 5);
      expect(f.emit).toHaveBeenCalledWith("cloud-catalog-changed", expect.objectContaining({ workspaceId: "ws" }));
      // A resubscribe (after an interruption) asks for what follows the last event delivered.
      topic.interrupted("socket");
      expect(topic.request()).toEqual({ topic: "security", afterOffset: 5 });
      topic.fallback("not_served");
      await settle();
      expect(f.routes).toEqual([5]);
      expect(f.snapshots()).toBe(1);
      // This session's stream stays on the route: a later check does not register the topic again.
      await f.monitor.revalidate("online", true);
      expect(f.handlers).toHaveLength(1);
    } finally { await f.monitor.stop(); }
  });

  it("signs out on a revocation the topic delivers, and has the snapshot judge a topic that ended revoked", async () => {
    const f = await fixture();
    try {
      f.handlers[0]!.subscribed({ cursor: 4, features: ["catalog-events-v1"] });
      f.handlers[0]!.message("session.revoked", f.event("session.revoked", 5), 5);
      expect(f.clearSession).toHaveBeenCalledOnce();
      expect(f.closes).toEqual([0]);
    } finally { await f.monitor.stop(); }

    const g = await fixture();
    try {
      g.handlers[0]!.subscribed({ cursor: 4, features: ["catalog-events-v1"] });
      // The unsequenced hint is not itself a sign-out: the snapshot decides.
      g.handlers[0]!.message("session.revoked", { reason: "authentication_changed" });
      expect(g.clearSession).not.toHaveBeenCalled();
      g.refuseSnapshot(401);
      g.handlers[0]!.interrupted("ended");
      g.handlers[0]!.fallback("revoked");
      await vi.waitFor(() => expect(g.clearSession).toHaveBeenCalledOnce());
      expect([g.snapshots(), g.routes]).toEqual([2, []]);
    } finally { await g.monitor.stop(); }
  });

  it("falls back to the route when the topic goes silent past two heartbeats", async () => {
    vi.useFakeTimers();
    const f = await fixture();
    try {
      f.handlers[0]!.subscribed({ cursor: 4, features: ["catalog-events-v1"] });
      await vi.advanceTimersByTimeAsync(140_000);
      f.handlers[0]!.message("heartbeat", {});
      await vi.advanceTimersByTimeAsync(140_000);
      expect([f.closes, f.routes]).toEqual([[], []]);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(f.closes).toEqual([0]);
      expect(f.routes).toEqual([4]);
    } finally { await f.monitor.stop(); }
  });

  it("still takes the snapshot every 30 minutes, keeping the topic open at its own position", async () => {
    vi.useFakeTimers();
    const f = await fixture();
    try {
      const topic = f.handlers[0]!;
      topic.subscribed({ cursor: 4, features: ["catalog-events-v1"] });
      topic.message("organization.data_changed", f.event("organization.data_changed", 5), 5);
      f.snapshot.cursor = 9;
      for (let minute = 0; minute < 30; minute++) { await vi.advanceTimersByTimeAsync(60_000); topic.message("heartbeat", {}); }
      expect(f.snapshots()).toBe(2);
      expect([f.handlers.length, f.closes, f.routes]).toEqual([1, [], []]);
      expect(topic.request()).toEqual({ topic: "security", afterOffset: 5 });
      f.refuseSnapshot(401);
      for (let minute = 0; minute < 30; minute++) { await vi.advanceTimersByTimeAsync(60_000); topic.message("heartbeat", {}); }
      expect(f.clearSession).toHaveBeenCalledOnce();
      expect(f.closes).toEqual([0]);
    } finally { await f.monitor.stop(); }
  });

  it("tries a failed reconciliation snapshot again within minutes, keeping the topic", async () => {
    vi.useFakeTimers();
    const f = await fixture();
    try {
      const topic = f.handlers[0]!;
      topic.subscribed({ cursor: 4, features: ["catalog-events-v1"] });
      f.refuseSnapshot(503);
      for (let minute = 0; minute < 30; minute++) { await vi.advanceTimersByTimeAsync(60_000); topic.message("heartbeat", {}); }
      expect(f.snapshots()).toBe(2);
      f.refuseSnapshot(200);
      for (let minute = 0; minute < 2; minute++) { await vi.advanceTimersByTimeAsync(60_000); topic.message("heartbeat", {}); }
      expect(f.snapshots()).toBe(3);
      expect([f.handlers.length, f.closes, f.routes]).toEqual([1, [], []]);
      // And the cycle continues from the success.
      for (let minute = 0; minute < 30; minute++) { await vi.advanceTimersByTimeAsync(60_000); topic.message("heartbeat", {}); }
      expect(f.snapshots()).toBe(4);
    } finally { await f.monitor.stop(); }
  });

  it("subscribes again from the snapshot's cursor when its own is past the server's", async () => {
    const f = await fixture();
    try {
      f.handlers[0]!.subscribed({ cursor: 4, features: ["catalog-events-v1"] });
      f.handlers[0]!.message("organization.data_changed", f.event("organization.data_changed", 12), 12);
      f.snapshot.cursor = 9;
      await f.monitor.revalidate("online", true);
      expect([f.closes, f.handlers.length]).toEqual([[0], 2]);
      expect(f.handlers[1]!.request()).toEqual({ topic: "security", afterOffset: 9 });
      // An ordinary check with the cursor behind the server's keeps the topic.
      await f.monitor.revalidate("online", true);
      expect([f.closes, f.handlers.length]).toEqual([[0], 2]);
    } finally { await f.monitor.stop(); }
  });

  it("closes a running route when the topic takes over, never delivering both", async () => {
    const f = await fixture({ offered: false });
    try {
      await settle();
      expect([f.handlers.length, f.routes]).toEqual([0, [4]]);
      f.offer(true);
      await f.monitor.revalidate("online", true);
      expect(f.handlers).toHaveLength(1);
      expect(f.routeSignals[0]!.aborted).toBe(true);
    } finally { await f.monitor.stop(); }
  });

  it("keeps the topic only while offered for the same session, and ignores the calls of a replaced registration", async () => {
    const f = await fixture();
    try {
      const first = f.handlers[0]!;
      first.subscribed({ cursor: 4, features: ["catalog-events-v1"] });
      f.session("other");
      await f.monitor.revalidate("account", true);
      expect([f.closes, f.handlers.length]).toEqual([[0], 2]);
      // The replaced registration's frames and fallback change nothing.
      first.message("session.revoked", f.event("session.revoked", 5), 5);
      first.fallback("not_served");
      await settle();
      expect([f.clearSession.mock.calls.length, f.routes]).toEqual([0, []]);
      f.offer(false);
      await f.monitor.revalidate("online", true);
      await settle();
      expect(f.closes).toEqual([0, 1]);
      expect(f.routes).toEqual([4]);
    } finally { await f.monitor.stop(); }
  });

  it("checks the session before resuming the route on a fallback", async () => {
    const f = await fixture();
    try {
      f.handlers[0]!.subscribed({ cursor: 4, features: ["catalog-events-v1"] });
      f.session(null);
      f.handlers[0]!.fallback("not_served");
      await settle(); await settle();
      expect(f.routes).toEqual([]);
      expect(f.accountStream).toHaveBeenLastCalledWith(null);
    } finally { await f.monitor.stop(); }

    const g = await fixture();
    try {
      g.handlers[0]!.subscribed({ cursor: 4, features: ["catalog-events-v1"] });
      // Another session by now: the snapshot judges it, and the route never opens with the old binding.
      g.session("other");
      g.handlers[0]!.fallback("not_served");
      await vi.waitFor(() => expect(g.snapshots()).toBe(2));
      await settle();
      expect(g.routes).toEqual([]);
    } finally { await g.monitor.stop(); }
  });

  it("opens the route when a topic that ended revoked leaves the session active", async () => {
    const f = await fixture();
    try {
      f.handlers[0]!.subscribed({ cursor: 4, features: ["catalog-events-v1"] });
      f.handlers[0]!.interrupted("ended");
      f.handlers[0]!.fallback("revoked");
      await vi.waitFor(() => expect(f.routes).toEqual([4]));
      expect([f.snapshots(), f.handlers.length, f.clearSession.mock.calls.length]).toEqual([2, 1, 0]);
    } finally { await f.monitor.stop(); }
  });

  it("keeps a replaced registration's ready and interruption from touching the current topic's watchdog", async () => {
    vi.useFakeTimers();
    const f = await fixture();
    try {
      const first = f.handlers[0]!;
      first.subscribed({ cursor: 4, features: ["catalog-events-v1"] });
      f.session("other");
      await f.monitor.revalidate("account", true);
      const second = f.handlers[1]!;
      second.subscribed({ cursor: 4, features: ["catalog-events-v1"] });
      await vi.advanceTimersByTimeAsync(100_000);
      first.subscribed({ cursor: 4, features: ["catalog-events-v1"] });
      first.interrupted("socket");
      // The current topic is silent past its own watchdog, armed by its own ready.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.closes).toEqual([0, 1]);
      expect(f.routes).toEqual([4]);
    } finally { await f.monitor.stop(); }
  });

  it("uses the route when the snapshot offers no topics", async () => {
    const accountStream = vi.fn(), securityTopic = vi.fn(), routes: string[] = [];
    const monitor = new WorkOSDesktopSecurityMonitor({ baseUrl: API, emit: vi.fn(), clearSession: vi.fn(() => false), accountStream, securityTopic,
      getSession: async () => ({ provider: "workos", accountId: "account", sessionId: "session", accessToken: "access" }),
      fetch: async (url: string) => {
        if (String(url).endsWith("/snapshot")) return Response.json({ account: { id: "account", status: "active", revision: 1 },
          session: { id: "session", status: "active" }, organizations: [], workspaces: [], workspacesTruncated: false, cursor: 4 });
        routes.push(String(url));
        return new Response(new ReadableStream(), { headers: { "content-type": "text/event-stream" } });
      } } as never);
    try {
      expect(await monitor.revalidate("launch", true)).toBe("active");
      await settle();
      expect([securityTopic.mock.calls.length, routes.length]).toEqual([0, 1]);
    } finally { await monitor.stop(); }
  });

  describe("cool-off after a fallback the account stream may recover from", () => {
    const READY = { features: ["catalog-events-v1", "security-resume-v1", "account-stream-v1"], accountStreamUrl: URL_ };
    // A route that renews before each 300 s token's end (resume offered), and a check that the topic and the route never
    // carry the stream at once.
    async function renewing() {
      vi.useFakeTimers();
      const snapshot = { account: { id: "account", status: "active", revision: 1 }, session: { id: "session", status: "active" },
        organizations: [], workspaces: [], workspacesTruncated: false, cursor: 4, accountStreamUrl: URL_, accountStreamFeatures: ["topics-v1"] };
      const handlers: Handler[] = [], closed = new Set<number>(), routes: AbortSignal[] = [], overlaps: string[] = [], log = vi.fn();
      let snapshots = 0;
      const openRoutes = () => routes.filter(signal => !signal.aborted).length, openTopics = () => handlers.length - closed.size;
      const monitor = new WorkOSDesktopSecurityMonitor({
        baseUrl: API, emit: vi.fn(), clearSession: vi.fn(() => true), accountStream: vi.fn(), logger: { warn: vi.fn(), error: vi.fn(), log },
        getSession: async () => ({ provider: "workos", accountId: "account", sessionId: "session",
          accessToken: "." + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 300 })).toString("base64url") + "." }),
        securityTopic: handler => {
          if (openRoutes()) overlaps.push(`topic ${handlers.length} while a route is open`);
          const index = handlers.push(handler) - 1;
          return { close: () => { closed.add(index); } };
        },
        fetch: async (url, init) => {
          if (String(url).endsWith("/snapshot")) { snapshots++; return Response.json(snapshot); }
          if (openTopics()) overlaps.push(`route ${routes.length} while a topic is open`);
          routes.push(init!.signal!);
          return new Response(new ReadableStream({ start(controller) {
            const send = (event: string, data: object) => controller.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
            send("ready", { ...READY, cursor: 4 });
            const beat = setInterval(() => send("heartbeat", {}), 60_000);
            init?.signal?.addEventListener("abort", () => { clearInterval(beat); controller.error(new Error("aborted")); }, { once: true });
          } }), { headers: { "content-type": "text/event-stream" } });
        },
      });
      expect(await monitor.revalidate("launch", true)).toBe("active");
      const drop = async (index: number, reason: "socket" | "subscribe" | "unready" | "silent") => {
        handlers[index]!.interrupted("socket"); handlers[index]!.fallback(reason as never);
        await vi.advanceTimersByTimeAsync(0);
      };
      return { monitor, handlers, routes, overlaps, log, drop, openRoutes, snapshots: () => snapshots };
    }
    const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * 60_000);

    it("asks for the topic again at the first renewal past the cool-off, escalating while asks fail, never beside the route", async () => {
      const f = await renewing();
      try {
        f.handlers[0]!.subscribed({ cursor: 4, ...READY });
        // A drop whose socket is not ready again in time: the route carries the stream for 5 minutes.
        await f.drop(0, "socket");
        expect(f.routes).toHaveLength(1);
        expect(f.log).toHaveBeenLastCalledWith("[auth-security] security topic fell back: socket (route for 5 min)");
        // A check inside the cool-off keeps the route (reopened at 4 min), and so does its renewal inside it.
        await minutes(4);
        await f.monitor.revalidate("online", true);
        await minutes(1);
        expect([f.handlers.length, f.routes.length]).toEqual([1, 2]);
        // The renewal past 5 minutes (at 8.5 min) closes the route, then asks for the topic from the consumed cursor.
        await minutes(4);
        expect([f.handlers.length, f.openRoutes()]).toEqual([2, 0]);
        expect(f.handlers[1]!.request()).toEqual({ topic: "security", afterOffset: 4 });
        // Unanswered again: 15 minutes, then 60, each counted from that fallback.
        await f.drop(1, "subscribe");
        expect(f.log).toHaveBeenLastCalledWith("[auth-security] security topic fell back: subscribe (route for 15 min)");
        await minutes(14);
        expect(f.handlers).toHaveLength(2);
        await minutes(5);
        expect(f.handlers).toHaveLength(3);
        await f.drop(2, "unready");
        expect(f.log).toHaveBeenLastCalledWith("[auth-security] security topic fell back: unready (route for 60 min)");
        await minutes(59);
        expect(f.handlers).toHaveLength(3);
        await minutes(5);
        expect(f.handlers).toHaveLength(4);
        // A topic that subscribes resets the escalation.
        f.handlers[3]!.subscribed({ cursor: 4, ...READY });
        await f.drop(3, "silent");
        expect(f.log).toHaveBeenLastCalledWith("[auth-security] security topic fell back: silent (route for 5 min)");
        await minutes(10);
        expect(f.handlers).toHaveLength(5);
        expect(f.overlaps).toEqual([]);
      } finally { await f.monitor.stop(); }
    });

    it.each(["not_offered", "not_served", "ended_repeatedly"] as const)("keeps the session on the route after %s", async reason => {
      const f = await renewing();
      try {
        f.handlers[0]!.subscribed({ cursor: 4, ...READY });
        f.handlers[0]!.fallback(reason);
        await vi.advanceTimersByTimeAsync(0);
        expect(f.log).toHaveBeenLastCalledWith(`[auth-security] security topic fell back: ${reason}`);
        await minutes(120);
        expect(f.handlers).toHaveLength(1);
        expect(f.routes.length).toBeGreaterThan(20);
        expect(f.overlaps).toEqual([]);
      } finally { await f.monitor.stop(); }
    });
  });
});

it("delivers a command-line sign-in once, ignores unknown events and leaves the account alone", () => {
  const cliSignIn = vi.fn(), emit = vi.fn(), clearSession = vi.fn();
  const monitor = new WorkOSDesktopSecurityMonitor({ baseUrl: "https://example.test", connectStreams: false,
    getSession: async () => null, clearSession, emit, cliSignIn });
  const binding = { accountId: "a", sessionId: "s" };
  const payload = { title: "Zeros", body: "Studio" };
  for (const kind of ["account.future", "account.cli_signed_in", "account.cli_signed_in"]) {
    const data = JSON.stringify({ sequence: 1, kind, payload, createdAt: new Date().toISOString(),
      organizationId: null, workspaceId: null, accountRevision: null, authorizationRevision: null, dataRevision: null });
    monitor["securityFrame"]({ event: kind, data, id: "1" }, binding, 0);
  }
  expect(cliSignIn).toHaveBeenCalledExactlyOnceWith(binding, payload);
  expect(emit).not.toHaveBeenCalled();
  expect(clearSession).not.toHaveBeenCalled();
});
