import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DESIGN_CATALOG_READ_CAPABILITY, DESIGN_LAZY_PREPARATION_CAPABILITY } from "@zeros/protocol/design-catalog";
import { bindActiveWorkspaceFolder } from "../../../state/active-workspace-folder";
import { publishCloudRepositoryLayouts } from "../cloud-repository-routing";
import { isCloudDesignEngineRequest } from "../cloud-runtime-wire";
import {
  cloudDesignEngineCapabilities, cloudDesignEngineState, connectCloudDesignEngine, isDesignEngineEdit,
  requestCloudDesignEngine, resetCloudDesignEngineForTests,
} from "../direct-design-engine";
import { WorkspaceRuntimeClient } from "../workspace-runtime-client";

const state = vi.hoisted(() => ({ invoke: vi.fn(), edit: vi.fn(), generation: 1, status: "ready", write: true, preview: 1 as number | undefined }));
vi.mock("../../runtime", () => ({ nativeInvoke: state.invoke }));
vi.mock("../../../state/cloud-file-edit-activity", () => ({ recordCloudFileEdit: state.edit }));
vi.mock("../../../state/cloud-workspace-catalog", () => ({
  cloudWorkspaceDocument: () => ({ ownerUserId: "creator", capabilities: { canWrite: state.write, designPreview: state.preview },
    repository: { owner: "org", name: "web" }, status: state.status, generation: { number: state.generation } }),
  canReadCloudWorkspace: () => true,
  cloudWorkspaceOwnerGeneration: () => 1,
  cloudCatalogGeneration: () => 1,
  cloudWorkspaceStopVersion: () => 0,
  isCloudWorkspaceLifecyclePending: () => false,
  subscribeCloudWorkspaces: () => () => {},
}));

const organizationId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";
const instanceId = "33333333-3333-4333-8333-333333333333";
const key = `cloud://${organizationId}/${workspaceId}`;
const engine = [DESIGN_CATALOG_READ_CAPABILITY, DESIGN_LAZY_PREPARATION_CAPABILITY];
const snapshot = { op: "design.snapshot", params: { workspaceId: key } };
const request = (op = snapshot.op, params: Record<string, unknown> = snapshot.params) => ({ type: "WORKSPACE_REQUEST", op, params });
const replied = (args: { frame: { id: string } }, result: unknown = { snapshot: { directoryId: "design_a" } }) =>
  ({ type: "DESIGN_ENGINE_RESPONSE", requestId: args.frame.id, result });

beforeEach(() => {
  Object.assign(state, { generation: 1, status: "ready", write: true, preview: 1 });
  state.edit.mockReset();
  resetCloudDesignEngineForTests();
  state.invoke.mockReset().mockImplementation(async (op: string, args: { frame: { id: string } }) => {
    if (op === "cloud_design_dial") return { open: true, instanceId, engine };
    if (op === "cloud_design_engine_request") return replied(args);
    return true;
  });
  bindActiveWorkspaceFolder(() => key);
});
afterEach(() => {
  bindActiveWorkspaceFolder(() => null);
  publishCloudRepositoryLayouts(new Map());
  vi.unstubAllGlobals();
});

describe("a line that broke", () => {
  const edit = () => request("design.frame.create", { workspaceId: key });
  const sent = () => state.invoke.mock.calls.filter(([op]) => op === "cloud_design_engine_request").map(([, args]) => (args as { timeoutMs: number }).timeoutMs);
  const line = (dials: object[], answers: object[] = []) => state.invoke.mockImplementation(async (op: string, args: { frame: { id: string } }) =>
    op === "cloud_design_dial" ? dials.shift() ?? { open: true, instanceId, engine } : op === "cloud_design_engine_request" ? answers.shift() ?? replied(args) : true);
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("is waited for within the request's own time, and the request goes once", async () => {
    line([{ open: false, again: 500 }, { open: false, again: 1_000 }]);
    const asked = requestCloudDesignEngine(edit(), 5_000);
    await vi.advanceTimersByTimeAsync(1_499);
    expect(sent()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await expect(asked).resolves.toMatchObject({ type: "WORKSPACE_RESPONSE" });
    expect(sent()).toEqual([3_500]);
    expect(state.edit).toHaveBeenCalledTimes(1);
  });

  it("isn't waited for longer than that, nor after a refusal", async () => {
    line([{ open: false, again: 4_000 }]);
    await expect(requestCloudDesignEngine(edit(), 3_000)).rejects.toThrow(/unavailable/);
    line([{ open: false }]);
    await expect(requestCloudDesignEngine(edit(), 5_000)).rejects.toThrow(/unavailable/);
    expect(sent()).toEqual([]);
  });

  it("under a transaction sends the same one again, since the VM applies one id once", async () => {
    line([{ open: true, instanceId, engine }, { open: false, again: 500 }], [{ unavailable: "closed" }]);
    const transaction = { transactionId: "desktop:one", operations: [] };
    const asked = requestCloudDesignEngine(request("design.transaction.apply", { workspaceId: key, frame: "home.html", transaction }), 10_000);
    await vi.advanceTimersByTimeAsync(500);
    await expect(asked).resolves.toMatchObject({ type: "WORKSPACE_RESPONSE" });
    const frames = state.invoke.mock.calls.filter(([op]) => op === "cloud_design_engine_request").map(([, args]) => (args as { frame: unknown }).frame);
    expect(frames).toHaveLength(2);
    expect(frames[1]).toEqual(frames[0]);
    expect(state.edit).toHaveBeenCalledTimes(1);
  });

  it("under a request sends a read again, and never another edit, which may have arrived", async () => {
    const lost = { unavailable: "closed" };
    line([], [lost, lost]);
    await expect(requestCloudDesignEngine(request(), 5_000)).resolves.toMatchObject({ type: "WORKSPACE_RESPONSE" });
    expect(sent()).toHaveLength(3);
    state.invoke.mockClear();
    line([], [lost]);
    await expect(requestCloudDesignEngine(edit(), 5_000)).rejects.toThrow(/unavailable/);
    expect(sent()).toHaveLength(1);
  });

  it("is no longer waited for once nobody wants the answer", async () => {
    const controller = new AbortController();
    line([{ open: false, again: 1_000 }]);
    const asked = requestCloudDesignEngine(request(), { timeoutMs: 5_000, signal: controller.signal });
    const refused = expect(asked).rejects.toThrow(/abort/i);
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    await refused;
    expect(sent()).toEqual([]);
  });

  it("is left alone once another workspace is shown, since both would take the one socket from each other", async () => {
    line([{ open: false, again: 1_000 }]);
    const refused = expect(requestCloudDesignEngine(request(), 5_000)).rejects.toThrow(/unavailable/);
    await vi.advanceTimersByTimeAsync(10);
    bindActiveWorkspaceFolder(() => null);
    await vi.advanceTimersByTimeAsync(1_000);
    await refused;
    expect(state.invoke.mock.calls.map(([op]) => op)).toEqual(["cloud_design_dial"]);
  });
});

it("claims only a cloud checkout's design requests", () => {
  expect(isCloudDesignEngineRequest(request())).toBe(true);
  expect(isCloudDesignEngineRequest(request("design.snapshot", { workspaceId: "/repo" }))).toBe(false);
  expect(isCloudDesignEngineRequest(request("git.status"))).toBe(false);
  expect(isCloudDesignEngineRequest({ ...request(), type: "AGENT_PROMPT" })).toBe(false);
});

it("answers as the Local engine does, on the VM's Design socket with the checkout's own key", async () => {
  await expect(requestCloudDesignEngine(request(), 20_000)).resolves.toMatchObject({
    type: "WORKSPACE_RESPONSE", op: "design.snapshot", result: { snapshot: { directoryId: "design_a" } } });
  const [dial, sent] = state.invoke.mock.calls;
  expect(dial).toEqual(["cloud_design_dial", { workspaceId, revision: "1/1/1/0" }]);
  expect(sent?.[0]).toBe("cloud_design_engine_request");
  expect(sent?.[1]).toMatchObject({ instanceId, timeoutMs: 20_000,
    frame: { type: "DESIGN_ENGINE_REQUEST", op: "design.snapshot", params: { workspaceId: key } } });
  expect(cloudDesignEngineCapabilities(key)).toEqual(new Set(engine));
});

it("keeps the engine's error code, message and remediation", async () => {
  state.invoke.mockImplementation(async (op: string, args: { frame: { id: string } }) => op === "cloud_design_dial"
    ? { open: true, instanceId, engine }
    : { type: "DESIGN_ENGINE_ERROR", requestId: args.frame.id, code: "DESIGN_CONFLICT", message: "Resolve the conflict.", remediation: "Open Changes." });
  await expect(requestCloudDesignEngine(request("design.frame.create", { workspaceId: key }))).resolves.toEqual({
    type: "WORKSPACE_ERROR", requestId: expect.any(String), op: "design.frame.create",
    code: "DESIGN_CONFLICT", message: "Resolve the conflict.", remediation: "Open Changes." });
});

it("sends a repository's own key for a workspace of several, and nothing for one that is not its repository", async () => {
  publishCloudRepositoryLayouts(new Map([[key, { repositories: [{ folder: "web", repository: "org/web" }, { folder: "api", repository: "org/api" }] }]]));
  await requestCloudDesignEngine(request("design.snapshot", { workspaceId: `${key}/api` }));
  expect(state.invoke.mock.calls.at(-1)?.[1].frame.params.workspaceId).toBe(`${key}/api`);
  state.invoke.mockClear();
  for (const target of [key, `${key}/docs`])
    await expect(requestCloudDesignEngine(request("design.snapshot", { workspaceId: target }))).rejects.toThrow(/unavailable/);
  expect(state.invoke).not.toHaveBeenCalled();
});

it("never dials for a stopped, read-only, non-creator or background workspace, and never falls back", async () => {
  for (const change of [{ status: "stopped" }, { write: false }, { preview: undefined }]) {
    Object.assign(state, { status: "ready", write: true, preview: 1 }, change);
    await expect(requestCloudDesignEngine(request())).rejects.toThrow(/unavailable/);
  }
  Object.assign(state, { status: "ready", write: true, preview: 1 });
  bindActiveWorkspaceFolder(() => "/repo");
  await expect(requestCloudDesignEngine(request())).rejects.toThrow(/unavailable/);
  expect(state.invoke).not.toHaveBeenCalled();
});

it("reports a person's Design edits on the VM as workspace activity, and never an open tab's reads", async () => {
  for (const op of ["design.snapshot", "design.thumbnails.read", "design.navigation.read", "design.page.select"])
    await requestCloudDesignEngine(request(op, { workspaceId: key }));
  expect(state.edit).not.toHaveBeenCalled();
  await requestCloudDesignEngine(request("design.transaction.apply", { workspaceId: key }));
  await requestCloudDesignEngine(request("design.history.undo", { workspaceId: key }));
  expect(state.edit.mock.calls).toEqual([[key], [key]]);
  // A repository of a workspace of several keeps the one workspace's idle clock.
  publishCloudRepositoryLayouts(new Map([[key, { repositories: [{ folder: "web", repository: "org/web" }, { folder: "api", repository: "org/api" }] }]]));
  await requestCloudDesignEngine(request("design.frame.create", { workspaceId: `${key}/api` }));
  expect(state.edit).toHaveBeenLastCalledWith(key);
});

/** Design ops that change nothing in the checkout. Every op the Local route handles is classified here or as an edit. */
const NOT_EDITS = [
  "design.capture", "design.catalog.read", "design.context.capture", "design.context.create", "design.context.inspect",
  "design.foundation.open", "design.frame", "design.frames", "design.frames.confirm", "design.frames.lint", "design.frames.prepare", "design.lint",
  "design.listDirectories", "design.navigation.read", "design.page.select", "design.preview", "design.preview.cancel",
  "design.previewExistingDirectory", "design.projection", "design.provenance", "design.recordings.read",
  "design.recordings.render", "design.review.capture", "design.review.evidence", "design.review.file",
  "design.review.proposal", "design.review.snapshot", "design.runtime.audit", "design.screenshot.set",
  "design.selection.set", "design.snapshot", "design.source", "design.styleBuilds.presence", "design.styles.refresh",
  "design.thumbnails.read", "design.thumbnails.render", "design.tokens", "design.verification.open",
];

it("classifies every Local Design route op as an edit or not", async () => {
  const routes = await readFile(new URL("../../../../engine/design/routes.ts", import.meta.url), "utf8");
  const ops = [...new Set([...routes.matchAll(/case "(design\.[A-Za-z.]+)"/g)].map(match => match[1]!))];
  expect(ops.length).toBeGreaterThan(60);
  expect(ops.filter(op => !isDesignEngineEdit(op) && !NOT_EDITS.includes(op))).toEqual([]);
  expect(NOT_EDITS.filter(op => isDesignEngineEdit(op) || !ops.includes(op))).toEqual([]);
});

it("says an oversized change is too large without sending it", async () => {
  await expect(requestCloudDesignEngine(request("design.node.html", { workspaceId: key, html: "x".repeat(9 * 1024 * 1024) })))
    .rejects.toThrow(/too large/);
  expect(state.invoke).not.toHaveBeenCalled();
});

it("refuses a VM whose Design socket does not serve the engine", async () => {
  state.invoke.mockImplementation(async (op: string) => op === "cloud_design_dial" ? { open: true, instanceId } : true);
  await expect(requestCloudDesignEngine(request())).rejects.toThrow(/unavailable/);
  expect(state.invoke.mock.calls.map(call => call[0])).toEqual(["cloud_design_dial"]);
  expect(cloudDesignEngineState(key)).toBe("unavailable");
});

it("resends once only a request that never left, and never one the socket may have carried", async () => {
  let answers = [{ unavailable: "instance" }];
  state.invoke.mockImplementation(async (op: string, args: { frame: { id: string } }) => op === "cloud_design_dial"
    ? { open: true, instanceId, engine } : answers.shift() ?? replied(args));
  await expect(requestCloudDesignEngine(request("design.frame.create", { workspaceId: key }))).resolves.toMatchObject({ type: "WORKSPACE_RESPONSE" });
  expect(state.invoke.mock.calls.filter(call => call[0] === "cloud_design_engine_request")).toHaveLength(2);
  state.invoke.mockClear();
  answers = [{ unavailable: "closed" }];
  await expect(requestCloudDesignEngine(request("design.frame.create", { workspaceId: key }))).rejects.toThrow(/unavailable/);
  expect(state.invoke.mock.calls.filter(call => call[0] === "cloud_design_engine_request")).toHaveLength(1);
});

it("discards a reply whose owner changed while it ran", async () => {
  let release!: (value: unknown) => void;
  state.invoke.mockImplementation(async (op: string) => op === "cloud_design_dial"
    ? { open: true, instanceId, engine } : new Promise(resolve => { release = resolve; }));
  const reading = requestCloudDesignEngine(request());
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  const sent = state.invoke.mock.calls.at(-1)?.[1] as { frame: { id: string } };
  state.generation = 2;
  release(replied(sent));
  await expect(reading).rejects.toThrow(/changed/);
});

it("cancels on the socket when its caller aborts", async () => {
  const controller = new AbortController();
  state.invoke.mockImplementation(async (op: string) => {
    if (op === "cloud_design_dial") return { open: true, instanceId, engine };
    if (op === "cloud_design_engine_request") { controller.abort(); return { unavailable: "closed" }; }
    return true;
  });
  await expect(requestCloudDesignEngine(request(), { timeoutMs: 5_000, signal: controller.signal })).rejects.toThrow();
  expect(state.invoke).toHaveBeenCalledWith("cloud_design_cancel", { workspaceId, id: expect.any(String) });
});

it("learns the engine once per owner, and waits for Retry after a failed dial", async () => {
  state.invoke.mockResolvedValueOnce({ open: false });
  expect(cloudDesignEngineState(key)).toBe("connecting");
  await connectCloudDesignEngine(key);
  expect(cloudDesignEngineState(key)).toBe("failed");
  await connectCloudDesignEngine(key);
  expect(state.invoke).toHaveBeenCalledTimes(1);
  await connectCloudDesignEngine(key, true);
  expect(cloudDesignEngineState(key)).toBe("ready");
  // Only Retry asks main to pass the failed dial's hold.
  expect(state.invoke.mock.calls.map(([op, args]) => [op, (args as { retry?: boolean }).retry])).toEqual([["cloud_design_dial", undefined], ["cloud_design_dial", true]]);
  await connectCloudDesignEngine(key);
  expect(state.invoke).toHaveBeenCalledTimes(2);
  // A new owner generation is a new socket: what the old one served is not assumed.
  state.generation = 2;
  expect(cloudDesignEngineState(key)).toBe("connecting");
  expect(cloudDesignEngineCapabilities(key)).toBeUndefined();
});

it("routes the facade's cloud Design requests and capabilities to the VM's Design socket, never a relay peer or Local", async () => {
  vi.stubGlobal("window", globalThis);
  const open = vi.fn();
  const client = new WorkspaceRuntimeClient({ open, workspaces: () => [],
    designEngine: { request: requestCloudDesignEngine, capabilities: cloudDesignEngineCapabilities } });
  const localSend = vi.fn();
  Object.assign(client, { ws: { readyState: 1, send: localSend, close: () => {} }, handshakeReady: true, _status: "connected" });
  expect(client.supportsEngineCapability(DESIGN_CATALOG_READ_CAPABILITY, key)).toBe(false);
  await expect(client.requestConnected(request() as never, 10_000)).resolves.toMatchObject({ type: "WORKSPACE_RESPONSE" });
  await expect(client.request(request("design.status") as never, 10_000)).resolves.toMatchObject({ type: "WORKSPACE_RESPONSE" });
  expect(client.supportsEngineCapability(DESIGN_CATALOG_READ_CAPABILITY, key)).toBe(true);
  expect(client.supportsEngineCapability("design.recordings.v1", key)).toBe(false);
  expect(open).not.toHaveBeenCalled();
  expect(localSend).not.toHaveBeenCalled();
  client.dispose();
  // Without the route, a cloud Design request fails rather than taking the relay or Local.
  const bare = new WorkspaceRuntimeClient({ open, workspaces: () => [] });
  Object.assign(bare, { ws: { readyState: 1, send: localSend, close: () => {} }, handshakeReady: true, _status: "connected" });
  await expect(bare.request(request() as never, 10_000)).rejects.toThrow(/direct workspace connection/);
  expect(bare.supportsEngineCapability(DESIGN_CATALOG_READ_CAPABILITY, key)).toBe(false);
  expect(open).not.toHaveBeenCalled();
  expect(localSend).not.toHaveBeenCalled();
  bare.dispose();
});
