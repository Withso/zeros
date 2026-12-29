import { describe, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import { SILENT_PROBE_DIAL_MS, silentWorkerProbe, type SilentWorkerProbeDeps } from "./silent-worker-probe.js";
import { WorkerConnectionFailure, type WorkerRoute } from "./worker-connection.js";

const workspaceId = "00000000-0000-4000-8000-000000000001", boot = "00000000-0000-4000-8000-000000000002";
const live: WorkerRoute = { workspace: { id: workspaceId, boatSandboxId: "bx_fixture1234", state: "running", archivedAt: null, errorCode: null } as WorkerRoute["workspace"],
  bootId: boot, accessEpoch: "1", workerTokenHash: "a".repeat(64), url: "https://fixture-41783.on.boat.dev", token: "synthetic-port-token" };
const gateway = () => new WorkerConnectionFailure("gateway", "5xx", 502);

function fixture(dials: Array<() => Promise<WebSocket>>, routes: Array<WorkerRoute | null> = [live, live]) {
  const socket = { close: vi.fn() } as unknown as WebSocket;
  const deps: SilentWorkerProbeDeps = {
    route: vi.fn(async () => routes.length > 1 ? routes.shift()! : routes[0]!),
    mint: vi.fn(() => "synthetic-grant"), wait: vi.fn(async () => {}),
    dial: vi.fn(async () => { const next = dials.shift(); if (!next) throw new Error("unexpected dial"); return next(); }),
  };
  return { absent: silentWorkerProbe(deps), deps, socket };
}

describe("silent worker probe: only a clear 'nobody is home' permits the stop", () => {
  it("finds nobody home after two gateway refusals on the same route, dialing with a short deadline", async () => {
    const f = fixture([async () => { throw gateway(); }, async () => { throw gateway(); }]);
    expect(await f.absent(workspaceId)).toBe(true);
    expect(f.deps.dial).toHaveBeenCalledTimes(2);
    for (const [route, grant, options] of vi.mocked(f.deps.dial!).mock.calls) {
      expect(route).toBe(live); expect(grant).toBe("synthetic-grant");
      expect(options!.timeoutMs).toBe(SILENT_PROBE_DIAL_MS);
    }
    expect(SILENT_PROBE_DIAL_MS).toBeLessThanOrEqual(15_000);
    expect(f.deps.mint).toHaveBeenCalledWith(workspaceId, boot);
  });

  it("skips a worker that answers, and closes the probe connection", async () => {
    const socket = { close: vi.fn() } as unknown as WebSocket;
    const f = fixture([async () => { throw gateway(); }, async () => socket]);
    expect(await f.absent(workspaceId)).toBe(false);
    expect(socket.close).toHaveBeenCalledWith(1000);
  });

  it.each([
    ["a timeout", () => new WorkerConnectionFailure("timeout")],
    ["a transport error", () => new WorkerConnectionFailure("transport")],
    ["a refusal (the worker or Boat answered)", () => new WorkerConnectionFailure("refused", "4xx", 401)],
    ["a 503", () => new WorkerConnectionFailure("server_unavailable", "5xx", 503)],
    ["an unexpected error", () => new Error("boom")],
  ])("skips on %s", async (_name, failure) => {
    const f = fixture([async () => { throw gateway(); }, async () => { throw failure(); }]);
    expect(await f.absent(workspaceId)).toBe(false);
  });

  it("skips a workspace without a live route, or whose route changed during the probe", async () => {
    expect(await fixture([], [null]).absent(workspaceId)).toBe(false);
    expect(await fixture([], [{ ...live, url: null }]).absent(workspaceId)).toBe(false);
    expect(await fixture([], [{ ...live, workspace: { ...live.workspace, state: "stopping" } }]).absent(workspaceId)).toBe(false);
    const changed = fixture([async () => { throw gateway(); }, async () => { throw gateway(); }], [live, { ...live, bootId: "00000000-0000-4000-8000-000000000003" }]);
    expect(await changed.absent(workspaceId)).toBe(false);
  });

  it("skips when the route cannot be read or a grant cannot be minted", async () => {
    const unreadable = fixture([]);
    vi.mocked(unreadable.deps.route).mockRejectedValue(new Error("db down"));
    expect(await unreadable.absent(workspaceId)).toBe(false);
    const unsigned = fixture([]);
    vi.mocked(unsigned.deps.mint).mockImplementation(() => { throw new Error("no key"); });
    expect(await unsigned.absent(workspaceId)).toBe(false);
  });

  describe("with the address asked for first (CLOUD_V2_FAST_WAKE_ENABLED)", () => {
    const asked = (answer: "same" | "changed" | "unknown", dials: Array<() => Promise<WebSocket>>) => {
      const f = fixture(dials), confirm = vi.fn(async (_route: WorkerRoute) => answer);
      return { ...f, confirm, absent: silentWorkerProbe({ ...f.deps, confirm }) };
    };
    it.each(["unknown", "changed"] as const)("takes no refusal as proof when the answer is %s, and dials nothing", async answer => {
      const f = asked(answer, [async () => { throw gateway(); }, async () => { throw gateway(); }]);
      expect(await f.absent(workspaceId)).toBe(false);
      expect(f.confirm).toHaveBeenCalledExactlyOnceWith(live);
      expect(f.deps.dial).not.toHaveBeenCalled();
    });
    it("finds nobody home when the same address comes back and refuses twice", async () => {
      const f = asked("same", [async () => { throw gateway(); }, async () => { throw gateway(); }]);
      expect(await f.absent(workspaceId)).toBe(true);
      expect(f.confirm).toHaveBeenCalledExactlyOnceWith(live);
      expect(f.confirm.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(f.deps.dial!).mock.invocationCallOrder[0]!);
    });
    it("skips a worker that answers at the same address", async () => {
      expect(await asked("same", [async () => ({ close: vi.fn() }) as unknown as WebSocket]).absent(workspaceId)).toBe(false);
    });
    it("asks nothing for a workspace without a live route", async () => {
      const confirm = vi.fn(async () => "same" as const), f = fixture([], [{ ...live, url: null }]);
      expect(await silentWorkerProbe({ ...f.deps, confirm })(workspaceId)).toBe(false);
      expect(confirm).not.toHaveBeenCalled();
    });
  });
});
