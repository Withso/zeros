import { expect, it, vi } from "vitest";
import type { DesignWorkspaceSnapshotWire, DesignCanvasFrameWire } from "../../../platform/bridge/design-bridge";
import { DesignFramePreparation, projectDesignMutationSnapshot } from "../state/design-workspace-preparation";
import { designFrameViews, isPreparedDesignFrame, preparedDesignSnapshot } from "../state/design-frame-view";

function frame(file: string): DesignCanvasFrameWire {
  return { file, frameId: file.replace(".html", ""), pageId: "page", title: file, kind: "frame", x: 0, y: 0, width: 100, height: 100, z: 0,
    nodeCount: 1, modifiedAt: 0, sourceVersion: "a".repeat(24) };
}
function snapshot(epoch = 1, count = 3): DesignWorkspaceSnapshotWire {
  const frames = Array.from({ length: count }, (_, i) => frame(`f${i}.html`));
  return { directoryId: "design_test", protocolCapability: null, frames: [], tokens: [], tokenSourceVersion: "tokens", assets: [],
    lint: { workspacePath: "/fixture", checkedFiles: [], violations: [], healedOids: 0 },
    preparation: { revision: "a".repeat(64), epoch, current: [], errors: {}, descriptions: frames.map(({ sourceVersion: _source, nodeCount: _nodes, layerCount: _layers, modifiedAt: _modified, ...metadata }) => ({ ...metadata, preparation: "unprepared" })) },
  };
}
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: Error) => void; const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; }
const reply = (files: readonly string[]) => ({ catalogRevision: "a".repeat(64), frames: files.map(frame), errors: [] });

it("retains exact-owner covers after a scoped mutation without promoting unchecked source", () => {
  const previous = { ...snapshot(), frames: [frame("f0.html"), frame("f1.html"), frame("removed.html")] };
  const edited = { ...frame("f0.html"), sourceVersion: "b".repeat(24) };
  const next = { ...snapshot(), preparation: undefined, frames: [edited], mutationCatalog: { revision: "b".repeat(64),
    frames: [edited, frame("f1.html")].map((frame, order) => ({ ...frame, id: frame.frameId!, pageId: frame.pageId!, source: frame.file,
      kind: "html" as const, order, preparation: "unprepared" as const })) } };
  const projected = projectDesignMutationSnapshot(previous, next);
  expect(projected.frames).toEqual([edited, previous.frames[1]]);
  expect(preparedDesignSnapshot(projected)!.frames).toEqual([edited]);
  expect(designFrameViews(projected)[1]).toHaveProperty("previous", previous.frames[1]);
  expect(projectDesignMutationSnapshot({ ...previous, directoryId: "design_other" }, next).frames).toEqual([edited]);
  expect(projectDesignMutationSnapshot(previous, next).preparation!.epoch).not.toBe(projected.preparation!.epoch);
});

it("shows the notes of a reply that read no frame and keeps every frame on screen", () => {
  const files = ["f0.html", "f1.html"].map(frame);
  const previous = { ...snapshot(), frames: files };
  const items = [{ id: "n1", kind: "note" as const, x: 0, y: 0, width: 200, height: 80, text: "Later" }];
  const page = { id: "page", title: "Checkout", folder: "", frameFiles: files.map(({ file }) => file), frameIds: files.map(({ frameId }) => frameId!), items };
  const projected = projectDesignMutationSnapshot(previous, { ...snapshot(), preparation: undefined, pages: [page],
    mutationCatalog: { revision: "b".repeat(64), frames: files.map((frame, order) => ({ ...frame, id: frame.frameId!, pageId: frame.pageId!, source: frame.file,
      kind: "html" as const, order, preparation: "unprepared" as const })) } });
  expect(projected.pages).toEqual([page]);
  expect(projected.frames).toEqual(files);
  expect(projected.frames[0]).toBe(files[0]);
  expect(designFrameViews(projected).map((view) => "previous" in view && view.previous)).toEqual(files);
});

it("keeps other frames' confirmed lint across a scoped mutation", () => {
  const violation = (file: string) => ({ ruleId: "local-refs-only", severity: "error" as const, message: "Outside reference.", file, line: 1, column: 1 });
  const previous = { ...snapshot(), frames: [frame("f0.html"), frame("f1.html")],
    lint: { workspacePath: "/fixture", checkedFiles: ["f1.html", "f2.html"], violations: [violation("f1.html"), violation("f2.html"), violation("tokens.css")], healedOids: 0 } };
  const edited = { ...frame("f0.html"), sourceVersion: "b".repeat(24) };
  const next = { ...snapshot(), preparation: undefined, frames: [edited], mutationCatalog: { revision: "b".repeat(64),
    frames: [edited, frame("f1.html")].map((frame, order) => ({ ...frame, id: frame.frameId!, pageId: frame.pageId!, source: frame.file,
      kind: "html" as const, order, preparation: "unprepared" as const })) } };
  const projected = projectDesignMutationSnapshot(previous, next);
  // f2.html left the catalog; f1.html and the shared stylesheet keep their rows.
  expect(projected.lint.violations.map((row) => row.file)).toEqual(["f1.html", "tokens.css"]);
  expect(projected.lint.checkedFiles).toEqual(["f1.html"]);
  expect(projectDesignMutationSnapshot({ ...previous, directoryId: "design_other" }, next).lint.violations).toEqual([]);
});

it("remembers the frames already linted across a scoped mutation with no rows to keep", async () => {
  const previous = { ...snapshot(), frames: [frame("f0.html"), frame("f1.html"), frame("f2.html")],
    lint: { workspacePath: "/fixture", checkedFiles: ["f1.html", "f2.html"], violations: [], healedOids: 0 } };
  const edited = { ...frame("f0.html"), sourceVersion: "b".repeat(24) };
  const next = { ...snapshot(), preparation: undefined, frames: [edited], mutationCatalog: { revision: "a".repeat(64),
    frames: [edited, frame("f1.html"), frame("f2.html")].map((frame, order) => ({ ...frame, id: frame.frameId!, pageId: frame.pageId!, source: frame.file,
      kind: "html" as const, order, preparation: "unprepared" as const })) } };
  let current = projectDesignMutationSnapshot(previous, next);
  expect(current.lint.checkedFiles).toEqual(["f1.html", "f2.html"]);
  // The next preparation of those frames asks for no lint, so a control
  // change does not re-lint the page's other frames.
  const prepare = vi.fn(async (_workspace: string, _directory: string, _revision: string, files: readonly string[], _lintFiles?: readonly string[]) => reply(files));
  const coordinator = new DesignFramePreparation({ snapshot: () => current, publish: (_, value) => { current = value; }, canPrepare: () => true, prepare });
  coordinator.setDemand({}, { workspaceId: "local", files: ["f1.html", "f2.html"] });
  await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
  expect(prepare.mock.calls[0]!.length).toBe(4);
});

it("does not fabricate a prepared generation from metadata or a previous matching hash", () => {
  const value = snapshot(); value.frames = [frame("f0.html")];
  const views = designFrameViews(value);
  expect(views).toBe(designFrameViews(value));
  expect(isPreparedDesignFrame(views[0]!)).toBe(false);
  expect(views[0]!.sourceVersion).toBeUndefined();
  expect(views[0]).toHaveProperty("previous", value.frames[0]);
  expect(preparedDesignSnapshot(value)!.frames).toEqual([]);
  expect(preparedDesignSnapshot(value)).toBe(preparedDesignSnapshot(value));
  expect(designFrameViews({ ...value, preparation: { ...value.preparation!, current: ["f0.html"] } })[0]).toBe(value.frames[0]);
});

it("prepares only view demand, one bounded batch, while distant descriptors stay metadata", async () => {
  let current = snapshot(1, 256);
  const held = deferred<ReturnType<typeof reply>>();
  const prepare = vi.fn(() => held.promise);
  const coordinator = new DesignFramePreparation({ snapshot: () => current, publish: (_, value) => { current = value; }, canPrepare: () => true, prepare });
  const token = {};
  coordinator.setDemand(token, { workspaceId: "personal", files: ["f0.html", "f1.html"] });
  coordinator.setDemand(token, { workspaceId: "personal", files: ["f0.html", "f1.html"] });
  expect(prepare).toHaveBeenCalledTimes(1);
  expect(prepare.mock.calls[0]).toEqual(["personal", "design_test", "a".repeat(64), ["f0.html", "f1.html"], ["f0.html", "f1.html"]]);
  held.resolve(reply(["f0.html", "f1.html"]));
  await vi.waitFor(() => expect(current.preparation!.current).toHaveLength(2));
  expect(designFrameViews(current).filter(isPreparedDesignFrame)).toHaveLength(2);
  expect(coordinator.usage().running).toBe(0);
});

it("starts no new preparation batch while a camera gesture is live, then resumes once it rests", async () => {
  // Each batch republishes the page; on a 1,000-frame page a batch completing
  // mid-pan re-rendered the whole canvas inside the gesture.
  vi.useFakeTimers();
  try {
    let current = snapshot(1, 40), quiet = 120;
    const prepare = vi.fn(async (_workspace: string, _directory: string, _revision: string, files: readonly string[]) => reply(files));
    const coordinator = new DesignFramePreparation({ snapshot: () => current, publish: (_, value) => { current = value; },
      canPrepare: () => true, prepare, quietMs: () => quiet });
    coordinator.setDemand({}, { workspaceId: "personal", files: ["f0.html", "f1.html"] });
    expect(prepare).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60);
    expect(prepare).not.toHaveBeenCalled();
    quiet = 0;
    await vi.advanceTimersByTimeAsync(60);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare.mock.calls[0]![3]).toEqual(["f0.html", "f1.html"]);
  } finally { vi.useRealTimers(); }
});

/** A page of `count` frames whose batches the test answers one by one. */
function lane(count: number) {
  const state = { current: snapshot(1, count), quiet: 0, published: [] as number[], log: [] as string[] };
  const files = state.current.preparation!.descriptions.map(({ file }) => file);
  const asked: Array<{ files: readonly string[]; answer: ReturnType<typeof deferred<ReturnType<typeof reply>>> }> = [];
  const coordinator = new DesignFramePreparation({ snapshot: () => state.current, canPrepare: () => true, quietMs: () => state.quiet,
    publish: (_, value) => { state.current = value; state.published.push(value.preparation!.current.length); state.log.push("publish"); },
    prepare: (_workspace, _directory, _revision, batch) => {
      const answer = deferred<ReturnType<typeof reply>>();
      asked.push({ files: batch, answer });
      state.log.push("ask");
      return answer.promise;
    } });
  const settle = async () => { for (let turn = 0; turn < 12; turn++) await Promise.resolve(); };
  const answer = async (batches = 1, version = "a") => {
    for (let index = 0; index < batches; index++) {
      const { files: batch, answer } = asked.at(-1)!;
      answer.resolve({ ...reply(batch), frames: batch.map((file) => ({ ...frame(file), sourceVersion: version.repeat(24) })) });
      await settle();
    }
  };
  return { state, files, asked, coordinator, answer, settle };
}

it("publishes the first batches at once and the rest of a large page in growing steps", async () => {
  // Every publication re-renders the whole canvas: 1,000 frames took 63 of them.
  const { state, files, asked, coordinator, answer } = lane(1_000);
  coordinator.setDemand({}, { workspaceId: "personal", files });
  await answer();
  expect(state.published).toEqual([16]);
  // The engine has the next batch before the canvas renders this one.
  expect(state.log).toEqual(["ask", "ask", "publish"]);
  await answer(62);
  expect(asked).toHaveLength(63);
  expect(asked.flatMap((batch) => batch.files)).toEqual(files);
  expect(state.published).toEqual([16, 32, 64, 128, 256, 384, 512, 640, 768, 896, 1_000]);
  expect(state.current.frames).toHaveLength(1_000);
  expect(coordinator.usage()).toMatchObject({ running: 0, prepared: 1_000 });
});

it("starts with small steps again when a moved camera wants other frames first", async () => {
  const { state, files, asked, coordinator, answer } = lane(600);
  const token = {};
  coordinator.setDemand(token, { workspaceId: "personal", files });
  await answer(8);
  expect(state.published).toEqual([16, 32, 64, 128]);
  // The same order again, as after a selection, keeps the larger steps.
  coordinator.setDemand(token, { workspaceId: "personal", files: [...files] });
  await answer();
  expect(state.published).toHaveLength(4);
  const wanted = files.slice(400, 416);
  coordinator.setDemand(token, { workspaceId: "personal", files: [...wanted, ...files] });
  // What was waiting is shown now, the batch under way and the wanted one as soon as they arrive.
  expect(state.published.at(-1)).toBe(144);
  await answer();
  expect(asked.at(-1)!.files).toEqual(wanted);
  await answer();
  expect(state.published).toEqual([16, 32, 64, 128, 144, 160, 176]);
  expect(wanted.every((file) => state.current.preparation!.current.includes(file))).toBe(true);
  await answer(2);
  expect(state.published).toEqual([16, 32, 64, 128, 144, 160, 176, 208]);
});

it("renders nothing during a camera gesture, and shows what is prepared once it rests", async () => {
  vi.useFakeTimers();
  try {
    const { state, files, asked, coordinator, answer } = lane(100);
    coordinator.setDemand({}, { workspaceId: "personal", files });
    await answer(3);
    state.quiet = 120;
    await answer();
    expect(state.published).toEqual([16, 32]);
    expect(asked).toHaveLength(4);
    state.quiet = 0;
    await vi.advanceTimersByTimeAsync(120);
    expect(state.published).toEqual([16, 32, 64]);
    expect(asked).toHaveLength(5);
  } finally { vi.useRealTimers(); }
});

it("shows what is prepared after half a second when the engine is slow", async () => {
  vi.useFakeTimers();
  try {
    const { state, files, asked, coordinator, answer } = lane(200);
    coordinator.setDemand({}, { workspaceId: "personal", files });
    await answer(3);
    expect(state.published).toEqual([16, 32]);
    await vi.advanceTimersByTimeAsync(499);
    expect(state.published).toEqual([16, 32]);
    await vi.advanceTimersByTimeAsync(1);
    expect(state.published).toEqual([16, 32, 48]);
    // The batch under way is asked for only once.
    expect(asked).toHaveLength(4);
    await answer(2);
    expect(state.published).toEqual([16, 32, 48, 80]);
    expect(new Set(asked.flatMap((batch) => batch.files)).size).toBe(96);
  } finally { vi.useRealTimers(); }
});

it("prepares a frame again when its source changes before its preparation is published", async () => {
  const { state, files, asked, coordinator, answer } = lane(100);
  coordinator.setDemand({}, { workspaceId: "personal", files });
  await answer(3);
  expect(state.published).toEqual([16, 32]);
  // One waits for the next step, the other is at the engine.
  const waiting = files[36]!, sent = files[52]!;
  expect(asked[2]!.files).toContain(waiting);
  expect(asked[3]!.files).toContain(sent);
  coordinator.forget("other", [files[37]!]);
  coordinator.forget("personal", [waiting, sent]);
  await answer(1);
  expect(asked[4]!.files.slice(0, 2)).toEqual([waiting, sent]);
  await answer(4, "b");
  expect(state.current.frames).toHaveLength(100);
  const version = (file: string) => state.current.frames.find((entry) => entry.file === file)!.sourceVersion[0];
  expect([waiting, sent, files[37]!].map(version)).toEqual(["b", "b", "a"]);
});

it("prepares a frame again that changed while its batch failed", async () => {
  const { state, files, asked, coordinator, answer, settle } = lane(3);
  coordinator.setDemand({}, { workspaceId: "personal", files });
  coordinator.forget("personal", [files[1]!]);
  asked[0]!.answer.reject(new Error("The engine was busy."));
  await settle();
  // Only the frames that did not change keep the error of that batch.
  expect(Object.keys(state.current.preparation!.errors)).toEqual([files[0], files[2]]);
  expect(asked.map((batch) => batch.files)).toEqual([files, [files[1]]]);
  await answer();
  expect(state.current.preparation!.current).toEqual([files[1]]);
});

it("never publishes what it holds over a newer catalog or another visit", async () => {
  const { state, files, asked, coordinator, answer, settle } = lane(100);
  const token = {};
  coordinator.setDemand(token, { workspaceId: "personal", files });
  await answer(3);
  state.current = snapshot(2, 100);
  await answer();
  expect(state.published).toEqual([16, 32]);
  expect(asked[4]!.files).toEqual(files.slice(0, 16));
  await answer(3);
  expect(state.published).toEqual([16, 32, 16, 32]);
  coordinator.setDemand(token, null);
  await settle();
  coordinator.setDemand(token, { workspaceId: "personal", files });
  await answer();
  expect(state.published).toEqual([16, 32, 16, 32]);
  expect(asked.at(-1)!.files).toEqual(files.slice(32, 48));
});

it("fences late batches across identical catalog revisions, owner switches, and mutation publication", async () => {
  let current = snapshot();
  const pending = [deferred<ReturnType<typeof reply>>(), deferred<ReturnType<typeof reply>>()];
  const prepare = vi.fn().mockImplementationOnce(() => pending[0]!.promise).mockImplementationOnce(() => pending[1]!.promise);
  const publish = vi.fn((_: string, next: DesignWorkspaceSnapshotWire) => { current = next; });
  const coordinator = new DesignFramePreparation({ snapshot: () => current, publish, canPrepare: () => true, prepare });
  coordinator.setDemand({}, { workspaceId: "personal", files: ["f0.html"] });
  current = snapshot(2);
  coordinator.setDemand({}, { workspaceId: "organization-local", files: ["f1.html"] });
  pending[0]!.resolve(reply(["f0.html"]));
  await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));
  expect(publish).not.toHaveBeenCalled();
  current = { ...current, frames: [frame("f1.html")], preparation: undefined };
  pending[1]!.resolve(reply(["f1.html"]));
  await vi.waitFor(() => expect(coordinator.usage().running).toBe(0));
  expect(publish).not.toHaveBeenCalled();
});

it("holds preparation during edits and exposes incomplete batches without retry storms", async () => {
  let current = snapshot(); let editing = true;
  const prepare = vi.fn(async () => reply([]));
  const coordinator = new DesignFramePreparation({ snapshot: () => current, publish: (_, next) => { current = next; }, canPrepare: () => !editing, prepare });
  coordinator.setDemand({}, { workspaceId: "local", files: ["f0.html"] });
  expect(prepare).not.toHaveBeenCalled();
  editing = false; coordinator.resume();
  await vi.waitFor(() => expect(current.preparation!.errors["f0.html"]).toContain("Incomplete"));
  coordinator.resume();
  expect(prepare).toHaveBeenCalledOnce();
  expect(current.preparation!.current).toEqual([]);
});

it("refuses a response whose geometry belongs to different metadata", async () => {
  let current = snapshot();
  const coordinator = new DesignFramePreparation({ snapshot: () => current, publish: (_, next) => { current = next; }, canPrepare: () => true,
    prepare: async () => ({ ...reply([]), frames: [{ ...frame("f0.html"), width: 200 }] }) });
  coordinator.setDemand({}, { workspaceId: "local", files: ["f0.html"] });
  await vi.waitFor(() => expect(coordinator.usage().running).toBe(0));
  expect(current.preparation!.current).toEqual([]);
  expect(current.preparation!.errors["f0.html"]).toMatch(/metadata/);
});

it("does not publish lint from a response for a different catalog revision", async () => {
  let current = snapshot();
  const file = "f0.html";
  const prepare = vi.fn(async (_workspace: string, _directory: string, _revision: string, files: readonly string[], lintFiles?: readonly string[]) => ({
    ...reply(files), catalogRevision: "b".repeat(64),
    ...(lintFiles ? { lint: { checkedFiles: [...lintFiles], violations: [
      { ruleId: "unknown-token", severity: "warning" as const, message: "Stale lint", file: lintFiles[0]!, line: 1, column: 1 },
    ] } } : {}) }));
  const coordinator = new DesignFramePreparation({ snapshot: () => current, publish: (_, next) => { current = next; }, canPrepare: () => true, prepare });
  coordinator.setDemand({}, { workspaceId: "personal", files: [file] });
  await vi.waitFor(() => expect(current.preparation!.errors[file]).toContain("Incomplete"));
  expect(prepare).toHaveBeenCalledWith("personal", "design_test", "a".repeat(64), [file], [file]);
  expect(current.preparation!.current).toEqual([]);
  expect(current.lint.checkedFiles).toEqual([]);
  expect(current.lint.violations).toEqual([]);
});

it("does not publish a failed preparation over an in-flight mutation", async () => {
  const current = snapshot(); let editing = false;
  const held = deferred<ReturnType<typeof reply>>();
  const publish = vi.fn();
  const coordinator = new DesignFramePreparation({ snapshot: () => current, publish, canPrepare: () => !editing, prepare: () => held.promise });
  coordinator.setDemand({}, { workspaceId: "local", files: ["f0.html"] });
  editing = true;
  held.reject(new Error("old source no longer exists"));
  await vi.waitFor(() => expect(coordinator.usage().running).toBe(0));
  expect(publish).not.toHaveBeenCalled();
});

it("projects a page-scoped acknowledgement onto unchanged pages it did not resend", () => {
  const description = (file: string, pageId: string) => ({ ...frame(file), pageId, preparation: "unprepared" as const });
  const strip = ({ sourceVersion: _s, nodeCount: _n, layerCount: _l, modifiedAt: _m, ...rest }: ReturnType<typeof description>) => rest;
  const kept = [strip(description("one/a0.html", "one")), strip(description("one/a1.html", "one"))];
  const previous: DesignWorkspaceSnapshotWire = { ...snapshot(), frames: [{ ...frame("one/a0.html"), pageId: "one" }],
    preparation: { revision: "a".repeat(64), epoch: 1, current: [], errors: {},
      descriptions: [...kept, strip(description("two/b0.html", "two"))], pageHashes: { one: "1".repeat(32), two: "2".repeat(32) } } };
  const descriptor = (file: string, order: number) => ({ id: file.split("/")[1]!.replace(".html", ""), pageId: "two", source: file,
    title: file, kind: "html" as const, x: 0, y: 0, width: 100, height: 100, z: 0, order, preparation: "unprepared" as const });
  const created = { ...frame("two/b1.html"), frameId: "b1", pageId: "two", sourceVersion: "c".repeat(24) };
  const ack = (oneHash: string): DesignWorkspaceSnapshotWire => ({ ...snapshot(), preparation: undefined, frames: [created],
    pageCatalog: { revision: "b".repeat(64), pages: [
      { id: "one", title: "One", folder: "one", count: 2, hash: oneHash },
      { id: "two", title: "Two", folder: "two", count: 2, hash: "3".repeat(32) }],
    frames: [descriptor("two/b0.html", 0), descriptor("two/b1.html", 1)] } });
  const projected = projectDesignMutationSnapshot(previous, ack("1".repeat(32)));
  expect(projected).not.toHaveProperty("pageCatalog");
  expect(projected.preparation!.descriptions.slice(0, 2)).toEqual(kept);
  expect(projected.preparation!.descriptions[0]).toBe(previous.preparation!.descriptions[0]);
  expect(projected.preparation!.descriptions.map((entry) => entry.file)).toEqual(["one/a0.html", "one/a1.html", "two/b0.html", "two/b1.html"]);
  expect(projected.pages!.map((page) => [page.id, page.frameFiles, page.frameIds])).toEqual([
    ["one", ["one/a0.html", "one/a1.html"], ["one/a0", "one/a1"]], ["two", ["two/b0.html", "two/b1.html"], ["b0", "b1"]]]);
  expect(projected.preparation).toMatchObject({ revision: "b".repeat(64), current: ["two/b1.html"],
    pageHashes: { one: "1".repeat(32), two: "3".repeat(32) } });
  expect(projected.preparation).not.toHaveProperty("stalePages");
  expect(projected.frames.map((entry) => entry.file)).toEqual(["one/a0.html", "two/b1.html"]);
  const drifted = projectDesignMutationSnapshot(previous, ack("9".repeat(32)));
  expect(drifted.preparation!.stalePages).toEqual(["one"]);
  expect(drifted.preparation!.pageHashes).toEqual({ two: "3".repeat(32) });
  expect(drifted.preparation!.descriptions.slice(0, 2)).toEqual(kept);
  const foreign = projectDesignMutationSnapshot({ ...previous, directoryId: "design_other" }, ack("1".repeat(32)));
  expect(foreign.preparation!.stalePages).toEqual(["one"]);
  expect(foreign.preparation!.descriptions.map((entry) => entry.file)).toEqual(["two/b0.html", "two/b1.html"]);
});

it("keeps a page's canvas items across a page-scoped acknowledgement, which carries none", () => {
  const items = [{ id: "s1", kind: "section" as const, x: 0, y: 0, width: 200, text: "Flow" }];
  const previous: DesignWorkspaceSnapshotWire = { ...snapshot(), frames: [],
    pages: [{ id: "one", title: "One", folder: "one", frameFiles: [], frameIds: [], items, itemsNotShown: 2 }],
    preparation: { revision: "a".repeat(64), epoch: 1, current: [], errors: {}, descriptions: [], pageHashes: { one: "1".repeat(32) } } };
  const ack: DesignWorkspaceSnapshotWire = { ...snapshot(), preparation: undefined, frames: [],
    pageCatalog: { revision: "b".repeat(64), pages: [{ id: "one", title: "One", folder: "one", count: 0, hash: "1".repeat(32) }], frames: [] } };
  expect(projectDesignMutationSnapshot(previous, ack).pages![0]!.items).toBe(items);
  expect(projectDesignMutationSnapshot(previous, ack).pages![0]!.itemsNotShown).toBe(2);
  const foreign = projectDesignMutationSnapshot({ ...previous, directoryId: "design_other" }, ack).pages![0]!;
  expect(foreign).not.toHaveProperty("items");
  expect(foreign).not.toHaveProperty("itemsNotShown");
});
