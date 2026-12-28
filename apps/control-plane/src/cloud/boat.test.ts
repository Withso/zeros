import { describe, expect, it, vi } from "vitest";
import { BoatCloudV2Compute } from "./boat.js";
import { BoatApiClient } from "./boat-client.js";

describe("cloud v2 Boat compute", () => {
  const client = () => ({ request: vi.fn() });

  it("retries each preview workspace's create and fork with one Boat receipt per action and lease", async () => {
    const boat = client();
    const receipts = new Map<string, string>();
    boat.request.mockImplementation(async (_path, { idempotencyKey }) => {
      if (!receipts.has(idempotencyKey)) receipts.set(idempotencyKey, `bx_fixture${receipts.size}`);
      return { sandbox: { id: receipts.get(idempotencyKey) } };
    });
    for (const lease of ["0123456789ab", "fedcba987654"]) {
      const scope = `zeros-dev-ab12cd34-${lease}`;
      const compute = new BoatCloudV2Compute(boat, undefined, undefined, scope);
      const input = { key: "same-workspace", name: `${scope}-ws-12345678`, env: {} };
      const created = await compute.create(input);
      expect(await compute.create(input)).toEqual(created);
      const fork = { key: "same-workspace-fork", ttlSeconds: 600 };
      const forked = await compute.fork(created.sandboxId, fork);
      expect(await compute.fork(created.sandboxId, fork)).toEqual(forked);
    }
    expect(receipts.size).toBe(4);
  });

  it("carries a runtime handoff cancellation through the actual command request without replay", async () => {
    const stop = new AbortController();
    let entered!: () => void, release!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      entered();
      await new Promise<void>((resolve, reject) => {
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
        void held.then(resolve);
      });
      return Response.json({ exitCode: 0, stdout: "activation-recorded" });
    });
    const compute = new BoatCloudV2Compute(new BoatApiClient({ apiKey: "synthetic-unused-key", timeoutMs: 1000, fetch: fetcher }));
    let settled = false;
    const pending = compute.execLong("bx_abc12345", "true", 15, undefined, stop.signal).catch(() => { settled = true; });
    try {
      await waiting; stop.abort();
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 100 });
      expect(fetcher).toHaveBeenCalledOnce();
    } finally { release(); await pending; }
  });

  it("polls a detached command soon after it starts, backing off to five seconds", async () => {
    // Hydrating a checkout an image already holds finishes in milliseconds; a
    // flat five-second first poll made every such create wait for it.
    const boat = client(), sleeps: number[] = [];
    let polls = 0;
    boat.request.mockImplementation(async (_route: string, args: { body: { command: string } }) =>
      args.body.command.includes("echo started") ? { exitCode: 0, stdout: "started\n" }
        : args.body.command.includes("echo running") ? { exitCode: 0, stdout: ++polls < 7 ? "running\n" : "0\n" }
          : { exitCode: 0, stdout: "" });
    const compute = new BoatCloudV2Compute(boat, "default", async ms => { sleeps.push(ms); });
    expect(await compute.execLong("bx_abc12345", "true", 900)).toMatchObject({ exitCode: 0, timedOut: false });
    expect(sleeps).toEqual([250, 500, 1000, 2000, 4000, 5000, 5000]);
  });

  it("keeps waiting for a detached command when a status poll times out, fails or reads nothing", async () => {
    // Only a recorded exit status ends a job: an unanswered poll on a busy VM
    // must not report failure or delete the files of a job that still runs.
    const boat = client(), commands: string[] = [];
    let polls = 0;
    boat.request.mockImplementation(async (_route: string, args: { body: { command: string } }) => {
      commands.push(args.body.command);
      if (args.body.command.includes("echo started")) return { exitCode: 0, stdout: "started\n" };
      if (!args.body.command.includes("echo running")) return { exitCode: 0, stdout: "" };
      polls++;
      return polls === 2 ? { exitCode: null, stdout: "", timedOut: true } : polls === 3 ? { exitCode: 1, stdout: "" }
        : polls === 4 ? { exitCode: 0, stdout: "" } : { exitCode: 0, stdout: polls < 6 ? "running\n" : "0\n" };
    });
    const compute = new BoatCloudV2Compute(boat, "default", async () => {});
    expect(await compute.execLong("bx_abc12345", "git clone fixture", 900)).toMatchObject({ exitCode: 0, timedOut: false });
    expect(polls).toBe(6);
    expect(commands.filter(command => command.includes("rm -f")).length).toBe(1);
  });

  it("delivers bounded command input separately from every executable argument", async () => {
    const boat = client();
    boat.request.mockImplementation(async (route: string) => route.endsWith("/files")
      ? { ok: true, success: true, type: "file.written" }
      : { exitCode: 0, stdout: "done" });
    const compute = new BoatCloudV2Compute(boat);
    const input = "synthetic-command-input-canary\n";
    await compute.execLong("bx_abc12345", "bash -c 'cat >/dev/null'", 60, input);
    expect(boat.request.mock.calls.find(([route]) => route.endsWith("/files"))?.[1].body.content).toBe(input);
    const commands = boat.request.mock.calls.filter(([route]) => route.endsWith("/commands")).map(([, args]) => args.body.command);
    expect(commands.length).toBeGreaterThanOrEqual(3);
    expect(commands.join("\n")).not.toContain(input.trim());
    expect(commands.join("\n")).not.toContain(Buffer.from(input).toString("base64"));
    expect(commands[0]).toContain("umask 077");
    expect(commands[1]).toMatch(/exec 3<.*rm -f.*<&3/s);
    expect(commands.at(-1)).toContain("rmdir");
  });

  it("renews the existing sandbox lease with a bounded TTL and never allocates another VM", async () => {
    const boat = client(), compute = new BoatCloudV2Compute(boat);
    await compute.extendLease("bx_abc12345", 86_400);
    expect(boat.request).toHaveBeenCalledExactlyOnceWith("/sandboxes/bx_abc12345", { method: "PATCH", body: { ttlSeconds: 86_400 } });
    for (const ttl of [0, -1, 1.5, NaN, 86_401]) await expect(compute.extendLease("bx_abc12345", ttl)).rejects.toThrow("Invalid Boat lease");
    expect(boat.request).toHaveBeenCalledTimes(1);
  });

  it("hosts only a protected localhost port and splits its token from the saved URL", async () => {
    const fetcher = vi.fn(async () => Response.json({ type: "sandbox.host", url: "https://fixture-41783.on.boat.dev/?_token=synthetic-port-token", access: "private", isProtected: true, localhost: true }));
    const compute = new BoatCloudV2Compute(new BoatApiClient({ apiKey: "synthetic-unused-key", timeoutMs: 1000, fetch: fetcher }));
    for (let i = 0; i < 2; i++) expect(await compute.hostPort("bx_abc12345", { port: 41783, localhost: true, title: "Zeros worker" }))
      .toEqual({ url: "https://fixture-41783.on.boat.dev", token: "synthetic-port-token" });
    expect(JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))).toEqual({ port: 41783, localhost: true, title: "Zeros worker" });
    expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get("idempotency-key")).toBe(new Headers(fetcher.mock.calls[1]?.[1]?.headers).get("idempotency-key"));
  });

  it("accepts the route Boat returns with a generation beside the token and keeps neither in the saved URL", async () => {
    // Boat's reply since 2026-11-25: `?_token=…&_generation=1`. Refusing it failed every wake with worker_boot_timeout.
    const boat = client();
    boat.request.mockResolvedValue({ ok: true, type: "port.hosted", success: true, port: 41783,
      url: "https://box-node-8ab11300717b6734-41783.on.boat.dev?_token=synthetic-port-token&_generation=1", isProtected: true, access: "private", localhost: true });
    expect(await new BoatCloudV2Compute(boat).hostPort("bx_abc12345", { port: 41783, localhost: true, title: "Zeros worker" }))
      .toEqual({ url: "https://box-node-8ab11300717b6734-41783.on.boat.dev", token: "synthetic-port-token" });
    boat.request.mockResolvedValue({ url: "https://fixture-41783.on.boat.dev/?_generation=2&_future=a&_token=synthetic-port-token", isProtected: true, access: "private", localhost: true });
    expect(await new BoatCloudV2Compute(boat).hostPort("bx_abc12345", { port: 41783, localhost: true, title: "Zeros worker" }))
      .toEqual({ url: "https://fixture-41783.on.boat.dev", token: "synthetic-port-token" });
  });

  it("replays a route repair under its durable key rather than the wake's cached host request", async () => {
    const fetcher = vi.fn(async () => Response.json({ type: "sandbox.host", url: "https://fixture-41783.on.boat.dev/?_token=synthetic-port-token", access: "private", isProtected: true, localhost: true }));
    const compute = new BoatCloudV2Compute(new BoatApiClient({ apiKey: "synthetic-unused-key", timeoutMs: 1000, fetch: fetcher }));
    const key = "bx_abc12345:host:41783:recovery:00000000-0000-4000-8000-000000000001";
    await compute.hostPort("bx_abc12345", { port: 41783, localhost: true, title: "Zeros worker" });
    for (let i = 0; i < 2; i++) await compute.hostPort("bx_abc12345", { port: 41783, localhost: true, title: "Zeros worker", key });
    const keys = fetcher.mock.calls.map(call => new Headers(call[1]?.headers).get("idempotency-key"));
    expect(keys).toEqual(["bx_abc12345:host:41783", key, key]);
  });

  it("refuses an unprotected or foreign host URL without exposing the token in its error", async () => {
    for (const response of [
      { url: "https://fixture-41783.on.boat.dev/?_token=synthetic-port-token", access: "public", isProtected: false, localhost: true },
      { url: "https://foreign.example.test/?_token=synthetic-port-token", access: "private", isProtected: true, localhost: true },
      { url: "https://fixture-41783.on.boat.dev/", access: "private", isProtected: true, localhost: true },
      { url: "https://fixture-41783.on.boat.dev/?_token=synthetic-port-token&_token=other-port-token", access: "private", isProtected: true, localhost: true },
    ]) {
      const boat = client(); boat.request.mockResolvedValue(response);
      const refused = new BoatCloudV2Compute(boat).hostPort("bx_abc12345", { port: 41783, localhost: true, title: "Zeros worker" });
      await expect(refused).rejects.toThrow("Invalid private worker route");
      // A closed code of its own: unlabelled, the lifecycle logged it as provider_request_failed.
      await expect(refused).rejects.toMatchObject({ code: "provider_route_invalid" });
      await expect(refused).rejects.not.toThrow("synthetic-port-token");
    }
  });

  it("forks a stopped VM under the attempt's key, with no environment and no process tracer, and names only the new VM", async () => {
    for (const reply of [{ sandbox: { id: "bx_fork1234" } }, { sandboxId: "bx_fork1234" }, { sandbox: { id: "bx_fork1234" }, sandboxId: "bx_fork1234" }]) {
      const boat = client(); boat.request.mockResolvedValue(reply);
      expect(await new BoatCloudV2Compute(boat).fork("bx_abc12345", { key: "checkpoint:w:a", name: "zeros-alpha-ws-c1", ttlSeconds: 3600 }))
        .toEqual({ sandboxId: "bx_fork1234" });
      expect(boat.request).toHaveBeenCalledExactlyOnceWith("/sandboxes/bx_abc12345/fork", { method: "POST", idempotencyKey: "checkpoint:w:a",
        body: { type: "default", name: "zeros-alpha-ws-c1", ttlSeconds: 3600, env: {}, monitoring: false } });
    }
    for (const reply of [{}, { sandbox: { id: "bx_abc12345" } }, { sandbox: { id: "bx_fork1234" }, sandboxId: "bx_other123" }, { sandboxId: "not-a-vm" }]) {
      const boat = client(); boat.request.mockResolvedValue(reply);
      await expect(new BoatCloudV2Compute(boat).fork("bx_abc12345", { key: "k", name: "n", ttlSeconds: 3600 })).rejects.toThrow();
    }
    const boat = client();
    for (const ttl of [0, 86_401]) await expect(new BoatCloudV2Compute(boat).fork("bx_abc12345", { key: "k", name: "n", ttlSeconds: ttl })).rejects.toThrow("Invalid Boat lease");
    await expect(new BoatCloudV2Compute(boat).fork("../x", { key: "k", name: "n", ttlSeconds: 60 })).rejects.toThrow("Invalid Boat sandbox id");
    expect(boat.request).not.toHaveBeenCalled();
  });

  it("leaves the name out when none is given, and reads a VM's name and state", async () => {
    const boat = client(); boat.request.mockResolvedValue({ sandbox: { id: "bx_fork1234" } });
    await new BoatCloudV2Compute(boat).fork("bx_abc12345", { key: "k", ttlSeconds: 60 });
    expect(boat.request.mock.calls[0]![1].body).not.toHaveProperty("name");
    const inspect = client();
    inspect.request.mockResolvedValueOnce({ ok: true, sandbox: { id: "bx_abc12345", name: "zeros-alpha-ws-6f2b7c1e", state: "archived", stoppedAt: "2026-11-18T12:50:11.033Z", extra: 1 } })
      .mockResolvedValueOnce({ ok: true, sandbox: { id: "bx_abc12345", state: "archiving" } })
      .mockResolvedValueOnce({ ok: true, sandbox: { id: "bx_abc12345" } });
    const compute = new BoatCloudV2Compute(inspect);
    // When Boat stopped it: provider-stop.ts records it for the Boat report.
    expect(await compute.inspect("bx_abc12345")).toEqual({ name: "zeros-alpha-ws-6f2b7c1e", state: "archived", stoppedAt: new Date("2026-11-18T12:50:11.033Z") });
    expect(await compute.inspect("bx_abc12345")).toEqual({ name: null, state: "archiving", stoppedAt: null });
    await expect(compute.inspect("bx_abc12345")).rejects.toThrow();
    expect(inspect.request).toHaveBeenCalledWith("/sandboxes/bx_abc12345", { method: "GET" });
  });

  it("reads a machine's disk: hydrated and its latest snapshot attempt, and drops a malformed field alone", async () => {
    const inspect = client();
    inspect.request.mockResolvedValueOnce({ sandbox: { id: "bx_abc12345", state: "running", hydrated: false,
      lastSnapshotAttemptAt: "2026-11-23T10:32:00.884Z", lastSnapshotStatus: "in_progress", hydration: { phase: "dvol" } } })
      .mockResolvedValueOnce({ sandbox: { id: "bx_abc12345", state: "archived", hydrated: "yes", lastSnapshotAttemptAt: "soon", lastSnapshotStatus: "completed" } });
    const compute = new BoatCloudV2Compute(inspect);
    expect(await compute.inspect("bx_abc12345")).toEqual({ name: null, state: "running", stoppedAt: null, hydrated: false,
      snapshotAttemptAt: new Date("2026-11-23T10:32:00.884Z"), snapshotStatus: "in_progress" });
    // Malformed: that field is absent, the rest is read.
    expect(await compute.inspect("bx_abc12345")).toEqual({ name: null, state: "archived", stoppedAt: null, snapshotStatus: "completed" });
  });

  it("reports Boat's refusal to fork a VM that is still being archived as nothing created", async () => {
    const { BoatForkRefusedError } = await import("./boat-client.js");
    const fetcher = vi.fn(async () => Response.json({ ok: false, type: "sandbox.error", status: 409, code: "fork_failed" }, { status: 409 }));
    const compute = new BoatCloudV2Compute(new BoatApiClient({ apiKey: "synthetic-unused-key", timeoutMs: 1000, fetch: fetcher }));
    await expect(compute.fork("bx_abc12345", { key: "k", name: "n fork", ttlSeconds: 60 })).rejects.toBeInstanceOf(BoatForkRefusedError);
    // The same code on another route is not a fork refusal.
    await expect(compute.resume("bx_abc12345")).rejects.not.toBeInstanceOf(BoatForkRefusedError);
  });

  it("returns from a snapshot save only once Boat can deploy it", async () => {
    const boat = client();
    boat.request.mockResolvedValueOnce({ snapshot: { status: "saving" } })
      .mockResolvedValueOnce({ snapshot: { status: "saving" } })
      .mockResolvedValueOnce({ snapshot: { status: "ready" } });
    await new BoatCloudV2Compute(boat, "default", async () => {}).saveSnapshot("bx_abc12345", "zeros-alpha-org-v1");
    expect(boat.request).toHaveBeenNthCalledWith(1, "/saved-snapshots", expect.objectContaining({ method: "POST", body: { sandboxId: "bx_abc12345", name: "zeros-alpha-org-v1" } }));
    expect(boat.request).toHaveBeenNthCalledWith(3, "/saved-snapshots/zeros-alpha-org-v1", { method: "GET" });
  });

  it.each([202, 409])("polls a save after HTTP %i without submitting it again", async status => {
    const name = "zeros-alpha-org-v1", sourceSandboxId = "bx_abc12345";
    const answer = (state: string) => ({ ok: true, snapshot: { name, status: state, sourceSandboxId } });
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(status === 202 ? answer("saving") :
        { ok: false, type: "sandbox.error", status, code: "save_in_progress" }, { status }))
      .mockResolvedValueOnce(Response.json(answer("saving")))
      .mockResolvedValueOnce(Response.json(answer("ready")));
    const compute = new BoatCloudV2Compute(new BoatApiClient({ apiKey: "synthetic-unused-key", timeoutMs: 1000, fetch: fetcher }),
      "default", async () => {});
    await compute.saveSnapshot(sourceSandboxId, name);
    expect(fetcher.mock.calls.map(([url, init]) => [init?.method, new URL(String(url)).pathname])).toEqual([
      ["POST", "/api/v1/saved-snapshots"], ["GET", `/api/v1/saved-snapshots/${name}`], ["GET", `/api/v1/saved-snapshots/${name}`],
    ]);
  });

  it("refuses an in-progress save made from a different builder", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ok: false, code: "save_in_progress" }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ ok: true, snapshot: { status: "ready", name: "zeros-alpha-org-v1", sourceSandboxId: "bx_other123" } }));
    const compute = new BoatCloudV2Compute(new BoatApiClient({ apiKey: "synthetic-unused-key", timeoutMs: 1000, fetch: fetcher }));
    await expect(compute.saveSnapshot("bx_abc12345", "zeros-alpha-org-v1")).rejects.toMatchObject({ code: "computer_snapshot_failed" });
  });

  it("uses the saved name for readiness checks and deletion confirmation", async () => {
    const boat = client(), compute = new BoatCloudV2Compute(boat), name = "zeros-alpha-org-v1";
    for (const status of ["saving", "failed", "ready"]) {
      boat.request.mockResolvedValue({ snapshot: { name, status } });
      expect(await compute.snapshotExists(name)).toBe(status === "ready");
      expect(await compute.snapshotState(name)).toBe(status === "ready" ? "present" : "unknown");
    }
    await compute.deleteSnapshot(name);
    expect(boat.request.mock.calls.slice(0, 6)).toEqual(Array(6).fill([`/saved-snapshots/${name}`, { method: "GET" }]));
    expect(boat.request).toHaveBeenLastCalledWith(`/saved-snapshots/${name}`, { method: "DELETE", confirmDelete: name });
  });

  it("always submits the current disk, never an earlier save that reused the name", async () => {
    const boat = client();
    boat.request.mockImplementation(async (_path, input) => {
      if (input.method === "POST") throw Object.assign(new Error("name already exists"), { code: "snapshot_name_exists", httpStatus: 409 });
      return { snapshot: { status: "ready" } };
    });
    await expect(new BoatCloudV2Compute(boat).saveSnapshot("bx_newbuild", "zeros-alpha-org-v1")).rejects.toMatchObject({ code: "snapshot_name_exists" });
    expect(boat.request).toHaveBeenCalledExactlyOnceWith("/saved-snapshots", { method: "POST", body: { sandboxId: "bx_newbuild", name: "zeros-alpha-org-v1" } });
  });

  it("reads a named snapshot three ways: ready is present, only a 404 is absent, any other status is unknown", async () => {
    const boat = client(), compute = new BoatCloudV2Compute(boat);
    const answer = (status: string) => ({ snapshot: { name: "zeros-alpha-base-1a2b3c4d5e6f", status, sourceSandboxId: "bx_abc12345", snapshotId: "snap_1",
      type: "named", sizeBytes: 900_000_000, createdAt: "2026-11-01T00:00:00.000Z" } });
    boat.request.mockResolvedValueOnce(answer("ready"));
    expect(await compute.snapshotState("zeros-alpha-base-1a2b3c4d5e6f")).toBe("present");
    boat.request.mockResolvedValueOnce(answer("pending"));
    expect(await compute.snapshotState("zeros-alpha-base-1a2b3c4d5e6f")).toBe("unknown");
    boat.request.mockRejectedValueOnce(Object.assign(new Error("Not found"), { httpStatus: 404, code: "provider_not_found" }));
    expect(await compute.snapshotState("zeros-alpha-base-1a2b3c4d5e6f")).toBe("absent");
    boat.request.mockRejectedValueOnce(Object.assign(new Error("Unavailable"), { httpStatus: 503 }));
    await expect(compute.snapshotState("zeros-alpha-base-1a2b3c4d5e6f")).rejects.toThrow();
  });

  it("lists saved snapshots with Boat's allowance", async () => {
    const boat = client();
    boat.request.mockResolvedValueOnce({
      snapshots: [{ name: "zeros-alpha-base-1a2b3c4d5e6f", status: "ready", sourceSandboxId: "bx_abc12345", snapshotId: "snap_1", type: "named",
        createdAt: "2026-11-01T00:00:00.000Z", org: "team_x" }],
      allowance: { included: 10, free: 10, used: 12, extra: 2, pricePerExtraMonthlyDollars: 1.68, pricePerExtraDailyDollars: 0.056 },
    });
    expect(await new BoatCloudV2Compute(boat).listNamedSnapshots()).toEqual({
      snapshots: [{ name: "zeros-alpha-base-1a2b3c4d5e6f", status: "ready", createdAt: "2026-11-01T00:00:00.000Z" }],
      allowance: { included: 10, used: 12, extra: 2, pricePerExtraMonthlyDollars: 1.68 },
    });
    expect(boat.request).toHaveBeenCalledExactlyOnceWith("/saved-snapshots", { method: "GET" });
    // An allowance Boat leaves out or changes shape reads as unknown; the list itself must parse.
    boat.request.mockResolvedValueOnce({ snapshots: [], allowance: { included: "ten" } });
    expect((await new BoatCloudV2Compute(boat).listNamedSnapshots()).allowance).toBeNull();
    boat.request.mockResolvedValueOnce({ items: [] });
    await expect(new BoatCloudV2Compute(boat).listNamedSnapshots()).rejects.toThrow();
  });

  it("finds a sandbox by exact name, newest first, without reading past its creation window", async () => {
    const boat = client();
    const at = (minutes: number) => new Date(Date.UTC(2026, 9, 24, 12, minutes)).toISOString();
    boat.request
      .mockResolvedValueOnce({ sandboxes: [{ id: "bx_other111", name: "zeros-alpha-ws-x", createdAt: at(50) }], pageInfo: { hasMore: true, nextCursor: "c/2" } })
      .mockResolvedValueOnce({ sandboxes: [{ id: "bx_found111", name: "zeros-alpha-ws-r1", createdAt: at(40) }], pageInfo: { hasMore: false, nextCursor: null } });
    const compute = new BoatCloudV2Compute(boat);
    expect(await compute.findSandbox("zeros-alpha-ws-r1", new Date(at(30)))).toBe("bx_found111");
    expect(boat.request.mock.calls.map(([path]) => path)).toEqual(["/sandboxes?limit=200&sort=desc", "/sandboxes?limit=200&sort=desc&cursor=c%2F2"]);
    boat.request.mockReset().mockResolvedValueOnce({ sandboxes: [{ id: "bx_same111", name: "zeros-alpha-ws-r1", createdAt: at(10) }], pageInfo: { hasMore: true, nextCursor: "c" } });
    // Older than the attempt: never another attempt's VM, and no further pages.
    expect(await compute.findSandbox("zeros-alpha-ws-r1", new Date(at(30)))).toBeNull();
    expect(boat.request).toHaveBeenCalledTimes(1);
  });

  it("reports a failed save", async () => {
    const boat = client();
    boat.request.mockResolvedValueOnce({ snapshot: { status: "saving" } }).mockResolvedValueOnce({ snapshot: { status: "failed" } });
    await expect(new BoatCloudV2Compute(boat, "default", async () => {}).saveSnapshot("bx_abc12345", "zeros-alpha-org-v1"))
      .rejects.toMatchObject({ code: "computer_snapshot_failed" });
  });
});
