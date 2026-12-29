import { describe, expect, it, vi } from "vitest";
import { ROUTE_QUESTION_MS, addressForgotten, workerReroute, workerRouteQuestion } from "./worker-reroute.js";
import { WorkerConnectionFailure, type WorkerRoute } from "./worker-connection.js";

const route = (state = "running"): WorkerRoute => ({
  workspace: { id: "00000000-0000-4000-8000-000000000001", boatSandboxId: "bx_fixture1234", state } as WorkerRoute["workspace"],
  accessEpoch: "1", bootId: "00000000-0000-4000-8000-000000000002", url: "https://fixture-41783.on.boat.dev", token: "synthetic-port-token",
});
const fixture = (hosted: { url: string; token: string }) => {
  const deps = { compute: { hostPort: vi.fn(async () => hosted) }, store: { replaceWorkerRoute: vi.fn(async () => true) },
    sealPortToken: vi.fn((token: string) => ({ sealed: token })) };
  return { deps, reroute: workerReroute(deps) };
};

it("asks for the route as the create does, and stores nothing when the same one comes back", async () => {
  const f = fixture({ url: "https://fixture-41783.on.boat.dev", token: "synthetic-port-token" });
  await expect(f.reroute(route())).resolves.toBe(true);
  expect(f.deps.compute.hostPort).toHaveBeenCalledExactlyOnceWith("bx_fixture1234", { port: 41783, localhost: true, title: "Zeros worker" });
  expect(f.deps.store.replaceWorkerRoute).not.toHaveBeenCalled();
});

it("keeps a different route, sealed, for the workspace on that machine", async () => {
  const f = fixture({ url: "https://other-41783.on.boat.dev", token: "synthetic-other-token" });
  await expect(f.reroute(route())).resolves.toBe(true);
  expect(f.deps.store.replaceWorkerRoute).toHaveBeenCalledExactlyOnceWith(route().workspace.id, "bx_fixture1234",
    "https://other-41783.on.boat.dev", { sealed: "synthetic-other-token" });
});

it("keeps it only for the start the route was read in, when the route names one", async () => {
  const f = fixture({ url: "https://other-41783.on.boat.dev", token: "synthetic-other-token" });
  await f.reroute({ ...route(), stopGeneration: "7" });
  expect(f.deps.store.replaceWorkerRoute).toHaveBeenCalledExactlyOnceWith(route().workspace.id, "bx_fixture1234",
    "https://other-41783.on.boat.dev", { sealed: "synthetic-other-token" }, "7");
});

it("never asks for the route of a workspace that is not running", async () => {
  const f = fixture({ url: "https://fixture-41783.on.boat.dev", token: "synthetic-port-token" });
  await expect(f.reroute(route("stopping"))).resolves.toBe(false);
  expect(f.deps.compute.hostPort).not.toHaveBeenCalled();
});

describe("the question before a machine counts as lost", () => {
  const same = { url: "https://fixture-41783.on.boat.dev", token: "synthetic-port-token" };
  const other = { url: "https://other-41783.on.boat.dev", token: "synthetic-other-token" };
  const question = (hosted: { url: string; token: string } = same) => {
    const { deps } = fixture(hosted), hostPort = vi.fn(async (_id: string, _input: { key?: string; signal?: AbortSignal }) => hosted);
    return { deps, hostPort, ask: workerRouteQuestion({ ...deps, compute: { hostPort } }) };
  };

  it("says when the same address comes back, and stores nothing", async () => {
    const f = question();
    await expect(f.ask(route())).resolves.toBe("same");
    expect(f.hostPort).toHaveBeenCalledExactlyOnceWith("bx_fixture1234", { port: 41783, localhost: true, title: "Zeros worker",
      key: expect.any(String), signal: expect.any(AbortSignal) });
    expect(f.deps.store.replaceWorkerRoute).not.toHaveBeenCalled();
  });
  it("asks under a key of its own each time, so no earlier answer is repeated", async () => {
    const f = question();
    await f.ask(route()); await f.ask(route());
    const keys = f.hostPort.mock.calls.map(([, input]) => input.key!);
    expect(new Set([...keys, "bx_fixture1234:host:41783"]).size).toBe(3);
    // boat.ts refuses any other key.
    for (const key of keys) expect(key).toMatch(/^bx_fixture1234:host:41783:[a-zA-Z0-9-]{36}$/);
  });
  it.each([["address", { ...same, url: other.url }], ["token", { ...same, token: other.token }]])("keeps another %s, sealed, for that machine and start", async (_name, hosted) => {
    const f = question(hosted);
    await expect(f.ask({ ...route(), stopGeneration: "7" })).resolves.toBe("changed");
    expect(f.deps.store.replaceWorkerRoute).toHaveBeenCalledExactlyOnceWith(route().workspace.id, "bx_fixture1234", hosted.url, { sealed: hosted.token }, "7");
  });
  it("still says another address came back when the workspace moved on and it was not kept", async () => {
    const f = question(other); f.deps.store.replaceWorkerRoute.mockResolvedValue(false);
    await expect(f.ask(route())).resolves.toBe("changed");
  });
  it("has no answer when the provider or the store fails", async () => {
    const f = question(); f.hostPort.mockRejectedValue(new Error("synthetic provider outage"));
    await expect(f.ask(route())).resolves.toBe("unknown");
    const g = question(other); g.deps.store.replaceWorkerRoute.mockRejectedValue(new Error("synthetic database outage"));
    await expect(g.ask(route())).resolves.toBe("unknown");
  });
  const held = (f: ReturnType<typeof question>) => f.hostPort.mockImplementation((_id, input) => new Promise((_resolve, reject) => {
    input.signal!.addEventListener("abort", () => reject(input.signal!.reason), { once: true });
  }));
  it("has no answer when the caller ends it", async () => {
    const f = question(), abort = new AbortController(); held(f);
    const answer = f.ask(route(), abort.signal);
    abort.abort();
    await expect(answer).resolves.toBe("unknown");
  });
  it.each([[undefined], [new AbortController().signal]])("has no answer when the provider hangs", async signal => {
    const f = question(), deadline = new AbortController(); held(f);
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const answer = f.ask(route(), signal);
    expect(timeout).toHaveBeenCalledExactlyOnceWith(ROUTE_QUESTION_MS);
    timeout.mockRestore(); deadline.abort();
    await expect(answer).resolves.toBe("unknown");
  });
  it.each([["is not running", route("stopping")], ["has no address", { ...route(), url: null }], ["has no token", { ...route(), token: null }],
    ["has no machine", { ...route(), workspace: { ...route().workspace, boatSandboxId: null } }]])("asks nothing for a workspace that %s", async (_name, asked) => {
    const f = question();
    await expect(f.ask(asked as WorkerRoute)).resolves.toBe("unknown");
    expect(f.hostPort).not.toHaveBeenCalled();
  });
});

it.each([[301, true], [302, true], [303, true], [307, true], [308, true], [401, true], [403, true], [404, true], [400, false], [410, false], [502, false], [503, false]])(
  "reads %i as an address the gateway forgot: %s", (status, forgotten) => {
    expect(addressForgotten(new WorkerConnectionFailure("refused", "none", status))).toBe(forgotten);
  });
it("reads a dial that hangs the same way, and no other failure", () => {
  expect(addressForgotten(new WorkerConnectionFailure("timeout"))).toBe(true);
  for (const reason of ["transport", "cancelled", "route_invalid"] as const) expect(addressForgotten(new WorkerConnectionFailure(reason))).toBe(false);
});
