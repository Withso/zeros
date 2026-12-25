import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DesignWorkspaceSnapshotWire } from "../../../platform/git";
import { DESIGN_FRAMES_CHANGES_CAPABILITY, DESIGN_FRAMES_LINT_CAPABILITY } from "@zeros/protocol/design-catalog";

const producer = vi.hoisted(() => ({ navigation: vi.fn(), prepare: vi.fn(), snapshot: vi.fn(), lint: vi.fn(), audit: vi.fn(), capabilities: new Set<string>() }));
vi.mock("../../../platform/git", async (original) => ({
  ...await original<typeof import("../../../platform/git")>(),
  designPrepareFrames: producer.prepare,
  designLintFrames: producer.lint,
  designSnapshot: producer.snapshot,
  designSetRuntimeAudit: producer.audit,
}));
vi.mock("../../../platform/bridge/active-bridge", () => ({
  getActiveBridge: () => ({ supportsEngineCapability: (capability: string) => producer.capabilities.has(capability) }),
  onActiveBridgeConnected: () => () => {},
  onActiveBridgeChange: () => () => {},
}));
vi.mock("../state/design-workspace-preparation", async (original) => ({
  ...await original<typeof import("../state/design-workspace-preparation")>(),
  readDesignNavigation: producer.navigation,
}));

import { designBackgroundWork } from "../state/design-background-work";
import { applyDesignFramesChange, applyDesignWorkspaceRefreshVersion, designFramePreparation, designWorkspaceSnapshotCache,
  fetchDesignWorkspaceSnapshot, primeDesignWorkspaceSnapshot, reconcileDesignWorkspaceRuntimeAudit, resetDesignWorkspaceCacheForTests } from "../state/design-workspace-cache";

const token = {};
const revision = "a".repeat(64);
const workspaceId = "personal";
function prepared(count = 3): DesignWorkspaceSnapshotWire {
  const frames = Array.from({ length: count }, (_, index) => ({ file: `frame-${index}.html`, frameId: `frame_${index}`, pageId: "main",
    title: `Frame ${index}`, kind: "frame" as const, x: index * 100, y: 0, width: 100, height: 100, z: index, nodeCount: 1, modifiedAt: 1,
    sourceVersion: "b".repeat(24) }));
  return { directoryId: "design_test", protocolCapability: null, tokens: [], tokenSourceVersion: "tokens", assets: [],
    lint: { workspacePath: `/fixture/${workspaceId}`, checkedFiles: [], violations: [], healedOids: 0 }, frames,
    preparation: { revision, epoch: 2, current: frames.map(frame => frame.file), errors: {},
      descriptions: frames.map(({ sourceVersion: _source, nodeCount: _nodes, modifiedAt: _modified, ...description }) =>
        ({ ...description, preparation: "unprepared" as const })) } };
}
beforeEach(() => {
  designFramePreparation.setDemand(token, null);
  resetDesignWorkspaceCacheForTests();
  vi.resetAllMocks();
  producer.capabilities.clear();
});
afterEach(() => { designFramePreparation.setDemand(token, null); });

it("re-prepares only the frames an engine change names, keeping the others and their pixels current", async () => {
  // An agent editing one frame of a 1,000-frame page re-prepared every
  // visible frame: about 5 s before its new picture.
  const before = prepared();
  designWorkspaceSnapshotCache.setData(workspaceId, before);
  designFramePreparation.setDemand(token, { workspaceId, files: before.frames.map(frame => frame.file) });
  producer.prepare.mockImplementation(async (_workspace: string, _directory: string, _revision: string, files: string[]) => ({
    catalogRevision: revision, errors: [],
    frames: before.frames.filter(frame => files.includes(frame.file)).map(frame => ({ ...frame, sourceVersion: "c".repeat(24) })) }));
  applyDesignFramesChange(workspaceId, { directoryId: "design_test", sequence: 1, frames: ["frame-1.html"], catalog: false, all: false });
  // The changed frame keeps its last record as a cover while it prepares.
  expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames[1]!.sourceVersion).toBe("b".repeat(24));
  await vi.waitFor(() => expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames[1]!.sourceVersion).toBe("c".repeat(24)));
  expect(producer.prepare).toHaveBeenCalledOnce();
  expect(producer.prepare).toHaveBeenCalledWith(workspaceId, "design_test", revision, ["frame-1.html"], ["frame-1.html"]);
  const after = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data!;
  expect(after.frames.map(frame => frame.sourceVersion)).toEqual(["b".repeat(24), "c".repeat(24), "b".repeat(24)]);
  expect(after.preparation?.current).toEqual(expect.arrayContaining(before.frames.map(frame => frame.file)));
  expect(producer.navigation).not.toHaveBeenCalled();
});

it("prepares a frame again that changes while its first preparation is under way", async () => {
  const before = prepared();
  designWorkspaceSnapshotCache.setData(workspaceId, { ...before, frames: [], preparation: { ...before.preparation!, current: [] } });
  const answers: Array<() => void> = [];
  producer.prepare.mockImplementation((_workspace: string, _directory: string, _revision: string, files: string[]) => new Promise((resolve) => {
    const sourceVersion = (answers.length ? "c" : "b").repeat(24);
    answers.push(() => resolve({ catalogRevision: revision, errors: [],
      frames: before.frames.filter(frame => files.includes(frame.file)).map(frame => ({ ...frame, sourceVersion })) }));
  }));
  designFramePreparation.setDemand(token, { workspaceId, files: before.frames.map(frame => frame.file) });
  // No frame is current yet, so the change alone starts nothing.
  applyDesignFramesChange(workspaceId, { directoryId: "design_test", sequence: 1, frames: ["frame-1.html"], catalog: false, all: false });
  answers[0]!();
  await vi.waitFor(() => expect(answers).toHaveLength(2));
  answers[1]!();
  await vi.waitFor(() => expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames).toHaveLength(3));
  expect(producer.prepare.mock.calls.map(call => call[3])).toEqual([before.frames.map(frame => frame.file), ["frame-1.html"]]);
  expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data!.frames.map(frame => frame.sourceVersion![0])).toEqual(["b", "c", "b"]);
});

it("keeps the waiting frames that a change publishes", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const before = prepared(200);
    designWorkspaceSnapshotCache.setData(workspaceId, { ...before, frames: [], preparation: { ...before.preparation!, current: [] } });
    const answers: Array<() => void> = [];
    producer.prepare.mockImplementation((_workspace: string, _directory: string, _revision: string, files: string[]) => new Promise((resolve) => {
      answers.push(() => resolve({ catalogRevision: revision, errors: [], frames: before.frames.filter(frame => files.includes(frame.file)) }));
    }));
    const current = () => designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data!.preparation!.current;
    designFramePreparation.setDemand(token, { workspaceId, files: before.frames.map(frame => frame.file) });
    for (let batch = 0; batch < 3; batch++) {
      answers[batch]!();
      await vi.waitFor(() => expect(answers).toHaveLength(batch + 2));
    }
    expect(current()).toHaveLength(32);
    // The page was busy for longer than the 16 waiting frames may wait.
    vi.setSystemTime(Date.now() + 600);
    applyDesignFramesChange(workspaceId, { directoryId: "design_test", sequence: 1, frames: ["frame-1.html"], catalog: false, all: false });
    expect(current()).toEqual(before.frames.slice(0, 48).map(frame => frame.file).filter(file => file !== "frame-1.html"));
    designFramePreparation.setDemand(token, null);
    answers[3]!();
    await vi.waitFor(() => expect(designFramePreparation.usage().running).toBe(0));
  } finally { vi.useRealTimers(); }
});

it("lints a changed frame again that waits for its next preparation", async () => {
  // After a local edit the other frames are not current for a moment.
  const before = prepared();
  const row = (message: string) => ({ ruleId: "unknown-class", severity: "warning" as const, message, file: "frame-1.html", line: 1, column: 1 });
  designWorkspaceSnapshotCache.setData(workspaceId, { ...before, preparation: { ...before.preparation!, current: ["frame-0.html"] },
    lint: { ...before.lint, checkedFiles: before.frames.map(frame => frame.file), violations: [row("fixed by the agent")] } });
  producer.prepare.mockImplementation(async (_workspace: string, _directory: string, _revision: string, files: string[], lintFiles?: string[]) => ({
    catalogRevision: revision, errors: [], frames: before.frames.filter(frame => files.includes(frame.file)),
    ...(lintFiles ? { lint: { checkedFiles: lintFiles, violations: [] } } : {}) }));
  applyDesignFramesChange(workspaceId, { directoryId: "design_test", sequence: 1, frames: ["frame-1.html"], catalog: false, all: false });
  designFramePreparation.setDemand(token, { workspaceId, files: before.frames.map(frame => frame.file) });
  await vi.waitFor(() => expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data!.preparation!.current).toHaveLength(3));
  expect(producer.prepare).toHaveBeenCalledWith(workspaceId, "design_test", revision, ["frame-1.html", "frame-2.html"], ["frame-1.html"]);
  expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data!.lint.violations).toEqual([]);
});

it("lints a changed frame again whose change arrives just as the page comes to rest", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const before = prepared();
    designWorkspaceSnapshotCache.setData(workspaceId, { ...before, preparation: { ...before.preparation!, current: ["frame-0.html", "frame-2.html"] },
      lint: { ...before.lint, checkedFiles: before.frames.map(frame => frame.file) } });
    producer.prepare.mockImplementation(async (_workspace: string, _directory: string, _revision: string, files: string[], lintFiles?: string[]) => ({
      catalogRevision: revision, errors: [], frames: before.frames.filter(frame => files.includes(frame.file)),
      ...(lintFiles ? { lint: { checkedFiles: lintFiles, violations: [] } } : {}) }));
    designBackgroundWork.touch();
    designFramePreparation.setDemand(token, { workspaceId, files: before.frames.map(frame => frame.file) });
    expect(producer.prepare).not.toHaveBeenCalled();
    // At rest, but the timer that goes on with the preparation has not fired yet.
    vi.setSystemTime(Date.now() + 1000);
    applyDesignFramesChange(workspaceId, { directoryId: "design_test", sequence: 1, frames: ["frame-1.html"], catalog: false, all: false });
    await vi.waitFor(() => expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data!.preparation!.current).toHaveLength(3));
    expect(producer.prepare.mock.calls.map(call => call.slice(3))).toEqual([[["frame-1.html"], ["frame-1.html"]]]);
    expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data!.preparation!.relint).toEqual([]);
  } finally { vi.useRealTimers(); }
});

it("replaces a changed frame's source lint rows with those of its new preparation, keeping its runtime audit and other frames' rows", async () => {
  const before = prepared();
  const row = (file: string, ruleId: string, message: string) => ({ ruleId, severity: "warning" as const, message, file, line: 1, column: 1 });
  designWorkspaceSnapshotCache.setData(workspaceId, { ...before, lint: { ...before.lint, checkedFiles: ["frame-0.html", "frame-1.html"], violations: [
    row("frame-0.html", "unknown-class", "kept"), row("frame-1.html", "unknown-class", "stale"), row("frame-1.html", "contrast", "audit")] } });
  designFramePreparation.setDemand(token, { workspaceId, files: before.frames.map(frame => frame.file) });
  producer.prepare.mockImplementation(async (_workspace: string, _directory: string, _revision: string, files: string[], lintFiles?: string[]) => ({
    catalogRevision: revision, errors: [],
    frames: before.frames.filter(frame => files.includes(frame.file)).map(frame => ({ ...frame, sourceVersion: "c".repeat(24) })),
    ...(lintFiles ? { lint: { checkedFiles: lintFiles, violations: lintFiles.map(file => row(file, "unknown-token", "fresh")) } } : {}) }));
  applyDesignFramesChange(workspaceId, { directoryId: "design_test", sequence: 1, frames: ["frame-1.html"], catalog: false, all: false });
  await vi.waitFor(() => expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames[1]!.sourceVersion).toBe("c".repeat(24)));
  expect(producer.prepare).toHaveBeenCalledWith(workspaceId, "design_test", revision, ["frame-1.html"], ["frame-1.html"]);
  const lint = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data!.lint;
  expect(lint.violations.map(violation => `${violation.file} ${violation.ruleId} ${violation.message}`).sort()).toEqual([
    "frame-0.html unknown-class kept", "frame-1.html contrast audit", "frame-1.html unknown-token fresh"]);
  expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data!.preparation?.relint ?? []).toEqual([]);
});

it.each([
  { name: "findings", checked: true, violations: [{ ruleId: "unknown-token", severity: "warning" as const, message: "Unknown token", line: 1, column: 1 }] },
  { name: "no findings", checked: true, violations: [] },
  { name: "an unavailable lint report", checked: false, violations: [] },
])("lints only unchecked frames on their first preparation when there are $name", async ({ checked, violations }) => {
  const before = prepared();
  designWorkspaceSnapshotCache.setData(workspaceId, { ...before, frames: [], preparation: { ...before.preparation!, current: [] } });
  const file = before.frames[0]!.file;
  producer.prepare.mockImplementation(async (_workspace: string, _directory: string, _revision: string, files: string[], lintFiles?: string[]) => ({
    catalogRevision: revision, errors: [], frames: before.frames.filter(frame => files.includes(frame.file)),
    ...(checked && lintFiles ? { lint: { checkedFiles: lintFiles, violations: violations.map(violation => ({ ...violation, file: lintFiles[0]! })) } } : {}) }));
  designFramePreparation.setDemand(token, { workspaceId, files: [file] });
  await vi.waitFor(() => expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.preparation?.current).toEqual([file]));
  expect(producer.prepare).toHaveBeenCalledWith(workspaceId, "design_test", revision, [file], [file]);
  expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.lint).toMatchObject({
    checkedFiles: checked ? [file] : [],
    violations: violations.map(violation => ({ ...violation, file })),
  });
  expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.frames.map(frame => frame.file)).toEqual([file]);
});

it("lints demanded unchecked and relint frames but skips already checked frames", async () => {
  const before = prepared();
  const [unchecked, checked, checkedAndRelint] = before.frames.map(frame => frame.file);
  const demanded = [unchecked!, checked!, checkedAndRelint!];
  designWorkspaceSnapshotCache.setData(workspaceId, {
    ...before,
    frames: [],
    lint: { ...before.lint, checkedFiles: [checked!, checkedAndRelint!] },
    preparation: { ...before.preparation!, current: [], relint: [checkedAndRelint!] },
  });
  producer.prepare.mockImplementation(async (_workspace: string, _directory: string, _revision: string, files: string[], lintFiles?: string[]) => ({
    catalogRevision: revision, errors: [], frames: before.frames.filter(frame => files.includes(frame.file)),
    ...(lintFiles ? { lint: { checkedFiles: lintFiles, violations: [] } } : {}) }));
  designFramePreparation.setDemand(token, { workspaceId, files: demanded });
  await vi.waitFor(() => expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.preparation?.current).toEqual(expect.arrayContaining(demanded)));
  expect(producer.prepare).toHaveBeenCalledOnce();
  expect(producer.prepare).toHaveBeenCalledWith(workspaceId, "design_test", revision, demanded, [unchecked, checkedAndRelint]);
});

/** A scoped write acknowledgement: it prepares `file` again and lints nothing. */
function writeAck(before: DesignWorkspaceSnapshotWire, file: string, sourceVersion: string): DesignWorkspaceSnapshotWire {
  return { ...before, preparation: undefined, lint: { ...before.lint, checkedFiles: [], violations: [] },
    frames: before.frames.filter(frame => frame.file === file).map(frame => ({ ...frame, sourceVersion })),
    mutationCatalog: { revision, frames: before.frames.map((frame, order) => ({ id: frame.frameId!, pageId: "main", source: frame.file,
      title: frame.title, kind: "html" as const, x: frame.x, y: frame.y, width: frame.width, height: frame.height, z: frame.z, order,
      preparation: "unprepared" as const })) } };
}
const lintRow = (file: string, ruleId: string, message: string) => ({ ruleId, severity: "warning" as const, message, file, line: 1, column: 1 });
const lintRows = () => designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data!.lint.violations
  .map(violation => `${violation.file} ${violation.ruleId} ${violation.message}`).sort();

it("lints a written frame after its acknowledgement and keeps rows only for the source version the canvas still holds", async () => {
  const before = prepared();
  designWorkspaceSnapshotCache.setData(workspaceId, { ...before, lint: { ...before.lint, checkedFiles: ["frame-0.html", "frame-1.html"], violations: [
    lintRow("frame-0.html", "unknown-class", "kept"), lintRow("frame-1.html", "unknown-class", "stale"), lintRow("frame-1.html", "contrast", "audit")] } });
  producer.capabilities.add(DESIGN_FRAMES_LINT_CAPABILITY);
  const replies: Array<(versionLabel: string) => void> = [];
  producer.lint.mockImplementation((_workspace: string, _directory: string, frames: Array<{ file: string; sourceVersion: string }>) =>
    new Promise(resolve => replies.push(label => resolve({ frames, checkedFiles: frames.map(frame => frame.file),
      violations: frames.map(frame => lintRow(frame.file, "unknown-token", label)) }))));
  primeDesignWorkspaceSnapshot(workspaceId, writeAck(before, "frame-1.html", "c".repeat(24)));
  // The acknowledgement carries no rows: the written frame keeps its last ones meanwhile.
  expect(lintRows()).toEqual(["frame-0.html unknown-class kept", "frame-1.html contrast audit", "frame-1.html unknown-class stale"]);
  await vi.waitFor(() => expect(producer.lint).toHaveBeenCalledOnce());
  expect(producer.lint).toHaveBeenCalledWith(workspaceId, "design_test", [{ file: "frame-1.html", sourceVersion: "c".repeat(24) }]);
  // A second write lands before the first lint replies.
  primeDesignWorkspaceSnapshot(workspaceId, writeAck(before, "frame-1.html", "d".repeat(24)));
  replies[0]!("for c");
  await vi.waitFor(() => expect(producer.lint).toHaveBeenCalledTimes(2));
  expect(lintRows()).not.toContain("frame-1.html unknown-token for c");
  expect(producer.lint).toHaveBeenLastCalledWith(workspaceId, "design_test", [{ file: "frame-1.html", sourceVersion: "d".repeat(24) }]);
  replies[1]!("for d");
  await vi.waitFor(() => expect(lintRows()).toEqual(["frame-0.html unknown-class kept", "frame-1.html contrast audit", "frame-1.html unknown-token for d"]));
  expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data!.preparation?.lintPending ?? []).toEqual([]);
});

it("drops a written frame's lint reply when the directory changed meanwhile", async () => {
  const before = prepared();
  designWorkspaceSnapshotCache.setData(workspaceId, before);
  producer.capabilities.add(DESIGN_FRAMES_LINT_CAPABILITY);
  let reply!: () => void;
  producer.lint.mockImplementation((_workspace: string, _directory: string, frames: Array<{ file: string; sourceVersion: string }>) =>
    new Promise(resolve => { reply = () => resolve({ frames, checkedFiles: frames.map(frame => frame.file),
      violations: frames.map(frame => lintRow(frame.file, "unknown-token", "other directory")) }); }));
  primeDesignWorkspaceSnapshot(workspaceId, writeAck(before, "frame-1.html", "c".repeat(24)));
  await vi.waitFor(() => expect(producer.lint).toHaveBeenCalledOnce());
  const other = prepared();
  designWorkspaceSnapshotCache.setData(workspaceId, { ...other, directoryId: "design_other",
    frames: other.frames.map(frame => ({ ...frame, sourceVersion: "c".repeat(24) })) });
  reply();
  await new Promise(resolve => setTimeout(resolve, 50));
  expect(lintRows()).toEqual([]);
});

it("sends no lint request to an engine without design.frames.lint", async () => {
  const before = prepared();
  designWorkspaceSnapshotCache.setData(workspaceId, before);
  primeDesignWorkspaceSnapshot(workspaceId, writeAck(before, "frame-1.html", "c".repeat(24)));
  await new Promise(resolve => setTimeout(resolve, 400));
  expect(producer.lint).not.toHaveBeenCalled();
  expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data!.preparation?.lintPending).toBeUndefined();
});

it.each([
  ["a catalog change", { catalog: true, all: false, directoryId: "design_test" }],
  ["a whole-directory change", { catalog: false, all: true, directoryId: "design_test" }],
  ["another directory's change", { catalog: false, all: false, directoryId: "design_other" }],
])("re-reads the whole snapshot for %s", (_name, change) => {
  designWorkspaceSnapshotCache.setData(workspaceId, prepared());
  const before = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).invalidationVersion;
  applyDesignFramesChange(workspaceId, { sequence: 1, frames: ["frame-1.html"], ...change });
  expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).invalidationVersion).toBeGreaterThan(before);
});

it("relies on the engine's named changes instead of every Git refresh when it sends them", () => {
  designWorkspaceSnapshotCache.setData(workspaceId, prepared());
  applyDesignWorkspaceRefreshVersion(workspaceId, 1);
  const first = designWorkspaceSnapshotCache.peekSnapshot(workspaceId).invalidationVersion;
  producer.capabilities.add(DESIGN_FRAMES_CHANGES_CAPABILITY);
  applyDesignWorkspaceRefreshVersion(workspaceId, 2);
  expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).invalidationVersion).toBe(first);
  // Without the capability a refresh still revalidates, as before.
  producer.capabilities.clear();
  applyDesignWorkspaceRefreshVersion(workspaceId, 3);
  expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).invalidationVersion).toBeGreaterThan(first);
});

const named = (...frames: string[]) => applyDesignFramesChange(workspaceId, { directoryId: "design_test", sequence: 1, frames, catalog: false, all: false });

it.each([
  { name: "a named change arrives during its page read", answer: 0, act: (engine: Map<string, string>) => {
    engine.set("frame-1.html", "d".repeat(24));
    named("frame-1.html");
  } },
  { name: "a named change arrives while it prepares frames", answer: 1, act: (engine: Map<string, string>) => {
    engine.set("frame-1.html", "d".repeat(24));
    named("frame-1.html");
  } },
  { name: "a frame it prepared, not shown as current yet, changes again", answer: 2, act: (engine: Map<string, string>) => {
    engine.set("frame-0.html", "d".repeat(24));
    named("frame-0.html");
  } },
  ...["personal", "cloud://organization/workspace"].map(shown => ({ name: `an edit is answered in ${shown}`, shown, answer: 1, reads: 1, act: (engine: Map<string, string>) => {
    engine.set("frame-1.html", "d".repeat(24));
    primeDesignWorkspaceSnapshot(shown, writeAck(prepared(20), "frame-1.html", "d".repeat(24)));
  } })),
  ...["personal", "cloud://organization/workspace"].map(shown => ({ name: `a frame's audit settles in ${shown}`, shown, answer: 1, reads: 1, rows: 1, act: () => {
    void reconcileDesignWorkspaceRuntimeAudit({ workspaceId: shown, frame: "frame-1.html", sourceVersion: "b".repeat(24), warnings: [] });
  } })),
] as Array<{ name: string; shown?: string; answer: number; reads?: number; rows?: number; act(engine: Map<string, string>): void }>)(
  "shows everything a refresh was reading when $name", async ({ shown = workspaceId, answer, reads = 2, rows = 0, act }) => {
  const before = prepared(20);
  const files = before.frames.map(frame => frame.file);
  const engine = new Map(files.map(file => [file, "b".repeat(24)]));
  // The refresh answers with the page first, then with batches of frames.
  let answers = 0;
  const release: Array<() => void> = [];
  const answered = <T,>(value: T) => answers++ === answer
    ? new Promise<T>(resolve => { release.push(() => resolve(value)); }) : Promise.resolve(value);
  producer.navigation.mockImplementation(() => answered({ ...before, preparation: { ...before.preparation!, epoch: 3, current: [] } }));
  producer.prepare.mockImplementation((_workspace: string, _directory: string, _revision: string, asked: string[], lintFiles: string[] = []) =>
    answered({ catalogRevision: revision, errors: [], lint: { checkedFiles: lintFiles, violations: [] }, frames: before.frames.filter(frame => asked.includes(frame.file))
      .map(frame => ({ ...frame, sourceVersion: engine.get(frame.file)! })) }));
  producer.audit.mockResolvedValue({ sourceVersion: "b".repeat(24), violations: [lintRow("frame-1.html", "contrast", "audit")] });
  // The old styles left a warning that the new ones don't.
  designWorkspaceSnapshotCache.setData(shown, { ...before,
    lint: { ...before.lint, checkedFiles: files, violations: [lintRow("frame-3.html", "unknown-class", "old styles")] }, preparation: { ...before.preparation!, current: files.slice(1) } });
  // The mounted canvas reads again whenever its snapshot is said to be old.
  let version = 0;
  const stop = designWorkspaceSnapshotCache.subscribe(shown, () => {
    const { invalidationVersion } = designWorkspaceSnapshotCache.peekSnapshot(shown);
    if (invalidationVersion === version) return;
    version = invalidationVersion;
    queueMicrotask(() => void designWorkspaceSnapshotCache.load(shown, () => fetchDesignWorkspaceSnapshot(shown)));
  });
  try {
    // A style build or a lost connection: nobody names what changed.
    engine.set("frame-3.html", "c".repeat(24)).set("frame-18.html", "c".repeat(24));
    designWorkspaceSnapshotCache.invalidate(shown);
    designFramePreparation.setDemand(token, { workspaceId: shown, files });
    await vi.waitFor(() => expect(release).toHaveLength(1));
    act(engine);
    await new Promise(resolve => setTimeout(resolve));
    release[0]!();
    await vi.waitFor(() => {
      const { data, refreshing } = designWorkspaceSnapshotCache.peekSnapshot(shown);
      expect([refreshing, data!.preparation!.current.length]).toEqual([false, files.length]);
      expect(data!.frames.map(frame => [frame.file, frame.sourceVersion])).toEqual([...engine]);
      expect(data!.lint.violations).toHaveLength(rows);
    });
    // An audit waits for the read, an edit's answer ends it, a named change sends it back to its start.
    expect(producer.navigation).toHaveBeenCalledTimes(reads);
  } finally { stop(); }
});

it("prepares and lints the other frames at once when an edit is answered during a page read", async () => {
  const before = prepared(20);
  const files = before.frames.map(frame => frame.file);
  designWorkspaceSnapshotCache.setData(workspaceId, { ...before, lint: { ...before.lint, checkedFiles: files,
    violations: [lintRow("frame-3.html", "unknown-class", "shown"), lintRow("frame-19.html", "unknown-class", "out of view")] } });
  let endRead!: () => void;
  producer.navigation.mockImplementation(() => new Promise(resolve => { endRead = () => resolve(before); }));
  let endBatch!: () => void;
  const batch = new Promise<void>(resolve => { endBatch = resolve; });
  producer.prepare.mockImplementation(async (_workspace: string, _directory: string, _revision: string, asked: string[], lintFiles: string[] = []) => {
    await batch;
    return { catalogRevision: revision, errors: [], lint: { checkedFiles: lintFiles, violations: [] }, frames: before.frames.filter(frame => asked.includes(frame.file)) };
  });
  designFramePreparation.setDemand(token, { workspaceId, files: files.slice(0, 10) });
  designWorkspaceSnapshotCache.invalidate(workspaceId);
  const read = designWorkspaceSnapshotCache.load(workspaceId, () => fetchDesignWorkspaceSnapshot(workspaceId)).catch(() => {});
  await vi.waitFor(() => expect(producer.navigation).toHaveBeenCalledTimes(1));
  primeDesignWorkspaceSnapshot(workspaceId, writeAck(before, "frame-1.html", "d".repeat(24)));
  designFramePreparation.resume();
  const rows = () => designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data!.lint.violations.map(row => row.file);
  // A shown frame keeps its warning until it is linted again.
  expect(rows()).toEqual(["frame-3.html"]);
  endBatch();
  await vi.waitFor(() => expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data!.preparation!.current).toHaveLength(10));
  expect(rows()).toEqual([]);
  expect(producer.navigation).toHaveBeenCalledTimes(1);
  endRead();
  await read;
  expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data!.preparation!.current).toHaveLength(10);
});

it("still re-reads everything on opening when a frame changed after a refresh nobody was there for", async () => {
  designWorkspaceSnapshotCache.setData(workspaceId, prepared());
  designWorkspaceSnapshotCache.invalidate(workspaceId);
  named("frame-1.html");
  producer.navigation.mockResolvedValue(prepared());
  await designWorkspaceSnapshotCache.load(workspaceId, () => fetchDesignWorkspaceSnapshot(workspaceId), { maxAgeMs: 60_000 });
  expect(producer.navigation).toHaveBeenCalledOnce();
});
