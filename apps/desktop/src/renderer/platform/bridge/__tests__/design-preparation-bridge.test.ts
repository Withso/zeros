import { expect, it, vi } from "vitest";
import { DESIGN_DIRECTORIES_CAPABILITY } from "@zeros/design-runtime/directories";
import { DESIGN_FRAMES_CONFIRM_CAPABILITY } from "@zeros/design-runtime/frame-confirm";
import { bridgeDesignChangeDirectory, bridgeDesignConfirmFrames, bridgeDesignLintFrames, bridgeDesignPrepareFrames, bridgeDesignSetRuntimeAudit, rememberDesignDirectoryIdentity, supportsDesignDirectoryChanges } from "../design-bridge";
import type { RuntimeClient } from "../ws-client";
import { DESIGN_COMPONENT_OPTIONS_CAPABILITY, DESIGN_FRAMES_LINT_CAPABILITY, DESIGN_FRAMES_PREPARE_LINT_CAPABILITY, DESIGN_LAZY_PREPARATION_CAPABILITY,
  DESIGN_OPTIONS_SHOW_NOTHING_CAPABILITY, DESIGN_OPTIONS_SHOW_NOTHING_PARAM, DESIGN_PREPARED_FRAME_INVALID_MESSAGE, designPreparedFrameSchema,
  parseDesignFramesPrepareReply } from "@zeros/protocol/design-catalog";
import { DESIGN_SOURCE_SURFACES_CAPABILITY } from "@zeros/protocol/design-surface";

const input = { workspaceId: "local", directoryId: "design_test", catalogRevision: "a".repeat(64), files: ["page/f0.html"] };
const frame = { file: input.files[0], frameId: "f0", pageId: "page", title: "Frame", kind: "frame", x: 0, y: 0,
  width: 100, height: 100, z: 0, sourceVersion: "b".repeat(24), nodeCount: 1, modifiedAt: 0 };
const reply = () => ({ directoryId: input.directoryId, catalogRevision: input.catalogRevision, frames: [frame], errors: [] });
const refused = () => ({ ...reply(), frames: [], errors: [{ file: frame.file, message: DESIGN_PREPARED_FRAME_INVALID_MESSAGE }] });
function client(value: unknown, capable = true, surfaces = false, components = false) {
  return { supportsEngineCapability: (capability: string) => capable && (capability === DESIGN_LAZY_PREPARATION_CAPABILITY ||
    (surfaces && capability === DESIGN_SOURCE_SURFACES_CAPABILITY) || (components && capability === DESIGN_COMPONENT_OPTIONS_CAPABILITY)),
    request: vi.fn(async () => ({ type: "WORKSPACE_RESPONSE", result: value })) };
}
it("negotiates a component frame's options through the actual preparation reply decoder", async () => {
  const component = { elements: [{ tag: "zd-option", attributes: [{ name: "name", value: "width" }, { name: "type", value: "number" }, { name: "default", value: "1" }] }],
    reach: { width: "css" as const }, notApplied: "defaults" as const };
  const value = { ...reply(), frames: [{ ...frame, component }] };
  const bridge = client(value, true, false, true);
  await expect(bridgeDesignPrepareFrames(bridge as unknown as RuntimeClient, input)).resolves.toEqual(value);
  expect(bridge.request).toHaveBeenCalledWith({ type: "WORKSPACE_REQUEST", op: "design.frames.prepare", params: { ...input, componentOptions: true } }, 20_000);
  await expect(bridgeDesignPrepareFrames(client({ ...reply(), frames: [{ ...frame, component: { ...component, reach: { width: "sometimes" } } }] }, true, false, true) as unknown as RuntimeClient, input)).resolves.toEqual(refused());
});
it("carries a frame's component instances through the actual preparation reply decoder", async () => {
  // A frame-instances comparison key (16 hex characters), not a credential.
  const instances = { key: "00000000000000a1", components: { "chat-composer": { elements: [], reach: {}, file: "page/main.html", frame: true } },
    hosts: { inst: { component: "chat-composer", attributes: { width: "800", "zd-variant": "compact" }, failed: true as const } } };
  const value = { ...reply(), frames: [{ ...frame, instances }] };
  await expect(bridgeDesignPrepareFrames(client(value, true, false, true) as unknown as RuntimeClient, input)).resolves.toEqual(value);
  for (const bad of [{ ...instances, key: "x" }, { ...instances, hosts: { inst: { component: "Bad Name", attributes: {} } } }])
    await expect(bridgeDesignPrepareFrames(client({ ...reply(), frames: [{ ...frame, instances: bad }] }, true, false, true) as unknown as RuntimeClient, input)).resolves.toEqual(refused());
});
it("negotiates and retains passive HTML costs through the actual preparation reply decoder", async () => {
  const value = { ...reply(), frames: [{ ...frame, surfaceCost: { sourceBytes: 400, nodes: 7, imageBytes: 0 } }] };
  const bridge = client(value, true, true);
  await expect(bridgeDesignPrepareFrames(bridge as unknown as RuntimeClient, input)).resolves.toEqual(value);
  expect(bridge.request).toHaveBeenCalledWith({ type: "WORKSPACE_REQUEST", op: "design.frames.prepare", params: { ...input, surfaceCosts: true } }, 20_000);
});
it("asks for prepared lint rows only from an engine that negotiates them, and drops malformed rows", async () => {
  const lint = { checkedFiles: [frame.file], violations: [{ ruleId: "unknown-token", severity: "warning", message: "Unknown", file: frame.file, line: 1, column: 1 }] };
  const capable = { ...client({ ...reply(), lint }), supportsEngineCapability: (capability: string) =>
    capability === DESIGN_LAZY_PREPARATION_CAPABILITY || capability === DESIGN_FRAMES_PREPARE_LINT_CAPABILITY };
  await expect(bridgeDesignPrepareFrames(capable as unknown as RuntimeClient, { ...input, lintFiles: input.files })).resolves.toEqual({ ...reply(), lint });
  expect(capable.request).toHaveBeenCalledWith({ type: "WORKSPACE_REQUEST", op: "design.frames.prepare", params: { ...input, lintFiles: input.files } }, 20_000);
  const malformed = { ...capable, request: vi.fn(async () => ({ type: "WORKSPACE_RESPONSE", result: { ...reply(), lint: { checkedFiles: 42 } } })) };
  await expect(bridgeDesignPrepareFrames(malformed as unknown as RuntimeClient, { ...input, lintFiles: input.files })).resolves.toEqual(reply());
  const old = client(reply());
  await bridgeDesignPrepareFrames(old as unknown as RuntimeClient, { ...input, lintFiles: input.files });
  expect(old.request).toHaveBeenCalledWith({ type: "WORKSPACE_REQUEST", op: "design.frames.prepare", params: input }, 20_000);
});
it("asks for written frames' lint rows only from an engine that negotiates design.frames.lint, and admits only rows for the versions asked", async () => {
  const asked = { workspaceId: "local", directoryId: input.directoryId, frames: [{ file: frame.file, sourceVersion: frame.sourceVersion }] };
  const row = { ruleId: "unknown-token", severity: "warning", message: "Unknown", file: frame.file, line: 1, column: 1 };
  const value = { frames: asked.frames, checkedFiles: [frame.file], violations: [row] };
  const capable = (result: unknown) => ({ ...client(result), supportsEngineCapability: (capability: string) => capability === DESIGN_FRAMES_LINT_CAPABILITY });
  const bridge = capable(value);
  await expect(bridgeDesignLintFrames(bridge as unknown as RuntimeClient, asked)).resolves.toEqual(value);
  expect(bridge.request).toHaveBeenCalledWith({ type: "WORKSPACE_REQUEST", op: "design.frames.lint", params: asked }, 20_000);
  for (const foreign of [{ ...value, frames: [{ file: frame.file, sourceVersion: "c".repeat(24) }] },
    { ...value, frames: [] }, { ...value, checkedFiles: [], frames: [], violations: [row] }])
    await expect(bridgeDesignLintFrames(capable(foreign) as unknown as RuntimeClient, asked)).rejects.toThrow();
  // A cloud VM's Design socket that lists it is asked the same way.
  const cloud = capable(value);
  await expect(bridgeDesignLintFrames(cloud as unknown as RuntimeClient, { ...asked, workspaceId: "cloud://org/workspace" })).resolves.toEqual(value);
  for (const [workspaceId, engine] of [["cloud://org/workspace", client(value)], ["local", client(value)]] as const) {
    await expect(bridgeDesignLintFrames(engine as unknown as RuntimeClient, { ...asked, workspaceId })).resolves.toBeNull();
    expect(engine.request).not.toHaveBeenCalled();
  }
});
it.each(["local", "cloud://org/workspace"])("asks which held frames still hold only from an engine that negotiates it, for %s", async (workspaceId) => {
  const asked = { workspaceId, directoryId: input.directoryId, catalogRevision: input.catalogRevision, frames: [{ file: frame.file, key: "held" }] };
  const value = { directoryId: input.directoryId, catalogRevision: input.catalogRevision, confirmed: [frame.file], lintInputs: "d".repeat(64) };
  const capable = (result: unknown) => ({ ...client(result), supportsEngineCapability: (capability: string) => capability === DESIGN_FRAMES_CONFIRM_CAPABILITY });
  const bridge = capable(value);
  await expect(bridgeDesignConfirmFrames(bridge as unknown as RuntimeClient, asked)).resolves.toEqual({ confirmed: [frame.file], lintInputs: value.lintInputs });
  expect(bridge.request).toHaveBeenCalledWith({ type: "WORKSPACE_REQUEST", op: "design.frames.confirm", params: asked }, 10_000);
  for (const foreign of [{ ...value, confirmed: ["page/other.html"] }, { ...value, directoryId: "design_other" }, { ...value, catalogRevision: "c".repeat(64) }])
    await expect(bridgeDesignConfirmFrames(capable(foreign) as unknown as RuntimeClient, asked)).rejects.toThrow();
  const old = { ...client(value), supportsEngineCapability: () => false };
  await expect(bridgeDesignConfirmFrames(old as unknown as RuntimeClient, asked)).resolves.toBeNull();
  expect(old.request).not.toHaveBeenCalled();
});
it.each(["local", "cloud://org/workspace"])("changes a Design folder and reads the list the answer carries, for %s", async (workspaceId) => {
  const listing = { directories: ["Brand"], hidden: ["Old"], directoryIds: { Brand: "design_brand" }, pointer: "Brand", active: "Brand", target: { directory: "Brand", exists: true } };
  const change = { kind: "rename" as const, directory: "Design", name: "Brand" };
  const capable = (result: unknown) => ({ ...client(result), supportsEngineCapability: (capability: string) => capability === DESIGN_DIRECTORIES_CAPABILITY }) as unknown as RuntimeClient;
  const bridge = capable({ directory: "Brand", listing });
  expect(supportsDesignDirectoryChanges(bridge, workspaceId)).toBe(true);
  await expect(bridgeDesignChangeDirectory(bridge, workspaceId, change)).resolves.toEqual({ directory: "Brand", listing });
  expect(bridge.request).toHaveBeenCalledWith({ type: "WORKSPACE_REQUEST", op: "design.directory.change", params: { workspaceId, change } }, 60_000);
  await expect(bridgeDesignChangeDirectory(capable({ refused: "taken", listing }), workspaceId, change)).resolves.toEqual({ refused: "taken", listing });
  await expect(bridgeDesignChangeDirectory(capable({ directory: "Brand" }), workspaceId, change)).rejects.toThrow();
  expect(supportsDesignDirectoryChanges({ ...client(null), supportsEngineCapability: () => false } as unknown as RuntimeClient, workspaceId)).toBe(false);
});
it("is told a frame shows nothing only after negotiating it, and refuses such a record otherwise", async () => {
  const component = { elements: [], reach: {}, notApplied: "nothing" as const };
  const value = { ...reply(), frames: [{ ...frame, component }] };
  const capable = { ...client(value, true, false, true), supportsEngineCapability: (capability: string) =>
    [DESIGN_LAZY_PREPARATION_CAPABILITY, DESIGN_COMPONENT_OPTIONS_CAPABILITY, DESIGN_OPTIONS_SHOW_NOTHING_CAPABILITY].includes(capability) };
  await expect(bridgeDesignPrepareFrames(capable as unknown as RuntimeClient, input)).resolves.toEqual(value);
  expect(capable.request).toHaveBeenCalledWith({ type: "WORKSPACE_REQUEST", op: "design.frames.prepare",
    params: { ...input, componentOptions: true, [DESIGN_OPTIONS_SHOW_NOTHING_PARAM]: true } }, 20_000);
  const old = client(value, true, false, true);
  await expect(bridgeDesignPrepareFrames(old as unknown as RuntimeClient, input)).resolves.toEqual(refused());
  expect(old.request).toHaveBeenCalledWith({ type: "WORKSPACE_REQUEST", op: "design.frames.prepare", params: { ...input, componentOptions: true } }, 20_000);
  // A cloud VM's Design socket negotiates exactly what it lists.
  const cloud = { workspaceId: "cloud://org/workspace" };
  await expect(bridgeDesignPrepareFrames(capable as unknown as RuntimeClient, { ...input, ...cloud })).resolves.toEqual(value);
  expect(capable.request).toHaveBeenLastCalledWith({ type: "WORKSPACE_REQUEST", op: "design.frames.prepare",
    params: { ...input, ...cloud, componentOptions: true, [DESIGN_OPTIONS_SHOW_NOTHING_PARAM]: true } }, 20_000);
});
it("prepares an exact Local directory without retargeting to a later selection", async () => {
  const bridge = client(reply());
  rememberDesignDirectoryIdentity(input.workspaceId, "design_other");
  await expect(bridgeDesignPrepareFrames(bridge as unknown as RuntimeClient, input)).resolves.toEqual(reply());
  expect(bridge.request).toHaveBeenCalledWith({ type: "WORKSPACE_REQUEST", op: "design.frames.prepare", params: input }, 20_000);
});
it("rejects foreign ownership and incomplete coverage, and admits no invalid prepared geometry", async () => {
  for (const value of [
    { ...reply(), directoryId: "design_other" }, { ...reply(), frames: [] },
    { ...reply(), frames: [frame, frame] },
  ]) await expect(bridgeDesignPrepareFrames(client(value) as unknown as RuntimeClient, input)).rejects.toThrow();
  for (const value of [
    { ...reply(), frames: [{ ...frame, width: -1 }] },
    { ...reply(), frames: [{ ...frame, sourceVersion: input.catalogRevision }] },
  ]) await expect(bridgeDesignPrepareFrames(client(value) as unknown as RuntimeClient, input)).resolves.toEqual(refused());
});
it("prepares on any engine that negotiates preparation and leaves old ones on their compatibility path", async () => {
  for (const workspaceId of ["cloud://org/workspace", "local"]) {
    const bridge = client(reply(), false);
    await expect(bridgeDesignPrepareFrames(bridge as unknown as RuntimeClient, { ...input, workspaceId })).rejects.toThrow(/Local engine/);
    expect(bridge.request).not.toHaveBeenCalled();
  }
  const cloud = client({ ...reply() });
  await expect(bridgeDesignPrepareFrames(cloud as unknown as RuntimeClient, { ...input, workspaceId: "cloud://org/workspace" })).resolves.toEqual(reply());
});
it("does not admit a reply from a retired connection", async () => {
  let status!: (value: string) => void;
  let resolve!: (value: unknown) => void;
  const bridge = { supportsEngineCapability: () => true, onStatusChange: (listener: typeof status) => { status = listener; return vi.fn(); },
    request: () => new Promise((done) => { resolve = done; }) } as unknown as RuntimeClient;
  const pending = bridgeDesignPrepareFrames(bridge, input);
  status("disconnected"); status("connected");
  resolve({ type: "WORKSPACE_RESPONSE", result: reply() });
  await expect(pending).rejects.toThrow(/retired/);
});

it.each(["audit-limit", "layer-tree-limit"] as const)("accepts an exact-frame %s audit readback", async (ruleId) => {
  const warning = { ruleId, oid: "root", message: "The runtime reached its inspection limit.", fix: "Simplify this frame." };
  const violations = [{ ...warning, file: frame.file, severity: "warning", line: 2, column: 1 }];
  const result = { ok: true, sourceVersion: frame.sourceVersion, violations };
  await expect(bridgeDesignSetRuntimeAudit(client(result) as unknown as RuntimeClient, "local", {
    frame: frame.file, sourceVersion: frame.sourceVersion, warnings: [warning],
  })).resolves.toEqual({ sourceVersion: frame.sourceVersion, violations });
});

it("rejects foreign generations, foreign frames, and malformed audit readbacks", async () => {
  const violation = { ruleId: "contrast", file: frame.file, severity: "warning", message: "Contrast needs review.", line: 1, column: 1 };
  const result = { sourceVersion: frame.sourceVersion, violations: [violation] };
  for (const value of [
    { ...result, sourceVersion: "c".repeat(24) },
    { ...result, violations: [{ ...violation, file: "other.html" }] },
    { ...result, violations: [{ ...violation, ruleId: "unknown-rule" }] },
    { ...result, violations: [{ ...violation, severity: "error" }] },
    { ...result, violations: [{ ...violation, line: 0 }] },
    { ...result, violations: [{ ...violation, column: 1.5 }] },
    { ...result, violations: [{ ...violation, oid: 42 }] },
    { ...result, violations: [{ ...violation, fix: {} }] },
    { ...result, violations: Array.from({ length: 129 }, () => violation) },
  ]) {
    await expect(bridgeDesignSetRuntimeAudit(client(value) as unknown as RuntimeClient, "local", {
      frame: frame.file, sourceVersion: frame.sourceVersion, warnings: [],
    })).rejects.toThrow("design.runtime.audit: malformed engine response");
  }
});

it("retains compatibility with engines that omit audit readback", async () => {
  await expect(bridgeDesignSetRuntimeAudit(client({ ok: true }) as unknown as RuntimeClient, "local", {
    frame: frame.file, sourceVersion: frame.sourceVersion, warnings: [],
  })).resolves.toBeUndefined();
});

it("drops only a frame whose prepared record does not hold, reporting that frame, and keeps the rest", async () => {
  const files = ["page/f0.html", "page/f1.html", "page/f2.html"];
  const batch = { ...input, files };
  const record = (file: string, index: number) => ({ ...frame, file, frameId: `f${index}` });
  const oversize = { elements: Array.from({ length: 161 }, () => ({ tag: "zd-note", attributes: [] })), reach: {} };
  const value = { ...reply(), frames: [record(files[0]!, 0), { ...record(files[1]!, 1), component: oversize }, record(files[2]!, 2)] };
  const result = await bridgeDesignPrepareFrames(client(value, true, false, true) as unknown as RuntimeClient, batch);
  expect(result.frames.map(({ file }) => file)).toEqual([files[0], files[2]]);
  expect(result.errors).toEqual([{ file: files[1], message: DESIGN_PREPARED_FRAME_INVALID_MESSAGE }]);
  // A malformed record can be dropped only if it identifies a requested frame.
  await expect(bridgeDesignPrepareFrames(client({ ...value, frames: [record(files[0]!, 0), { ...oversize, file: 42 }, record(files[2]!, 2)] },
    true, false, true) as unknown as RuntimeClient, batch)).rejects.toThrow();
});

it("validates each prepared frame record once, and still bounds what it reports", async () => {
  const files = Array.from({ length: 16 }, (_, index) => `page/f${index}.html`);
  const batch = { ...input, files };
  const records = files.map((file, index) => ({ ...frame, file, frameId: `f${index}` }));
  const run = vi.spyOn(designPreparedFrameSchema._zod, "run");
  try {
    const result = await bridgeDesignPrepareFrames(client({ ...reply(), frames: records }) as unknown as RuntimeClient, batch);
    expect(result.frames).toHaveLength(16);
    expect(run).toHaveBeenCalledTimes(16);
  } finally {
    run.mockRestore();
  }
  // Failed records become errors, and errors stay within the reply's bound of 16.
  const broken = (index: number) => ({ ...records[index]!, sourceVersion: "not a version" });
  const errors = (count: number) => Array.from({ length: count }, (_, index) => ({ file: `page/e${index}.html`, message: "x" }));
  const near = parseDesignFramesPrepareReply({ ...reply(), frames: [broken(0), records[1]], errors: errors(15) });
  expect(near.frames).toEqual([records[1]]);
  expect(near.errors).toHaveLength(16);
  expect(() => parseDesignFramesPrepareReply({ ...reply(), frames: [broken(0), broken(1), records[2]], errors: errors(15) })).toThrow();
  expect(() => parseDesignFramesPrepareReply({ ...reply(), frames: records, errors: errors(17) })).toThrow();
  expect(() => parseDesignFramesPrepareReply({ ...reply(), frames: [...records, records[0]] })).toThrow();
  expect(() => parseDesignFramesPrepareReply({ ...reply(), extra: true })).toThrow();
});
