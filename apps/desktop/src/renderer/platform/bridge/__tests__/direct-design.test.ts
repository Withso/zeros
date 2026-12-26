import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { bindActiveWorkspaceFolder } from "../../../state/active-workspace-folder";
import { cloudDesignAgentDirectory, cloudDesignTarget, cloudDesignVisible, directDesignLayers, directDesignCatalog, directDesignPicture, directDesignPreview, directDesignSource } from "../direct-design";
import { publishCloudRepositoryLayouts } from "../cloud-repository-routing";

const state = vi.hoisted(() => ({ invoke: vi.fn(), edit: vi.fn(), owner: 1, creator: "first", write: true, preview: 1, status: "ready", pending: false,
  sharing: undefined as { viewerRole: string; teamWriting?: boolean; readOnly?: boolean } | undefined }));
vi.mock("../../runtime", () => ({ nativeInvoke: state.invoke }));
vi.mock("../../../state/cloud-file-edit-activity", () => ({ recordCloudFileEdit: state.edit }));
vi.mock("../../../state/cloud-workspace-catalog", () => ({
  cloudWorkspaceDocument: () => ({ ownerUserId: state.creator, capabilities: { canWrite: state.write, designPreview: state.preview }, repository: { owner: "org", name: "web" },
    status: state.status, generation: { number: 1 }, sharing: state.sharing }),
  canReadCloudWorkspace: () => true,
  cloudWorkspaceOwnerGeneration: () => state.owner,
  cloudCatalogGeneration: () => 1,
  cloudWorkspaceStopVersion: () => 0,
  isCloudWorkspaceLifecyclePending: () => state.pending,
  subscribeCloudWorkspaces: () => () => {},
}));

const workspaceId = "22222222-2222-4222-8222-222222222222";
const key = `cloud://11111111-1111-4111-8111-111111111111/${workspaceId}`;
const read = { op: "design.source.read", params: { repository: "org/web", directory: "Design", directoryId: "design_main", frameId: "home" } } as const;
const source = { source: "<main/>", revision: "a".repeat(64) };
const run = (folder = key) => directDesignSource(folder, read, new AbortController().signal);
let changed: (() => void) | undefined;
beforeEach(() => {
  Object.assign(state, { write: true, status: "ready", owner: 1, pending: false, preview: 1, sharing: undefined });
  state.edit.mockReset();
  state.invoke.mockReset().mockImplementation(async (op, args) => {
    if (op === "cloud_design_dial") return { open: true, instanceId: workspaceId };
    if (op === "cloud_design_request") return { type: "WORKSPACE_RESPONSE", requestId: args.frame.id, result: source };
    return true;
  });
  bindActiveWorkspaceFolder(() => key, listener => { changed = listener; return () => { changed = undefined; }; });
});
afterEach(() => {
  bindActiveWorkspaceFolder(() => null);
  publishCloudRepositoryLayouts(new Map());
});

it("keeps Local, Remote, stopped, read-only and missing repository targets off the socket", async () => {
  for (const folder of ["/repo", "remote://host/repo", key + "/nested"]) await expect(run(folder)).rejects.toThrow();
  state.status = "stopped";
  await expect(run()).rejects.toThrow();
  state.status = "ready";
  state.write = false;
  await expect(run()).rejects.toThrow();
  state.write = true;
  publishCloudRepositoryLayouts(new Map([[key, { repositories: [{ folder: "api", repository: "org/api" }] }]]));
  await expect(run()).rejects.toThrow();
  expect(state.invoke).not.toHaveBeenCalled();
});

it("uses only the direct path, refusing unsupported workers without a relay retry", async () => {
  state.invoke.mockResolvedValueOnce({ open: false });
  await expect(run()).rejects.toThrow(/unavailable/);
  await expect(run()).resolves.toEqual(source);
  expect(state.invoke.mock.calls.map(call => call[0])).toEqual(["cloud_design_dial", "cloud_design_dial", "cloud_design_request"]);
  expect(state.invoke.mock.calls.at(-1)?.[1].frame.params).toEqual({ ...read.params, workspaceId });
  expect(changed).toBeUndefined();
});

it("reports a write as the workspace's activity, which a read never does", async () => {
  await run();
  expect(state.edit).not.toHaveBeenCalled();
  await directDesignSource(key, { op: "design.source.write", params: { ...read.params, expectedRevision: source.revision, source: "<main>new</main>" } },
    new AbortController().signal);
  expect(state.edit).toHaveBeenCalledExactlyOnceWith(key);
});

it("does not dispatch after an owner change during dial", async () => {
  const pending = run();
  state.owner++;
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(state.invoke).toHaveBeenCalledTimes(1);
});

it("cancels in flight on navigation even when returning immediately to the same folder", async () => {
  state.invoke.mockResolvedValueOnce({ open: true, instanceId: workspaceId }).mockImplementationOnce(() => new Promise(() => {}));
  const pending = run();
  await vi.waitFor(() => expect(state.invoke).toHaveBeenCalledTimes(2));
  changed!();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(state.invoke).toHaveBeenLastCalledWith("cloud_design_cancel", { workspaceId, id: state.invoke.mock.calls[1]![1].frame.id });
});

it("gates the preview on a running owner without connecting to discover availability", async () => {
  state.preview = 0;
  expect(cloudDesignTarget(key)).toBeUndefined();
  await expect(directDesignCatalog(key, "org/web", new AbortController().signal)).rejects.toThrow();
  state.preview = 1;
  publishCloudRepositoryLayouts(new Map([[key, { repositories: [{ folder: "api", repository: "org/api" }] }]]));
  expect(cloudDesignTarget(key)?.repositories).toEqual(["org/api"]);
  state.status = "stopped";
  expect(cloudDesignTarget(key)).toBeUndefined();
  expect(state.invoke).not.toHaveBeenCalled();
});

it("keeps the Design tab while the machine sleeps, starts, stops or failed", () => {
  for (const status of ["ready", "busy", "stopped", "stopping", "waking", "provisioning", "setting_up", "failed", "archived"]) {
    state.status = status;
    state.pending = !["ready", "busy", "stopped"].includes(status);
    expect(cloudDesignVisible(key), status).toBe(true);
    expect(!!cloudDesignTarget(key), status).toBe(status === "ready" || status === "busy");
  }
  expect(state.invoke).not.toHaveBeenCalled();
});

it("has no Design tab without the server's Design, without write access, for a teammate or in team writing", () => {
  state.status = "stopped";
  expect(cloudDesignVisible(key)).toBe(true);
  for (const off of [{ preview: 0 }, { write: false }, { sharing: { viewerRole: "follower" } }, { sharing: { viewerRole: "creator", teamWriting: true } },
    { sharing: { viewerRole: "creator", readOnly: true } }]) {
    Object.assign(state, off);
    expect(cloudDesignVisible(key), JSON.stringify(off)).toBe(false);
    Object.assign(state, { preview: 1, write: true, sharing: undefined });
  }
  publishCloudRepositoryLayouts(new Map([[key, { repositories: [] }]]));
  expect(cloudDesignVisible(key)).toBe(false);
  for (const folder of ["/repo", "remote://host/repo", key + "/web"]) expect(cloudDesignVisible(folder)).toBe(false);
});

it("names a Design folder from the project folder only in a workspace of several repositories", () => {
  expect(cloudDesignAgentDirectory(key, "org/web", "Design")).toBe("Design");
  publishCloudRepositoryLayouts(new Map([[key, { repositories: [{ folder: "web", repository: "org/web" }, { folder: "api-2", repository: "org/api" }] }]]));
  expect(cloudDesignAgentDirectory(key, "org/api", "docs/Design")).toBe("api-2/docs/Design");
  expect(cloudDesignAgentDirectory(key, "org/other", "Design")).toBe("Design");
  expect(cloudDesignAgentDirectory(key, undefined, "Design")).toBe("Design");
  expect(cloudDesignAgentDirectory("/work/project", "org/api", "Design")).toBe("Design");
});

it("rejects source replies for preview requests and uses only the Design socket", async () => {
  const signal = new AbortController().signal;
  await expect(directDesignCatalog(key, "org/web", signal)).rejects.toThrow(/Mismatched/);
  await expect(directDesignPreview(key, { ...read.params, revision: source.revision }, signal)).rejects.toThrow(/Mismatched/);
  expect(state.invoke.mock.calls.filter(([op]) => op === "cloud_design_request").map(([, args]) => args.frame.op))
    .toEqual(["design.preview.catalog", "design.preview.render"]);
});

it("only accepts unchanged pixels for the supplied tier and revision", async () => {
  const signal = new AbortController().signal;
  const params = { ...read.params, revision: source.revision, maxDimension: 128 as const };
  const result = { unchanged: true, revision: "c".repeat(64) };
  state.invoke.mockImplementation(async (op, args) => op === "cloud_design_dial" ? { open: true, instanceId: workspaceId }
    : { type: "WORKSPACE_RESPONSE", requestId: args.frame.id, result });
  await expect(directDesignPicture(key, params, signal, result.revision)).resolves.toEqual(result);
  expect(state.invoke.mock.calls[1]![1].frame.params).toEqual({ ...params, workspaceId, knownRevision: result.revision });
  await expect(directDesignPicture(key, params, signal, source.revision)).rejects.toThrow(/Mismatched/);
});

it("rejects duplicate frame identities before constructing a spatial index from VM data", async () => {
  const frame = { id: "same", title: "Title", width: 40, height: 60, placement: { x: 0, y: 0, z: 1 } };
  const result = { directories: [{ directory: "Design", directoryId: "design_main", revision: source.revision,
    pages: [{ id: "home", title: "Home", frames: [frame, frame] }] }] };
  state.invoke.mockImplementation(async (op, args) => op === "cloud_design_dial" ? { open: true, instanceId: workspaceId }
    : { type: "WORKSPACE_RESPONSE", requestId: args.frame.id, result });
  await expect(directDesignCatalog(key, "org/web", new AbortController().signal)).rejects.toThrow();
});

it("isolates persistent previews when the workspace creator changes across sessions", () => {
  state.preview = 1;
  const first = cloudDesignTarget(key)?.key;
  expect(first).toBeDefined();
  state.creator = "second";
  try { expect(cloudDesignTarget(key)?.key).not.toBe(first); }
  finally { state.creator = "first"; }
});

it("binds edits to the preview owner and never replays an uncertain write via the relay", async () => {
  const signal = new AbortController().signal;
  const target = { ...read.params, revision: source.revision };
  const edit = { expectedRevision: "b".repeat(64), nodeId: "title", patch: { text: "New" } };
  state.preview = 0;
  await expect(directDesignLayers(key, target, signal, edit)).rejects.toThrow();
  expect(state.invoke).not.toHaveBeenCalled();
  state.preview = 1;
  state.invoke.mockImplementation(async (op, args) => {
    if (op === "cloud_design_dial") return { open: true, instanceId: workspaceId };
    expect(args.frame).toMatchObject({ op: "design.layers.apply", params: { workspaceId, ...target, ...edit } });
    throw new Error("Socket closed");
  });
  await expect(directDesignLayers(key, target, signal, edit)).rejects.toThrow("Socket closed");
  expect(state.invoke.mock.calls.map(call => call[0])).toEqual(["cloud_design_dial", "cloud_design_request"]);
});
