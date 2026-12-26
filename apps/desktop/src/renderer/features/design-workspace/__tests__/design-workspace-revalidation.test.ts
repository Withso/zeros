import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { designPreparedFrameKey } from "@zeros/design-runtime/frame-confirm";
import { DESIGN_FRAMES_LINT_CAPABILITY } from "@zeros/protocol/design-catalog";
import type { DesignWorkspaceSnapshotWire } from "../../../platform/git";

const producer = vi.hoisted(() => ({ navigation: vi.fn(), prepare: vi.fn(), snapshot: vi.fn(), create: vi.fn(), confirm: vi.fn(), lint: vi.fn(),
  capabilities: new Set<string>() }));
vi.mock("../../../platform/git", async (original) => ({
  ...await original<typeof import("../../../platform/git")>(),
  designPrepareFrames: producer.prepare,
  designConfirmFrames: producer.confirm,
  designLintFrames: producer.lint,
  designSnapshot: producer.snapshot,
  designCreateFrame: producer.create,
}));
vi.mock("../../../platform/bridge/active-bridge", () => ({
  getActiveBridge: () => producer.capabilities.size
    ? { supportsEngineCapability: (capability: string) => producer.capabilities.has(capability) } : null,
  onActiveBridgeConnected: () => () => {},
}));
vi.mock("../state/design-workspace-preparation", async (original) => ({
  ...await original<typeof import("../state/design-workspace-preparation")>(),
  readDesignNavigation: producer.navigation,
}));

import { createDesignFrameAndRefresh, designFramePreparation, designWorkspaceSnapshotCache, fetchDesignWorkspaceSnapshot, resetDesignWorkspaceCacheForTests } from "../state/design-workspace-cache";
import { designFrameViews, isPreparedDesignFrame } from "../state/design-frame-view";
import { readDesignWorkspaceBootSnapshots } from "../state/design-workspace-boot-cache";

const token = {};
const revision = "a".repeat(64);
function confirmed(workspaceId: string, count = 2): DesignWorkspaceSnapshotWire {
  return { directoryId: "design_test", protocolCapability: null, tokens: [], tokenSourceVersion: "tokens", assets: [],
    lint: { workspacePath: `/fixture/${workspaceId}`, checkedFiles: [], violations: [], healedOids: 0 },
    frames: Array.from({ length: count }, (_, index) => ({ file: `frame-${index}.html`, frameId: `frame_${index}`, pageId: "main", title: `Frame ${index}`,
      kind: "frame", x: index * 100, y: 0, width: 100, height: 100, z: index, nodeCount: 1, modifiedAt: 1, sourceVersion: "b".repeat(24) })),
  };
}
function navigation(previous: DesignWorkspaceSnapshotWire): DesignWorkspaceSnapshotWire {
  return { ...previous, preparation: { revision, epoch: 2, current: [], errors: {},
    descriptions: previous.frames.map(({ sourceVersion: _source, nodeCount: _nodes, layerCount: _layers, modifiedAt: _modified, ...description }) => ({ ...description, preparation: "unprepared" as const })),
  } };
}
function reply(value: DesignWorkspaceSnapshotWire, files = value.frames.map(frame => frame.file)) {
  return { catalogRevision: revision, frames: value.frames.filter(frame => files.includes(frame.file)), errors: [] };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
function load(workspaceId: string) {
  return designWorkspaceSnapshotCache.load(workspaceId, () => fetchDesignWorkspaceSnapshot(workspaceId), { force: true });
}
beforeEach(() => {
  designFramePreparation.setDemand(token, null);
  resetDesignWorkspaceCacheForTests();
  vi.resetAllMocks();
  producer.capabilities.clear();
});
afterEach(() => { designFramePreparation.setDemand(token, null); vi.unstubAllGlobals(); });

function stubBootStorage(): void {
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
    clear: () => storage.clear(),
    key: (index: number) => [...storage.keys()][index] ?? null,
    get length() {
      return storage.size;
    },
  } satisfies Storage);
}

// A cloud checkout's frames are prepared by its VM's own Design engine, as Local's are.
it.each(["personal", "organization-local", "cloud://organization/workspace"])("keeps %s's confirmed panel source until demanded frames are revalidated", async workspaceId => {
  const before = confirmed(workspaceId);
  const next = { ...before, frames: before.frames.map(frame => ({ ...frame, sourceVersion: "c".repeat(24) })) };
  designWorkspaceSnapshotCache.setData(workspaceId, before);
  designFramePreparation.setDemand(token, { workspaceId, files: [before.frames[0]!.file] });
  producer.navigation.mockResolvedValue(navigation(before));
  const held = deferred<ReturnType<typeof reply> & { lint?: Pick<DesignWorkspaceSnapshotWire["lint"], "checkedFiles" | "violations"> }>();
  producer.prepare.mockReturnValue(held.promise);
  const published: Array<DesignWorkspaceSnapshotWire | undefined> = [];
  const unsubscribe = designWorkspaceSnapshotCache.subscribe(workspaceId, () => published.push(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data));
  const read = load(workspaceId);
  try {
    await vi.waitFor(() => expect(producer.prepare).toHaveBeenCalledOnce());
    expect(producer.prepare).toHaveBeenCalledWith(workspaceId, before.directoryId, revision, [before.frames[0]!.file], [before.frames[0]!.file]);
    expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId)).toMatchObject({ data: before, refreshing: true });
    expect(published.every(value => value === before)).toBe(true);
    const file = before.frames[0]!.file;
    held.resolve({ ...reply(next, [file]), lint: { checkedFiles: [file], violations: [
      { ruleId: "unknown-token", severity: "warning", message: "Fresh lint", file, line: 1, column: 1 },
    ] } });
    const after = await read;
    expect(after.preparation?.current).toEqual([before.frames[0]!.file]);
    expect(after.frames[0]!.sourceVersion).toBe("c".repeat(24));
    expect(after.lint).toMatchObject({ checkedFiles: [file], violations: [
      expect.objectContaining({ ruleId: "unknown-token", severity: "warning", message: "Fresh lint", file, line: 1, column: 1 }),
    ] });
    expect(designFrameViews(after).map(isPreparedDesignFrame)).toEqual([true, false]);
    expect(published.every(value => isPreparedDesignFrame(designFrameViews(value)[0]!))).toBe(true);
  } finally { held.resolve(reply(next)); await read; unsubscribe(); }
});

const confirmation = (confirmed: string[], lintInputs = "1".repeat(64)) => ({ confirmed, lintInputs });
/** A page whose demanded frames were all prepared and linted, one with a row. */
function settled(workspaceId: string, count = 40) {
  const before = confirmed(workspaceId, count);
  const row = { ruleId: "unknown-class", severity: "warning" as const, message: "Held", file: "frame-1.html", line: 1, column: 1 };
  const held = { ...navigation(before), lint: { ...before.lint, checkedFiles: before.frames.map(frame => frame.file), violations: [row] } };
  held.preparation!.current = before.frames.map(frame => frame.file);
  designWorkspaceSnapshotCache.setData(workspaceId, held);
  designFramePreparation.setDemand(token, { workspaceId, files: held.preparation!.current });
  producer.navigation.mockResolvedValue({ ...navigation(before), lint: before.lint });
  producer.prepare.mockImplementation(async (_workspace: string, _directory: string, _revision: string, files: string[], lintFiles: string[] = []) => ({
    ...reply({ ...before, frames: before.frames.map(frame => ({ ...frame, sourceVersion: "c".repeat(24) })) }, files),
    lint: { checkedFiles: lintFiles, violations: [] } }));
  return { before, held, row };
}

it.each(["personal", "organization-local", "cloud://organization/workspace"])("prepares again only the frames of %s that the engine doesn't confirm", async workspaceId => {
  // Every change outside Zeros prepared a cloud page's 200 visible frames
  // again, 13 requests one after another.
  const { before, held, row } = settled(workspaceId);
  const files = before.frames.map(frame => frame.file);
  producer.confirm.mockResolvedValue(confirmation(files.filter(file => file !== "frame-3.html")));
  const after = await load(workspaceId);
  expect(producer.confirm).toHaveBeenCalledOnce();
  expect(producer.confirm).toHaveBeenCalledWith(workspaceId, before.directoryId, revision,
    held.frames.map(frame => ({ file: frame.file, key: designPreparedFrameKey(frame) })));
  expect(producer.prepare).toHaveBeenCalledOnce();
  expect(producer.prepare).toHaveBeenCalledWith(workspaceId, before.directoryId, revision, ["frame-3.html"], ["frame-3.html"]);
  expect(after.frames.map(frame => frame.sourceVersion[0])).toEqual(files.map(file => file === "frame-3.html" ? "c" : "b"));
  expect(designFrameViews(after).every(isPreparedDesignFrame)).toBe(true);
  expect([...after.lint.checkedFiles].sort()).toEqual([...files].sort());
  expect(after.lint.violations).toEqual([row]);
});

it.each([
  ["other tokens", (next: DesignWorkspaceSnapshotWire) => { next.tokenSourceVersion = "changed"; }],
  ["another catalog", (next: DesignWorkspaceSnapshotWire) => { next.preparation!.revision = "d".repeat(64); }],
  ["other project styles", (next: DesignWorkspaceSnapshotWire) => { next.styleSources = [{ id: "app", revision: "2" }] as never; }],
])("prepares every demanded frame when the navigation reports %s", async (_what, change) => {
  const { before } = settled("personal");
  const next = navigation(before);
  change(next);
  producer.navigation.mockResolvedValue(next);
  producer.prepare.mockImplementation(async (_workspace: string, _directory: string, catalogRevision: string, files: string[]) => ({ ...reply(before, files), catalogRevision }));
  await load("personal");
  expect(producer.confirm).not.toHaveBeenCalled();
  expect(producer.prepare).toHaveBeenCalledTimes(3);
});

it("asks to confirm only frames it prepared, linted or not, and prepares a page one batch covers directly", async () => {
  const { held } = settled("personal");
  const [stale, unlinted, waiting] = ["frame-5.html", "frame-6.html", "frame-7.html"];
  designWorkspaceSnapshotCache.setData("personal", { ...held, lint: { ...held.lint, checkedFiles: held.lint.checkedFiles.filter(file => file !== unlinted) },
    preparation: { ...held.preparation!, current: held.preparation!.current.filter(file => file !== stale), lintPending: [waiting!] } });
  producer.confirm.mockImplementation(async (_workspace: string, _directory: string, _revision: string, frames: Array<{ file: string }>) => confirmation(frames.map(frame => frame.file)));
  const after = await load("personal");
  const asked = (producer.confirm.mock.calls[0]![3] as Array<{ file: string }>).map(frame => frame.file);
  expect(asked).toEqual(held.frames.map(frame => frame.file).filter(file => file !== stale));
  expect(producer.prepare).toHaveBeenCalledOnce();
  expect(producer.prepare).toHaveBeenCalledWith("personal", "design_test", revision, [stale], [stale]);
  expect(after.lint.checkedFiles).not.toContain(unlinted);

  producer.confirm.mockClear();
  producer.prepare.mockClear();
  settled("small", 16);
  await load("small");
  expect(producer.confirm).not.toHaveBeenCalled();
  expect(producer.prepare).toHaveBeenCalledOnce();
});

it.each([["cannot answer", null], ["fails", new Error("timed out")]])("prepares every demanded frame when an engine %s", async (_what, answer) => {
  settled("personal");
  if (answer) producer.confirm.mockRejectedValue(answer);
  else producer.confirm.mockResolvedValue(null);
  const after = await load("personal");
  expect(producer.prepare).toHaveBeenCalledTimes(3);
  expect(after.frames.every(frame => frame.sourceVersion === "c".repeat(24))).toBe(true);
});

it("confirms a page of more frames than one request names in several, and lets no retired visit adopt an answer", async () => {
  const { before } = settled("personal", 300);
  producer.confirm.mockImplementation(async (_workspace: string, _directory: string, _revision: string, frames: Array<{ file: string }>) => confirmation(frames.map(frame => frame.file)));
  await load("personal");
  expect(producer.confirm.mock.calls.map(call => (call[3] as unknown[]).length)).toEqual([256, 44]);
  expect(producer.prepare).not.toHaveBeenCalled();

  settled("personal");
  const answer = deferred<ReturnType<typeof confirmation>>();
  producer.confirm.mockReset().mockReturnValue(answer.promise);
  const read = load("personal");
  await vi.waitFor(() => expect(producer.confirm).toHaveBeenCalledOnce());
  // Another visit of the same page: its frames need their own source read.
  designFramePreparation.setDemand(token, null);
  designFramePreparation.setDemand(token, { workspaceId: "personal", files: before.frames.slice(0, 20).map(frame => frame.file) });
  answer.resolve(confirmation(before.frames.slice(0, 40).map(frame => frame.file)));
  await read;
  expect(producer.prepare.mock.calls.flatMap(call => call[3] as string[])).toHaveLength(20);
});

type LintAsk = Array<{ file: string; sourceVersion: string }>;
const lintReply = (frames: LintAsk, message: string, rows = ["frame-2.html"]) => ({ frames, checkedFiles: frames.map(frame => frame.file),
  violations: frames.filter(frame => rows.includes(frame.file)).map(({ file }) =>
    ({ ruleId: "unknown-token", severity: "warning" as const, message, file, line: 1, column: 1 })) });
const shownRows = (workspaceId: string) => designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data!.lint.violations.map(({ file, message }) => `${file} ${message}`);
const waitingForLint = (workspaceId: string) => designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data!.preparation!.lintPending ?? [];
function confirmsAll(workspaceId: string, count?: number) {
  const page = settled(workspaceId, count);
  producer.capabilities.add(DESIGN_FRAMES_LINT_CAPABILITY);
  producer.confirm.mockResolvedValue(confirmation(page.before.frames.map(frame => frame.file)));
  let epoch = 2;
  producer.navigation.mockImplementation(async () => {
    const next = navigation(page.before);
    return { ...next, preparation: { ...next.preparation!, epoch: ++epoch } };
  });
  return page;
}

it.each(["personal", "organization-local", "cloud://organization/workspace"])("lints the confirmed frames of %s again after showing them", async workspaceId => {
  // Another stylesheet's tokens, a legacy component beside a registered one and
  // a main's options change rows of frames that prepare exactly the same.
  const { before } = confirmsAll(workspaceId, 90);
  const lints: Array<() => void> = [];
  producer.lint.mockImplementation((_workspace: string, _directory: string, frames: LintAsk) =>
    new Promise(resolve => lints.push(() => resolve(lintReply(frames, "Fresh")))));
  const publications = vi.fn();
  await load(workspaceId);
  expect(producer.lint).not.toHaveBeenCalled();
  expect(shownRows(workspaceId)).toEqual(["frame-1.html Held"]);
  const unsubscribe = designWorkspaceSnapshotCache.subscribe(workspaceId, publications);
  for (let answered = 0; answered < 6; answered++) {
    await vi.waitFor(() => expect(lints).toHaveLength(answered + 1));
    expect(shownRows(workspaceId)).toEqual([answered < 4 ? "frame-1.html Held" : "frame-2.html Fresh"]);
    lints[answered]!();
  }
  await vi.waitFor(() => expect(waitingForLint(workspaceId)).toEqual([]));
  unsubscribe();
  expect(shownRows(workspaceId)).toEqual(["frame-2.html Fresh"]);
  expect(producer.lint.mock.calls.map(call => (call[2] as LintAsk).length)).toEqual([16, 16, 16, 16, 16, 10]);
  expect(producer.lint.mock.calls.flatMap(call => call[2] as LintAsk)).toEqual(before.frames.map(({ file, sourceVersion }) => ({ file, sourceVersion })));
  expect(publications).toHaveBeenCalledTimes(2);
});

it("lints confirmed frames only once while the files lint reads beside them stay the same", async () => {
  // An agent saving source files makes a cloud canvas read its page again each time.
  const { before } = confirmsAll("personal");
  producer.lint.mockImplementation(async (_workspace: string, _directory: string, frames: LintAsk) => lintReply(frames, "Fresh"));
  const files = before.frames.map(frame => frame.file);
  const settledLint = async () => {
    await load("personal");
    const waiting = waitingForLint("personal").length;
    await vi.waitFor(() => expect(waitingForLint("personal")).toEqual([]));
    return waiting;
  };
  expect(await settledLint()).toBe(40);
  expect(await settledLint()).toBe(0);
  expect(shownRows("personal")).toEqual(["frame-2.html Fresh"]);
  // A stylesheet, a component or a style source's status changed.
  producer.confirm.mockResolvedValue(confirmation(files, "2".repeat(64)));
  expect(await settledLint()).toBe(40);
  const page = await producer.navigation() as DesignWorkspaceSnapshotWire;
  producer.navigation.mockImplementation(async () => ({ ...page, styleSourceErrors: ["app.css has an error"], preparation: { ...page.preparation!, epoch: 50 } }));
  expect(await settledLint()).toBe(40);
  // Only frames the engine could not lint are asked about again.
  producer.confirm.mockResolvedValue(confirmation(files, "3".repeat(64)));
  producer.navigation.mockImplementation(async () => ({ ...page, styleSourceErrors: ["app.css has an error"], preparation: { ...page.preparation!, epoch: 51 } }));
  producer.lint.mockResolvedValueOnce(null);
  expect(await settledLint()).toBe(40);
  producer.navigation.mockImplementation(async () => ({ ...page, styleSourceErrors: ["app.css has an error"], preparation: { ...page.preparation!, epoch: 52 } }));
  expect(await settledLint()).toBe(16);
});

it("asks once more, later, for the lint of a request that failed", async () => {
  confirmsAll("personal");
  const later = vi.spyOn(globalThis, "setTimeout");
  const retries = () => later.mock.calls.filter(([, ms]) => ms === 5_000).map(([run]) => run as () => void);
  producer.lint.mockImplementation(async (_workspace: string, _directory: string, frames: LintAsk) => {
    if (frames.some(frame => frame.file === "frame-20.html")) throw new Error("timed out");
    return lintReply(frames, "Fresh", ["frame-2.html", "frame-39.html"]);
  });
  await load("personal");
  await vi.waitFor(() => expect(retries()).toHaveLength(1));
  // The first request's rows are shown, the rest waits.
  await vi.waitFor(() => expect(shownRows("personal")).toEqual(["frame-2.html Fresh"]));
  expect(waitingForLint("personal")).toHaveLength(24);
  expect(producer.lint).toHaveBeenCalledTimes(2);
  retries()[0]!();
  await vi.waitFor(() => expect(waitingForLint("personal")).toEqual([]));
  expect(shownRows("personal")).toEqual(["frame-2.html Fresh", "frame-39.html Fresh"]);
  expect(producer.lint).toHaveBeenCalledTimes(4);
  expect(retries()).toHaveLength(1);
  later.mockRestore();
});

it("lints every confirmed frame when the files lint reads moved between two requests", async () => {
  const { before } = settled("personal", 300);
  let moved = "1".repeat(64);
  producer.confirm.mockImplementation(async (_workspace: string, _directory: string, _revision: string, frames: Array<{ file: string }>) =>
    confirmation(frames.map(frame => frame.file), frames.length === 256 ? "1".repeat(64) : moved));
  producer.capabilities.add(DESIGN_FRAMES_LINT_CAPABILITY);
  producer.lint.mockImplementation(async (_workspace: string, _directory: string, frames: LintAsk) => lintReply(frames, "Fresh"));
  await load("personal");
  await vi.waitFor(() => expect(waitingForLint("personal")).toEqual([]));
  expect((await load("personal")).preparation!.lintPending).toBeUndefined();
  moved = "2".repeat(64);
  const after = await load("personal");
  expect(after.preparation!.lintPending).toHaveLength(before.frames.length);
  expect(after.preparation!.lintInputs).toBeUndefined();
});

it("drops lint rows a newer read overtook, without ending that read", async () => {
  confirmsAll("personal");
  const old = deferred<void>();
  producer.lint.mockImplementationOnce(async (_workspace: string, _directory: string, frames: LintAsk) => {
    await old.promise;
    return lintReply(frames, "Old");
  }).mockImplementation(async (_workspace: string, _directory: string, frames: LintAsk) => lintReply(frames, "New"));
  await load("personal");
  await vi.waitFor(() => expect(producer.lint).toHaveBeenCalledOnce());
  const slow = deferred<ReturnType<typeof confirmation>>();
  producer.confirm.mockReturnValue(slow.promise);
  const read = load("personal");
  await vi.waitFor(() => expect(producer.confirm).toHaveBeenCalledTimes(2));
  old.resolve();
  await vi.waitFor(() => expect(producer.lint).toHaveBeenCalledTimes(3));
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(designWorkspaceSnapshotCache.peekSnapshot("personal").refreshing).toBe(true);
  expect(shownRows("personal")).toEqual(["frame-1.html Held"]);
  slow.resolve(confirmation(["frame-0.html", "frame-1.html", "frame-2.html"], "2".repeat(64)));
  const after = await read;
  expect(designWorkspaceSnapshotCache.peekSnapshot("personal").data).toBe(after);
  expect(waitingForLint("personal")).toEqual(["frame-0.html", "frame-1.html", "frame-2.html"]);
  await vi.waitFor(() => expect(waitingForLint("personal")).toEqual([]));
  expect(shownRows("personal")).toEqual(["frame-2.html New"]);
});

it("drops lint rows asked for before a read that has finished meanwhile", async () => {
  confirmsAll("personal", 20);
  const old = deferred<void>();
  producer.lint.mockImplementationOnce(async (_workspace: string, _directory: string, frames: LintAsk) => {
    await old.promise;
    return lintReply(frames, "Old");
  }).mockImplementation(async (_workspace: string, _directory: string, frames: LintAsk) => lintReply(frames, "New"));
  await load("personal");
  await vi.waitFor(() => expect(producer.lint).toHaveBeenCalledOnce());
  await load("personal");
  const seen = new Set<string>();
  const unsubscribe = designWorkspaceSnapshotCache.subscribe("personal", () => seen.add(shownRows("personal").join()));
  old.resolve();
  await vi.waitFor(() => expect(waitingForLint("personal")).toEqual([]));
  unsubscribe();
  expect([...seen]).toEqual(["frame-2.html New"]);
});

it("still lints waiting frames after a read that failed, and settles one the engine cannot lint", async () => {
  const { held } = confirmsAll("personal");
  designWorkspaceSnapshotCache.setData("personal", { ...held, preparation: { ...held.preparation!, lintPending: ["frame-1.html", "frame-2.html"] } });
  producer.navigation.mockRejectedValue(new Error("Design directory changed."));
  producer.lint.mockResolvedValue(null);
  await expect(load("personal")).rejects.toThrow("Design directory changed.");
  await vi.waitFor(() => expect(waitingForLint("personal")).toEqual([]));
  expect(producer.lint).toHaveBeenCalledOnce();
  expect(shownRows("personal")).toEqual(["frame-1.html Held"]);
});

it("stops waiting for the lint of frames without a source version", async () => {
  const { held } = confirmsAll("personal");
  designWorkspaceSnapshotCache.setData("personal", { ...held, frames: held.frames.map(frame => frame.file === "frame-1.html" ? { ...frame, sourceVersion: "" } : frame),
    preparation: { ...held.preparation!, lintPending: ["frame-1.html"] } });
  producer.navigation.mockRejectedValue(new Error("Design directory changed."));
  await expect(load("personal")).rejects.toThrow("Design directory changed.");
  await vi.waitFor(() => expect(waitingForLint("personal")).toEqual([]));
  expect(producer.lint).not.toHaveBeenCalled();
});

it("keeps first-open navigation lazy and never prepares an inactive destination", async () => {
  for (const workspaceId of ["cold", "inactive"]) {
    const before = confirmed(workspaceId);
    if (workspaceId !== "cold") designWorkspaceSnapshotCache.setData(workspaceId, before);
    if (workspaceId !== "inactive") designFramePreparation.setDemand(token, { workspaceId, files: [before.frames[0]!.file] });
    const next = navigation(before);
    if (workspaceId === "cold") next.frames = [];
    producer.navigation.mockResolvedValue(next);
    await load(workspaceId);
    designFramePreparation.setDemand(token, null);
  }
  expect(producer.prepare).not.toHaveBeenCalled();
});

it("mirrors prepared geometry after its exact snapshot is admitted by preparation", async () => {
  stubBootStorage();
  const workspaceId = "organization-local";
  const source = confirmed(workspaceId, 1);
  source.pages = [{ id: "main", title: "Main", folder: "", frameFiles: ["frame-0.html"] }];
  const lazy = navigation(source);
  designWorkspaceSnapshotCache.setData(workspaceId, lazy);
  producer.prepare.mockResolvedValue(reply(source));
  designFramePreparation.setDemand(token, { workspaceId, files: ["frame-0.html"] });

  await vi.waitFor(() => expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data?.preparation?.current).toEqual(["frame-0.html"]));

  const mirrored = readDesignWorkspaceBootSnapshots().get(workspaceId);
  expect(mirrored?.pages?.[0]?.frameFiles).toEqual(["frame-0.html"]);
  expect(mirrored?.frames).toMatchObject([{ file: "frame-0.html", sourceVersion: source.frames[0]?.sourceVersion }]);
  expect(mirrored?.preparation).toBeUndefined();
});

it("does not replace a newer mutation or another owner with a held warm preparation", async () => {
  const workspaceId = "personal";
  const before = confirmed(workspaceId);
  designWorkspaceSnapshotCache.setData(workspaceId, before);
  designFramePreparation.setDemand(token, { workspaceId, files: [before.frames[0]!.file] });
  producer.navigation.mockResolvedValue(navigation(before));
  const held = deferred<ReturnType<typeof reply> & { lint?: { checkedFiles: string[]; violations: DesignWorkspaceSnapshotWire["lint"]["violations"] } }>();
  producer.prepare.mockReturnValue(held.promise);
  const read = load(workspaceId);
  try {
    await vi.waitFor(() => expect(producer.prepare).toHaveBeenCalledOnce());
    const newer = { ...before, frames: before.frames.map(frame => ({ ...frame, sourceVersion: "d".repeat(24) })) };
    designWorkspaceSnapshotCache.setData(workspaceId, newer);
    designFramePreparation.setDemand(token, { workspaceId: "organization-local", files: [before.frames[0]!.file] });
    const file = before.frames[0]!.file;
    held.resolve({ ...reply(before, [file]), lint: { checkedFiles: [file], violations: [
      { ruleId: "unknown-token", severity: "warning", message: "Stale lint", file, line: 1, column: 1 },
    ] } });
    await read;
    expect(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data).toBe(newer);
    expect(designWorkspaceSnapshotCache.peekSnapshot("organization-local").data).toBeUndefined();
  } finally { held.resolve(reply(before)); await read; }
});

it("validates all demanded frames in bounded batches before one warm publication", async () => {
  const workspaceId = "organization-local";
  const before = confirmed(workspaceId, 35);
  designWorkspaceSnapshotCache.setData(workspaceId, before);
  designFramePreparation.setDemand(token, { workspaceId, files: before.frames.map(frame => frame.file) });
  producer.navigation.mockResolvedValue(navigation(before));
  producer.prepare.mockImplementation(async (_workspace: string, _directory: string, _revision: string, files: string[]) => reply(before, files));
  const visible: number[] = [];
  const unsubscribe = designWorkspaceSnapshotCache.subscribe(workspaceId, () => visible.push(designFrameViews(designWorkspaceSnapshotCache.peekSnapshot(workspaceId).data).filter(isPreparedDesignFrame).length));
  try {
    const after = await load(workspaceId);
    expect(producer.prepare.mock.calls.map(call => call[3].length)).toEqual([16, 16, 3]);
    expect(after.preparation?.current).toHaveLength(35);
    expect(visible.every(count => count === 35)).toBe(true);
  } finally { unsubscribe(); }
});

it.each(["hidden", "organization-local"])("revalidates a returning activation after a held reply crossed %s", async destination => {
  const before = confirmed("personal");
  designWorkspaceSnapshotCache.setData("personal", before);
  designFramePreparation.setDemand(token, { workspaceId: "personal", files: ["frame-0.html"] });
  producer.navigation.mockResolvedValue(navigation(before));
  const held = deferred<ReturnType<typeof reply>>();
  producer.prepare.mockReturnValueOnce(held.promise).mockResolvedValue(reply(before, ["frame-0.html"]));
  const read = load("personal");
  await vi.waitFor(() => expect(producer.prepare).toHaveBeenCalledOnce());
  designFramePreparation.setDemand(token, destination === "hidden" ? null : { workspaceId: destination, files: ["frame-0.html"] });
  designFramePreparation.setDemand(token, { workspaceId: "personal", files: ["frame-0.html"] });
  held.resolve(reply({ ...before, frames: before.frames.map(frame => ({ ...frame, sourceVersion: "e".repeat(24) })) }, ["frame-0.html"]));
  const after = await read;
  expect(producer.prepare).toHaveBeenCalledTimes(2);
  expect(after.frames[0]!.sourceVersion).toBe(before.frames[0]!.sourceVersion);
  expect(after.preparation?.current).toEqual(["frame-0.html"]);
});

it("does not start another batch when a revalidating surface becomes hidden", async () => {
  const before = confirmed("personal", 35);
  designWorkspaceSnapshotCache.setData("personal", before);
  designFramePreparation.setDemand(token, { workspaceId: "personal", files: before.frames.map(frame => frame.file) });
  producer.navigation.mockResolvedValue(navigation(before));
  const held = deferred<ReturnType<typeof reply>>();
  producer.prepare.mockReturnValueOnce(held.promise);
  const read = load("personal");
  await vi.waitFor(() => expect(producer.prepare).toHaveBeenCalledOnce());
  designFramePreparation.setDemand(token, null);
  held.resolve(reply(before, before.frames.slice(0, 16).map(frame => frame.file)));
  const after = await read;
  expect(producer.prepare).toHaveBeenCalledOnce();
  expect(after.preparation?.current).toEqual([]);
});

it("retains the confirmed aggregate when editing starts during warm preparation", async () => {
  const before = confirmed("personal");
  designWorkspaceSnapshotCache.setData("personal", before);
  designFramePreparation.setDemand(token, { workspaceId: "personal", files: ["frame-0.html"] });
  producer.navigation.mockResolvedValue(navigation(before));
  const held = deferred<ReturnType<typeof reply>>();
  const mutation = deferred<{ snapshot: DesignWorkspaceSnapshotWire; frame: DesignWorkspaceSnapshotWire["frames"][number] }>();
  producer.prepare.mockReturnValueOnce(held.promise);
  producer.create.mockReturnValueOnce(mutation.promise);
  const read = load("personal");
  await vi.waitFor(() => expect(producer.prepare).toHaveBeenCalledOnce());
  const edit = createDesignFrameAndRefresh("personal");
  held.resolve(reply(before, ["frame-0.html"]));
  try {
    await read;
    expect(designWorkspaceSnapshotCache.peekSnapshot("personal").data).toBe(before);
  } finally {
    mutation.resolve({ snapshot: before, frame: before.frames[0]! });
    await edit;
  }
});

it.each(["hidden", "organization-local"])("discards a failed preparation from the visit retired through %s", async destination => {
  const before = confirmed("personal");
  designWorkspaceSnapshotCache.setData("personal", before);
  designFramePreparation.setDemand(token, { workspaceId: "personal", files: ["frame-0.html"] });
  producer.navigation.mockResolvedValue(navigation(before));
  const held = deferred<ReturnType<typeof reply>>();
  producer.prepare.mockReturnValueOnce(held.promise).mockResolvedValue(reply(before, ["frame-0.html"]));
  const read = load("personal");
  await vi.waitFor(() => expect(producer.prepare).toHaveBeenCalledOnce());
  designFramePreparation.setDemand(token, destination === "hidden" ? null : { workspaceId: destination, files: ["frame-0.html"] });
  designFramePreparation.setDemand(token, { workspaceId: "personal", files: ["frame-0.html"] });
  held.reject(new Error("Retired source read failed"));
  await expect(read).resolves.toMatchObject({ preparation: { current: ["frame-0.html"] } });
  expect(producer.prepare).toHaveBeenCalledTimes(2);
  expect(designWorkspaceSnapshotCache.peekSnapshot("personal").error).toBeNull();
});

it("keeps an edit's confirmed presentation when the superseded preparation fails", async () => {
  const before = confirmed("personal");
  designWorkspaceSnapshotCache.setData("personal", before);
  designFramePreparation.setDemand(token, { workspaceId: "personal", files: ["frame-0.html"] });
  producer.navigation.mockResolvedValue(navigation(before));
  const held = deferred<ReturnType<typeof reply>>();
  const mutation = deferred<{ snapshot: DesignWorkspaceSnapshotWire; frame: DesignWorkspaceSnapshotWire["frames"][number] }>();
  producer.prepare.mockReturnValueOnce(held.promise);
  producer.create.mockReturnValueOnce(mutation.promise);
  const read = load("personal");
  await vi.waitFor(() => expect(producer.prepare).toHaveBeenCalledOnce());
  const edit = createDesignFrameAndRefresh("personal");
  held.reject(new Error("Source was replaced by the pending edit"));
  try {
    await expect(read).resolves.toBe(before);
    expect(designWorkspaceSnapshotCache.peekSnapshot("personal").error).toBeNull();
    expect(producer.prepare).toHaveBeenCalledOnce();
  } finally {
    mutation.resolve({ snapshot: before, frame: before.frames[0]! });
    await edit;
  }
});

it("keeps active preparation failures visible without clearing the confirmed aggregate or retrying", async () => {
  const before = confirmed("personal");
  designWorkspaceSnapshotCache.setData("personal", before);
  designFramePreparation.setDemand(token, { workspaceId: "personal", files: ["frame-0.html"] });
  producer.navigation.mockResolvedValue(navigation(before));
  producer.prepare.mockRejectedValue(new Error("Current source is unavailable"));
  await expect(load("personal")).rejects.toThrow("Current source is unavailable");
  expect(designWorkspaceSnapshotCache.peekSnapshot("personal")).toMatchObject({ data: before, refreshing: false });
  designFramePreparation.resume();
  expect(producer.prepare).toHaveBeenCalledOnce();
});

it("takes the latest frame demand within a visit without publishing a partial warm result", async () => {
  const before = confirmed("personal");
  designWorkspaceSnapshotCache.setData("personal", before);
  designFramePreparation.setDemand(token, { workspaceId: "personal", files: ["frame-0.html"] });
  producer.navigation.mockResolvedValue(navigation(before));
  const held = deferred<ReturnType<typeof reply>>();
  producer.prepare.mockReturnValueOnce(held.promise).mockResolvedValue(reply(before, ["frame-1.html"]));
  const read = load("personal");
  await vi.waitFor(() => expect(producer.prepare).toHaveBeenCalledOnce());
  designFramePreparation.setDemand(token, { workspaceId: "personal", files: ["frame-1.html"] });
  expect(designWorkspaceSnapshotCache.peekSnapshot("personal").data).toBe(before);
  held.resolve(reply(before, ["frame-0.html"]));
  const after = await read;
  expect(producer.prepare.mock.calls.map(call => call[3])).toEqual([["frame-0.html"], ["frame-1.html"]]);
  expect(after.preparation?.current).toEqual(["frame-1.html"]);
});

it("does not start a warm batch queued behind cold preparation after its surface hides", async () => {
  const before = navigation(confirmed("personal"));
  designWorkspaceSnapshotCache.setData("personal", before);
  const held = deferred<ReturnType<typeof reply>>();
  producer.prepare.mockReturnValueOnce(held.promise);
  designFramePreparation.setDemand(token, { workspaceId: "personal", files: ["frame-0.html"] });
  producer.navigation.mockResolvedValue({ ...before, preparation: { ...before.preparation!, epoch: 3 } });
  const read = load("personal");
  await vi.waitFor(() => expect(producer.navigation).toHaveBeenCalledOnce());
  designFramePreparation.setDemand(token, null);
  held.resolve(reply(before, ["frame-0.html"]));
  const after = await read;
  expect(after.preparation?.current).toEqual([]);
  expect(producer.prepare).toHaveBeenCalledOnce();
});

it("does not error the new selection when preparation of the no-longer-demanded frame fails", async () => {
  const before = confirmed("personal");
  designWorkspaceSnapshotCache.setData("personal", before);
  designFramePreparation.setDemand(token, { workspaceId: "personal", files: ["frame-0.html"] });
  producer.navigation.mockResolvedValue(navigation(before));
  const held = deferred<ReturnType<typeof reply>>();
  producer.prepare.mockReturnValueOnce(held.promise).mockResolvedValue(reply(before, ["frame-1.html"]));
  const read = load("personal");
  await vi.waitFor(() => expect(producer.prepare).toHaveBeenCalledOnce());
  designFramePreparation.setDemand(token, { workspaceId: "personal", files: ["frame-1.html"] });
  held.reject(new Error("Previous selection's source is unavailable"));
  await expect(read).resolves.toMatchObject({ preparation: { current: ["frame-1.html"] } });
  expect(producer.prepare).toHaveBeenCalledTimes(2);
  expect(designWorkspaceSnapshotCache.peekSnapshot("personal").error).toBeNull();
});

it.each(["invalidate", "forget"] as const)("rejects held source preparation after cache %s and starts no follow-up batch", async action => {
  const before = confirmed("personal", 35);
  designWorkspaceSnapshotCache.setData("personal", before);
  designFramePreparation.setDemand(token, { workspaceId: "personal", files: before.frames.map(frame => frame.file) });
  producer.navigation.mockResolvedValue(navigation(before));
  const held = deferred<ReturnType<typeof reply>>();
  producer.prepare.mockReturnValueOnce(held.promise);
  const read = load("personal");
  await vi.waitFor(() => expect(producer.prepare).toHaveBeenCalledOnce());
  designWorkspaceSnapshotCache[action]("personal");
  held.resolve(reply(before, before.frames.slice(0, 16).map(frame => frame.file)));
  await read;
  expect(designWorkspaceSnapshotCache.peekSnapshot("personal").data).toBe(action === "forget" ? undefined : before);
  expect(producer.prepare).toHaveBeenCalledOnce();
});

it("caps warm source validation at 256 frames without widening the serial batch limit", async () => {
  const before = confirmed("organization-local", 300);
  designWorkspaceSnapshotCache.setData("organization-local", before);
  designFramePreparation.setDemand(token, { workspaceId: "organization-local", files: before.frames.map(frame => frame.file) });
  producer.navigation.mockResolvedValue(navigation(before));
  producer.prepare.mockImplementation(async (_workspace: string, _directory: string, _revision: string, files: string[]) => reply(before, files));
  const after = await load("organization-local");
  expect(after.preparation?.current).toHaveLength(256);
  expect(producer.prepare.mock.calls.map(call => call[3].length)).toEqual(Array.from({ length: 16 }, () => 16));
});
