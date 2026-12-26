import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeState, setStateRootForTesting } from "../../git";
import { insertWorkspace } from "../../git/state";
import { WorkspaceService } from "../service";
import { withDesignDirectoryNameLease } from "../../design/directory-registry";
import { withDesignWorkspaceMutation } from "../../design/document-write-lock";
import { getDesignPageHint } from "../../design/page-selection";
import { getWorkspaceDesignApi, resetWorkspaceDesignApisForTests } from "../../design/design-api";
import { readDesignFrame } from "../../design/document";
import { readCanvas, writeCanvas } from "../../design/document-storage";
import { MAX_DESIGN_HISTORY_BYTES } from "../../design/workspace-history";

type Snapshot = {
  directoryId: string;
  directory: string;
  pages: Array<{
    id: string;
    title: string;
    folder: string;
    frameFiles: string[];
  }>;
  frames: Array<{ file: string; pageId: string; frameId: string }>;
};

describe("page operations through WorkspaceService", () => {
  let root: string;
  let service: WorkspaceService;
  let initial: Snapshot;
  const params = { workspaceId: "local-main" };
  const options = { hostLocalResources: false };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "zeros-workspace-design-pages-"));
    setStateRootForTesting(path.join(root, "state"));
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    await writeFile(path.join(root, "code.txt"), "Code\n");
    git("add", "code.txt");
    git("commit", "-qm", "Fixture");
    service = new WorkspaceService(root);
    insertWorkspace(service["localMainEntry"]());
    initial = (
      (await service.handle("design.initialize", params, options)) as {
        snapshot: Snapshot;
      }
    ).snapshot;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    resetWorkspaceDesignApisForTests();
    closeState();
    await rm(root, { recursive: true, force: true });
  });

  it("returns a catalog/snapshot for page lifecycle and restores it through history without touching HEAD or the index", async () => {
    const head = git("rev-parse", "HEAD");
    const index = readFileSync(path.join(root, ".git/index"));
    const created = (await service.handle(
      "design.page.create",
      { ...params, directoryId: initial.directoryId, title: "Checkout" },
      options,
    )) as { page: Snapshot["pages"][number]; snapshot: Snapshot };
    expect(created.page).toMatchObject({
      title: "Checkout",
      folder: "checkout",
      frameFiles: [],
    });
    expect(created.snapshot.pages).toHaveLength(2);
    const renamed = (await service.handle(
      "design.page.rename",
      { ...params, pageId: created.page.id, title: "Purchase" },
      options,
    )) as { page: Snapshot["pages"][number]; snapshot: Snapshot };
    expect(renamed.page).toMatchObject({
      id: created.page.id,
      title: "Purchase",
      folder: "checkout",
    });
    await service.handle("design.themes.update", { ...params, theme: { id: "light", label: "Day" } }, options);
    const named = (await service.handle(
      "design.themes.update",
      { ...params, theme: { id: "dark", label: "Dark", base: true } },
      options,
    )) as { themes: unknown; snapshot: Snapshot & { themes: unknown } };
    expect(named.themes).toEqual([{ id: "dark", label: "Dark", base: true }, { id: "light", label: "Day" }]);
    expect(named.snapshot.themes).toEqual([{ id: "dark", label: "Dark", base: true }, { id: "light", label: "Day" }]);
    await expect(service.handle("design.themes.update", { ...params, theme: { id: "Dark", label: "Dark" } }, options))
      .rejects.toThrow(/lowercase letter/);
    const deleted = (await service.handle(
      "design.page.delete",
      { ...params, pageId: created.page.id, expectedFrameIds: [] },
      options,
    )) as { deleted: { pageId: string }; snapshot: Snapshot };
    expect(deleted).toMatchObject({
      deleted: { pageId: created.page.id },
      snapshot: { pages: initial.pages },
    });
    expect(
      service.lifecycleMutationWorkspaceId("design.page.create", params),
    ).toBe("local-main");
    expect(
      service.lifecycleMutationWorkspaceId("design.page.select", params),
    ).toBeNull();
    const undo = (await service.handle(
      "design.history.undo",
      params,
      options,
    )) as { result: unknown; snapshot: Snapshot };
    expect(undo.result).toBeNull();
    expect(undo.snapshot.pages).toEqual(renamed.snapshot.pages);
    expect(git("rev-parse", "HEAD")).toBe(head);
    expect(readFileSync(path.join(root, ".git/index"))).toEqual(index);
  });

  it("orders page creation, rename and theme default edits in the shared Design history", async () => {
    const call = (op: string, extra = {}) => service.handle(op, { ...params, ...extra }, options);
    const created = await call("design.page.create", { title: "Checkout" }) as { page: Snapshot["pages"][number]; snapshot: Snapshot };
    const renamed = await call("design.page.rename", { pageId: created.page.id, title: "Purchase" }) as { snapshot: Snapshot };
    await call("design.themes.update", { theme: { id: "light", label: "Day", base: true } });
    const themed = await call("design.themes.update", { theme: { id: "dark", label: "Night", base: true } }) as { snapshot: Snapshot & { themes: unknown[] } };
    type Reply = { historyPageId?: string; snapshot: Snapshot & { themes: unknown[] } };
    const themeUndo = await call("design.history.undo") as Reply;
    expect(themeUndo.snapshot.themes).toEqual([{ id: "light", label: "Day", base: true }]);
    expect((await call("design.history.undo") as Reply).snapshot.themes).toEqual([]);
    const renameUndo = await call("design.history.undo") as Reply;
    expect(renameUndo.snapshot.pages).toEqual(created.snapshot.pages);
    expect(renameUndo.historyPageId).toBe(created.page.id);
    expect((await call("design.history.undo") as Reply).snapshot.pages).toEqual(initial.pages);
    const createRedo = await call("design.history.redo") as Reply;
    expect(createRedo.snapshot.pages).toEqual(created.snapshot.pages);
    expect(createRedo.historyPageId).toBe(created.page.id);
    expect((await call("design.history.redo") as Reply).snapshot.pages).toEqual(renamed.snapshot.pages);
    await call("design.history.redo");
    expect((await call("design.history.redo") as Reply).snapshot.themes).toEqual(themed.snapshot.themes);
  });

  it("preserves negotiated main, instance and ordinary identities in catalog mutation snapshots", async () => {
    const pageId = initial.pages[0]!.id;
    const createFrame = async (title: string) => (await service.handle("design.frame.create", {
      ...params, pageId, title,
    }, options) as { frame: { file: string } }).frame;
    const main = await createFrame("Card main");
    const instance = await createFrame("Card instance");
    const ordinary = await createFrame("Ordinary");
    const canvas = await readCanvas(root);
    canvas.frame_info[main.file] = { ...canvas.frame_info[main.file]!, component: "card" } as never;
    await writeCanvas(root, canvas);
    await writeFile(path.join(root, initial.directory, instance.file),
      '<!doctype html><html><head></head><body><zd-card data-oid="host" data-zeros-frame-root></zd-card></body></html>');

    const expectIdentities = (snapshot: { frames: Array<{ file: string; componentIdentity?: unknown }> }) => {
      const identity = (file: string) => snapshot.frames.find((frame) => frame.file === file)?.componentIdentity;
      expect(identity(main.file)).toEqual({ kind: "main", name: "card" });
      expect(identity(instance.file)).toEqual({ kind: "instance", nodeId: "host" });
      expect(identity(ordinary.file)).toBeNull();
    };
    const negotiatedRead = await service.handle("design.snapshot", { ...params, includeComponentIdentity: true }, options) as {
      snapshot: { frames: Array<{ file: string; componentIdentity?: unknown }> };
    };
    expectIdentities(negotiatedRead.snapshot);

    const createdPage = await service.handle("design.page.create", {
      ...params, directoryId: initial.directoryId, title: "Catalog test",
      includeComponentIdentity: true,
    }, options) as { page: { id: string }; snapshot: { frames: Array<{ file: string; componentIdentity?: unknown }> } };
    expectIdentities(createdPage.snapshot);

    const renamedPage = await service.handle("design.page.rename", {
      ...params, pageId: createdPage.page.id, title: "Catalog renamed", includeComponentIdentity: true,
    }, options) as { snapshot: { frames: Array<{ file: string; componentIdentity?: unknown }> } };
    expectIdentities(renamedPage.snapshot);

    const itemPut = await service.handle("design.canvas.item.put", {
      ...params, pageId, item: { kind: "note", x: 0, y: 0, width: 200, height: 80, text: "Note" },
      includeComponentIdentity: true,
    }, options) as { item: { id: string }; snapshot: { frames: Array<{ file: string; componentIdentity?: unknown }> } };
    expectIdentities(itemPut.snapshot);

    const itemDeleted = await service.handle("design.canvas.item.delete", {
      ...params, pageId, itemId: itemPut.item.id, includeComponentIdentity: true,
    }, options) as { snapshot: { frames: Array<{ file: string; componentIdentity?: unknown }> } };
    expectIdentities(itemDeleted.snapshot);

    await mkdir(path.join(root, initial.directory, "components"), { recursive: true });
    await writeFile(path.join(root, initial.directory, "components/fresh-card.html"),
      "<!doctype html><html><head><title>Fresh card</title></head><body><span>Fresh card</span></body></html>");
    const moved = await service.handle("design.component.move", {
      ...params, component: "fresh-card", pageId, includeComponentIdentity: true,
    }, options) as { snapshot: { frames: Array<{ file: string; componentIdentity?: unknown }> } };
    expectIdentities(moved.snapshot);

    const themed = await service.handle("design.themes.update", {
      ...params, theme: { id: "light", label: "Day" }, includeComponentIdentity: true,
    }, options) as { snapshot: { frames: Array<{ file: string; componentIdentity?: unknown }> } };
    expectIdentities(themed.snapshot);

    const renamedFrame = await service.handle("design.frame.rename", {
      ...params, frame: ordinary.file, title: "Ordinary renamed", includeComponentIdentity: true,
    }, options) as { snapshot: { frames: Array<{ file: string; componentIdentity?: unknown }> } };
    expectIdentities(renamedFrame.snapshot);

    const deletedPage = await service.handle("design.page.delete", {
      ...params, pageId: createdPage.page.id, expectedFrameIds: [], includeComponentIdentity: true,
    }, options) as { snapshot: { frames: Array<{ file: string; componentIdentity?: unknown }> } };
    expectIdentities(deletedPage.snapshot);

    const omitted = await service.handle("design.page.rename", {
      ...params, pageId, title: "Without opt-in",
    }, options) as { snapshot: { frames: Array<{ file: string; componentIdentity?: unknown }> } };
    expect(omitted.snapshot.frames.every((frame) => !Object.hasOwn(frame, "componentIdentity"))).toBe(true);
  });

  it("pastes and undoes a captured layer through the Local route after its frame was deleted", async () => {
    const call = (op: string, extra = {}) => service.handle(op, { ...params, ...extra }, options);
    const create = async (title: string) => (await call("design.frame.create", { title }) as { frame: { file: string; x: number; y: number; width: number; height: number; z: number } }).frame;
    const source = await create("Source");
    const destination = await create("Destination");
    const captured = '<!doctype html><html><body><main data-oid="root"><div data-oid="child">Saved layer</div></main></body></html>';
    await writeFile(path.join(root, initial.directory, source.file), captured);
    const read = async (frame: string) => (await call("design.frame", { frame }) as { frame: { sourceVersion: string } }).frame;
    const { sourceVersion } = await read(source.file);
    await call("design.frame.delete", { frame: source.file });
    const destinationFile = path.join(root, initial.directory, destination.file);
    const before = await readFile(destinationFile, "utf8");
    await call("design.node.transfer", { frame: source.file, sourceVersion, cutSource: captured, nodeId: "child",
      movementGuard: { sourceVersion, geometry: { x: source.x, y: source.y, w: source.width, h: source.height, z: source.z } },
      duplicateNodeId: "restored-child", destinationFrame: destination.file, destinationSourceVersion: (await read(destination.file)).sourceVersion,
      parentId: "::zeros-document-body", x: 0, y: 0, w: 100, h: 100, z: 1 });
    expect(await readFile(destinationFile, "utf8")).toContain("restored-child");
    await call("design.history.undo");
    expect(await readFile(destinationFile, "utf8")).toBe(before);
    await expect(readFile(path.join(root, initial.directory, source.file))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("undoes and redoes the edits from before and after a frame got a new title", async () => {
    const call = (op: string, extra = {}) => service.handle(op, { ...params, ...extra }, options);
    const { frame } = await call("design.frame.create", { title: "Home" }) as { frame: { file: string } };
    const file = path.join(root, initial.directory, frame.file);
    await writeFile(file, '<!doctype html><html><head><title>Home</title></head><body><main data-oid="root"><p data-oid="text">Hello</p></main></body></html>');
    const style = async (color: string) => {
      const { summary } = await call("design.foundation.open", { frame: frame.file }) as { summary: { documentId: string; revision: string } };
      await call("design.transaction.apply", { frame: frame.file, transaction: { schemaVersion: 1, transactionId: `style-${color}`, documentId: summary.documentId, baseRevision: summary.revision,
        actor: { kind: "human", id: "person" }, intent: "Style", createdAt: Date.now(), operations: [{ operationId: `color-${color}`, type: "node.set-styles", nodeId: "text", styles: { color }, scope: "auto", responsiveContext: "base", stateContext: "default" }] } });
    };
    const steps = [await readFile(file, "utf8")];
    for (const edit of [() => style("red"), () => call("design.frame.rename", { frame: frame.file, title: "Start" }), () => style("blue")]) {
      await edit();
      steps.push(await readFile(file, "utf8"));
    }
    expect(new Set(steps).size).toBe(4);
    for (const round of [1, 2]) {
      for (const before of steps.slice(0, -1).reverse()) {
        await call("design.history.undo");
        expect(await readFile(file, "utf8"), `undo, round ${round}`).toBe(before);
      }
      for (const after of steps.slice(1)) {
        await call("design.history.redo");
        expect(await readFile(file, "utf8"), `redo, round ${round}`).toBe(after);
      }
    }
  });

  it("keeps the edits of all frames undoable when a large frame gets several new titles", async () => {
    const call = (op: string, extra = {}) => service.handle(op, { ...params, ...extra }, options);
    const files: string[] = [];
    for (const title of ["Large", "Small"]) files.push((await call("design.frame.create", { title }) as { frame: { file: string } }).frame.file);
    const [large, small] = files as [string, string];
    const read = async () => Promise.all(files.map(file => readFile(path.join(root, initial.directory, file), "utf8")));
    for (const file of files) await writeFile(path.join(root, initial.directory, file),
      `<!doctype html><html><head><title>Frame</title></head><body><main data-oid="root"><p data-oid="text">Hello</p>${file === large ? `<!--${"x".repeat(1_000_000)}-->` : ""}</main></body></html>`);
    const style = async (frame: string, color: string) => {
      const { summary } = await call("design.foundation.open", { frame }) as { summary: { documentId: string; revision: string } };
      await call("design.transaction.apply", { frame, transaction: { schemaVersion: 1, transactionId: `style-${color}`, documentId: summary.documentId, baseRevision: summary.revision,
        actor: { kind: "human", id: "person" }, intent: "Style", createdAt: Date.now(), operations: [{ operationId: `color-${color}`, type: "node.set-styles", nodeId: "text", styles: { color }, scope: "auto", responsiveContext: "base", stateContext: "default" }] } });
    };
    const steps = [await read()];
    for (const edit of [() => style(small, "red"), () => style(large, "blue"),
      ...["One", "Two", "Three"].map(title => () => call("design.frame.rename", { frame: large, title })), () => style(large, "green")]) {
      await edit();
      steps.push(await read());
    }
    for (const before of steps.slice(0, -1).reverse()) {
      await call("design.history.undo");
      expect(await read()).toEqual(before);
    }
    for (const after of steps.slice(1)) {
      await call("design.history.redo");
      expect(await read()).toEqual(after);
    }
  }, 60_000);

  it("keeps history selection on an empty affected page when another page still has frames", async () => {
    const call = (op: string, extra = {}) => service.handle(op, { ...params, ...extra }, options);
    await call("design.frame.create", { title: "First", pageId: initial.pages[0]!.id });
    const created = await call("design.page.create", { title: "Second" }) as { page: Snapshot["pages"][number] };
    await call("design.page.rename", { pageId: created.page.id, title: "Renamed" });
    const pageUndo = await call("design.history.undo") as { historyPageId?: string; historySelection?: string | null };
    expect(pageUndo.historyPageId).toBe(created.page.id);
    expect(pageUndo.historySelection).toBeNull();
    const frame = await call("design.frame.create", { title: "Second frame", pageId: created.page.id }) as { frame: Snapshot["frames"][number] };
    await call("design.frame.delete", { frame: frame.frame.file });
    await call("design.history.undo");
    const deletedAgain = await call("design.history.redo") as { historyFrame?: string; historySelection?: string | null };
    expect(deletedAgain.historyFrame).toBe(frame.frame.file);
    expect(deletedAgain.historySelection).toBeNull();
  });

  it("asks before deleting a main component frame other frames place, and deletes any other frame at once", async () => {
    const call = (op: string, extra = {}) => service.handle(op, { ...params, ...extra }, options);
    const pageId = initial.pages[0]!.id;
    const create = async (title: string) => ((await call("design.frame.create", { title, pageId })) as { frame: Snapshot["frames"][number] }).frame;
    const main = await create("Chip");
    const host = await create("Hosts");
    const other = await create("Other");
    const plain = await create("Plain");
    const canvasFile = path.join(root, initial.directory, "meta/canvas.json");
    const canvas = JSON.parse(readFileSync(canvasFile, "utf8"));
    canvas.frames[main.frameId].component = "chip";
    await writeFile(canvasFile, `${JSON.stringify(canvas, null, 2)}\n`);
    const instance = (oid: string) => `<zd-chip data-oid="${oid}"></zd-chip>`;
    await writeFile(path.join(root, initial.directory, host.file), `<!doctype html><html><head></head><body>${instance("a")}<div data-oid="d">${instance("b")}</div></body></html>`);
    await writeFile(path.join(root, initial.directory, other.file), `<!doctype html><html><head></head><body>${instance("c")}<zd-chip-large data-oid="l"></zd-chip-large></body></html>`);
    const before = readFileSync(canvasFile, "utf8");
    const refused = await call("design.frame.delete", { frame: main.file, ifUnused: true }) as Record<string, unknown>;
    expect(refused).toEqual({ inUse: { component: "chip", title: "Chip", instances: 3, frames: 2 } });
    expect(existsSync(path.join(root, initial.directory, main.file))).toBe(true);
    expect(readFileSync(canvasFile, "utf8")).toBe(before);
    expect(await call("design.frame.delete", { frame: plain.file, ifUnused: true })).toMatchObject({ deleted: { file: plain.file } });
    await call("design.history.undo");
    expect(readFileSync(canvasFile, "utf8")).toBe(before);
    expect(await call("design.frame.delete", { frame: main.file })).toMatchObject({ deleted: { file: main.file } });
    await call("design.history.undo");
    expect(readFileSync(canvasFile, "utf8")).toBe(before);
  });

  it("puts a deleted frame back where the canvas file listed it among frames of other pages", async () => {
    const call = (op: string, extra = {}) => service.handle(op, { ...params, ...extra }, options);
    const other = (await call("design.page.create", { title: "Other page" }) as { page: Snapshot["pages"][number] }).page;
    const create = async (title: string, pageId: string) => ((await call("design.frame.create", { title, pageId })) as { frame: Snapshot["frames"][number] }).frame;
    const first = await create("First", initial.pages[0]!.id);
    await create("Second", initial.pages[0]!.id);
    await create("Elsewhere", other.id);
    await create("Elsewhere too", other.id);
    const canvasFile = path.join(root, initial.directory, "meta/canvas.json");
    const before = readFileSync(canvasFile, "utf8");
    await call("design.frame.delete", { frame: first.file });
    await call("design.history.undo");
    expect(readFileSync(canvasFile, "utf8")).toBe(before);
  });

  it("restores deleted page sources, stable metadata and earlier document Undo/Redo", async () => {
    const call = (op: string, extra = {}) => service.handle(op, { ...params, ...extra }, options);
    const created = await call("design.page.create", { title: "Checkout" }) as { page: Snapshot["pages"][number] };
    const framed = await call("design.frame.create", { title: "Receipt", pageId: created.page.id }) as { frame: Snapshot["frames"][number] };
    const file = framed.frame.file;
    const readFrame = () => withDesignDirectoryNameLease(root, initial.directory, () => readDesignFrame(root, file));
    const before = await readFrame();
    const nodeId = before.source.match(/data-oid="([^"]+)"/)![1]!;
    await call("design.node.styles", { frame: file, sourceVersion: before.sourceVersion, nodeId, styles: { color: "rebeccapurple" } });
    const edited = await readFrame();
    const canvasFile = path.join(root, initial.directory, "meta/canvas.json");
    const authored = JSON.parse(readFileSync(canvasFile, "utf8"));
    authored.pages.find((page: { id: string }) => page.id === created.page.id).extension = { keep: "page data" };
    await writeFile(canvasFile, JSON.stringify(authored));
    await call("design.page.delete", { pageId: created.page.id, expectedFrameIds: [framed.frame.frameId] });
    expect(existsSync(path.join(root, initial.directory, file))).toBe(false);
    const restored = await call("design.history.undo") as { historyPageId?: string; snapshot: Snapshot };
    expect(restored.historyPageId).toBe(created.page.id);
    expect(restored.snapshot.frames.find(frame => frame.file === file)?.frameId).toBe(framed.frame.frameId);
    expect((await readFrame()).source).toBe(edited.source);
    expect(JSON.parse(readFileSync(canvasFile, "utf8")).pages).toEqual(authored.pages);
    await call("design.history.undo", { frame: file });
    expect((await readFrame()).source).toBe(before.source);
    await call("design.history.redo", { frame: file });
    expect((await readFrame()).source).toBe(edited.source);
    await call("design.history.redo", { frame: file });
    expect(existsSync(path.join(root, initial.directory, file))).toBe(false);
  });

  describe("scoped replies", () => {
    type Scoped = {
      page: Snapshot["pages"][number];
      item?: { id: string };
      frame: Snapshot["frames"][number];
      snapshot: Omit<Snapshot, "pages"> & {
        pages: Array<Snapshot["pages"][number] & { items?: unknown[] }>;
        mutationCatalog: { frames: Array<{ source: string }> };
      };
    };
    const call = (op: string, extra: Record<string, unknown> = {}) =>
      service.handle(op, { ...params, snapshotMode: "scoped", ...extra }, { hostLocalResources: true }) as Promise<Scoped>;
    const prepared = (reply: Scoped) => reply.snapshot.frames.map(frame => frame.file).sort();
    const listed = (reply: Scoped) => reply.snapshot.mutationCatalog.frames.map(frame => frame.source).sort();
    const note = { kind: "note", x: 0, y: 0, width: 200, height: 80, text: "Later" };

    it("reads no frame for a page or note, and one for a frame title, in both history directions", async () => {
      const pageId = initial.pages[0]!.id;
      const first = (await call("design.frame.create", { title: "First", pageId })).frame.file;
      const second = (await call("design.frame.create", { title: "Second", pageId })).frame.file;
      const files = [...initial.frames.map(frame => frame.file), first, second].sort();

      const added = await call("design.canvas.item.put", { pageId, item: note });
      const page = await call("design.page.create", { title: "Checkout" });
      const renamed = await call("design.page.rename", { pageId: page.page.id, title: "Purchase" });
      const deleted = await call("design.page.delete", { pageId: page.page.id, expectedFrameIds: [] });
      const undone = await call("design.history.undo");
      const redone = await call("design.history.redo");
      for (const reply of [added, page, renamed, deleted, undone, redone]) {
        expect(prepared(reply)).toEqual([]);
        expect(listed(reply)).toEqual(files);
        expect(reply.snapshot.pages.find(({ id }) => id === pageId)?.items).toEqual([added.item]);
      }
      expect(undone.snapshot.pages.map(({ title }) => title)).toEqual(renamed.snapshot.pages.map(({ title }) => title));
      expect(redone.snapshot.pages).toEqual(deleted.snapshot.pages);

      const titled = await call("design.frame.rename", { frame: first, title: "Start" });
      expect(titled.frame).toMatchObject({ file: first, title: "Start" });
      for (const reply of [titled, await call("design.history.undo"), await call("design.history.redo")]) {
        expect(prepared(reply)).toEqual([first]);
        expect(listed(reply)).toEqual(files);
      }
    });

    it("answers with every frame when a client asks for no scope", async () => {
      const pageId = initial.pages[0]!.id;
      const { frame } = await call("design.frame.create", { title: "First", pageId });
      const reply = await call("design.canvas.item.put", { pageId, item: note, snapshotMode: undefined });
      expect(prepared(reply)).toContain(frame.file);
      expect(reply.snapshot).not.toHaveProperty("mutationCatalog");
    });

    it("lists every frame of a restored page and prepares as many as one reply holds", async () => {
      const { page } = await call("design.page.create", { title: "Checkout" });
      const frames: Scoped["frame"][] = [];
      for (let index = 0; index < 17; index++)
        frames.push((await call("design.frame.create", { title: `Step ${index}`, pageId: page.id })).frame);
      await call("design.page.delete", { pageId: page.id, expectedFrameIds: frames.map(frame => frame.frameId) });
      const restored = await call("design.history.undo");
      expect(restored.snapshot.pages.find(({ id }) => id === page.id)?.frameFiles).toHaveLength(17);
      expect(listed(restored)).toEqual(expect.arrayContaining(frames.map(frame => frame.file)));
      expect(prepared(restored)).toHaveLength(16);
    });

    it("completes notes written while other replies wait for the same lane, each showing its own write", async () => {
      const pageId = initial.pages[0]!.id;
      const { frame } = await call("design.frame.create", { title: "First", pageId });
      const replies = await Promise.all([
        call("design.frame.rename", { frame: frame.file, title: "One" }),
        call("design.canvas.item.put", { pageId, item: { ...note, text: "One" } }),
        call("design.frame.rename", { frame: frame.file, title: "Two" }),
        call("design.canvas.item.put", { pageId, item: { ...note, text: "Two" } }),
        call("design.page.rename", { pageId, title: "Three" }),
      ]);
      const shown = (reply: Scoped) => reply.snapshot.pages.find(({ id }) => id === pageId)!;
      expect(shown(replies[1]).items).toContainEqual(replies[1].item);
      expect(shown(replies[3]).items).toContainEqual(replies[3].item);
      expect(shown(replies[4]).title).toBe("Three");
      // Calls sent together may reach the lane in any order. Each reply is read
      // right behind its own write, so the three show one, two and three writes.
      const writes = [replies[1], replies[3], replies[4]]
        .map(reply => (shown(reply).items?.length ?? 0) + (shown(reply).title === "Three" ? 1 : 0));
      expect(writes.sort()).toEqual([1, 2, 3]);
    });

    it("completes Undo and Redo while the replies of other changes wait for the same lane", async () => {
      const { frame } = await call("design.frame.create", { title: "First" });
      const rename = (title: string) => call("design.frame.rename", { frame: frame.file, title });
      for (const title of ["One", "Two", "Three"]) await rename(title);
      for (let round = 0; round < 5; round++) {
        const replies = await Promise.all([rename(`Four ${round}`), rename(`Five ${round}`), call("design.history.undo"),
          call("design.history.undo"), call("design.history.redo"), call("design.history.undo")]);
        // Calls sent together may reach the lane in any order: a Redo ahead of every Undo has nothing to do.
        const [redo] = replies.splice(4, 1);
        for (const reply of replies) expect(prepared(reply)).toEqual([frame.file]);
        expect([[], [frame.file]]).toContainEqual(prepared(redo!));
      }
    });
  });

  it("refuses a catalog inverse after an external metadata edit without consuming it", async () => {
    const pageId = initial.pages[0]!.id;
    await service.handle("design.page.rename", { ...params, pageId, title: "Renamed" }, options);
    const file = path.join(root, initial.directory, "meta/canvas.json");
    const saved = readFileSync(file, "utf8");
    const external = JSON.parse(saved); external.extension = { native: true };
    const changed = JSON.stringify(external); await writeFile(file, changed);
    await expect(service.handle("design.history.undo", params, options)).rejects.toThrow(/changed|history/i);
    expect(readFileSync(file, "utf8")).toBe(changed);
    await writeFile(file, saved);
    const retried = await service.handle("design.history.undo", params, options) as { snapshot: Snapshot };
    expect(retried.snapshot.pages).toEqual(initial.pages);
  });

  it("keeps a missing registered source absent through page deletion Undo and Redo", async () => {
    const call = (op: string, extra = {}) => service.handle(op, { ...params, ...extra }, options);
    const created = await call("design.page.create") as { page: Snapshot["pages"][number] };
    const framed = await call("design.frame.create", { title: "Missing", pageId: created.page.id }) as { frame: Snapshot["frames"][number] };
    const source = path.join(root, initial.directory, framed.frame.file);
    await rm(source);
    await call("design.page.delete", { pageId: created.page.id, expectedFrameIds: [framed.frame.frameId] });
    const restored = await call("design.history.undo") as { snapshot: Snapshot };
    expect(restored.snapshot.pages.find(page => page.id === created.page.id)?.frameFiles).toEqual([framed.frame.file]);
    expect(existsSync(source)).toBe(false);
    await call("design.history.redo");
    expect(existsSync(source)).toBe(false);
    expect(existsSync(path.dirname(source))).toBe(false);
  });

  it("stops capturing deleted-page document checkpoints at the existing history byte cap", async () => {
    const call = (op: string, extra = {}) => service.handle(op, { ...params, ...extra }, options);
    const created = await call("design.page.create") as { page: Snapshot["pages"][number] };
    const frames: Snapshot["frames"] = [];
    for (let index = 0; index < 3; index++) {
      const result = await call("design.frame.create", { title: `Frame ${index}`, pageId: created.page.id }) as { frame: Snapshot["frames"][number] };
      frames.push(result.frame);
    }
    await withDesignDirectoryNameLease(root, initial.directory, async () => {
      const api = getWorkspaceDesignApi(root);
      const capture = api.captureLocalHistory.bind(api);
      const spy = vi.spyOn(api, "captureLocalHistory").mockImplementation(async document => ({
        ...await capture(document), bytes: MAX_DESIGN_HISTORY_BYTES / 2 + 1,
      }));
      await call("design.page.delete", { pageId: created.page.id, expectedFrameIds: frames.map(frame => frame.frameId) });
      expect(spy).toHaveBeenCalledTimes(2);
    });
    const undo = await call("design.history.undo") as { snapshot: Snapshot };
    expect(undo.snapshot.pages.map(page => page.id)).not.toContain(created.page.id);
  });

  it("refuses page source collisions in both directions and keeps the inverse retriable", async () => {
    const call = (op: string, extra = {}) => service.handle(op, { ...params, ...extra }, options);
    const created = await call("design.page.create") as { page: Snapshot["pages"][number] };
    const framed = await call("design.frame.create", { title: "Receipt", pageId: created.page.id }) as { frame: Snapshot["frames"][number] };
    const source = path.join(root, initial.directory, framed.frame.file);
    const canvas = path.join(root, initial.directory, "meta/canvas.json");
    const original = readFileSync(source, "utf8");
    await call("design.page.delete", { pageId: created.page.id, expectedFrameIds: [framed.frame.frameId] });
    const deleted = readFileSync(canvas, "utf8");
    await mkdir(path.dirname(source));
    await writeFile(source, "Native source must survive");
    await expect(call("design.history.undo")).rejects.toThrow(/changed|conflict/i);
    expect(readFileSync(source, "utf8")).toBe("Native source must survive");
    expect(readFileSync(canvas, "utf8")).toBe(deleted);
    await rm(source);
    await call("design.history.undo");
    expect(readFileSync(source, "utf8")).toBe(original);
    const restored = readFileSync(canvas, "utf8");
    await writeFile(source, `${original}\n<!-- native change -->`);
    await expect(call("design.history.redo")).rejects.toThrow(/changed|conflict/i);
    expect(readFileSync(canvas, "utf8")).toBe(restored);
    expect(readFileSync(source, "utf8")).toContain("native change");
    await writeFile(source, original);
    await call("design.history.redo");
    expect(existsSync(source)).toBe(false);
  });

  it("refuses a symlinked registered source without deleting its page or target", async () => {
    const call = (op: string, extra = {}) => service.handle(op, { ...params, ...extra }, options);
    const created = await call("design.page.create") as { page: Snapshot["pages"][number] };
    const framed = await call("design.frame.create", { title: "Receipt", pageId: created.page.id }) as { frame: Snapshot["frames"][number] };
    const source = path.join(root, initial.directory, framed.frame.file);
    const canvas = path.join(root, initial.directory, "meta/canvas.json");
    const before = readFileSync(canvas, "utf8");
    const foreign = path.join(root, "foreign.html");
    await writeFile(foreign, "Foreign source");
    await rm(source);
    await symlink(foreign, source);
    await expect(call("design.page.delete", { pageId: created.page.id, expectedFrameIds: [framed.frame.frameId] })).rejects.toThrow();
    expect(readFileSync(canvas, "utf8")).toBe(before);
    expect(readFileSync(foreign, "utf8")).toBe("Foreign source");
  });

  it("requires captured directory ownership and confirmed membership", async () => {
    await expect(
      service.handle(
        "design.page.create",
        { ...params, directoryId: "design_wrong" },
        options,
      ),
    ).rejects.toThrow(/directory.*changed/i);
    const created = (await service.handle(
      "design.page.create",
      params,
      options,
    )) as { page: Snapshot["pages"][number] };
    const frame = (await service.handle(
      "design.frame.create",
      { ...params, title: "Home", pageId: created.page.id },
      options,
    )) as { frame: Snapshot["frames"][number]; snapshot: Snapshot };
    expect(frame.frame).toMatchObject({
      file: "page-2/home.html",
      pageId: created.page.id,
    });
    await expect(
      service.handle(
        "design.page.delete",
        { ...params, pageId: created.page.id, expectedFrameIds: [] },
        options,
      ),
    ).rejects.toThrow(/membership.*changed/i);
    await service.handle(
      "design.page.delete",
      {
        ...params,
        pageId: created.page.id,
        expectedFrameIds: [frame.frame.frameId],
      },
      options,
    );
    expect(
      existsSync(path.join(root, initial.directory, frame.frame.file)),
    ).toBe(false);
  });

  it("does not reuse a snapshot flight started before a page mutation", async () => {
    // The in-flight read belongs to the same exact key but predates this write.
    const host = service as unknown as {
      designSnapshotFlights: Map<string, Promise<Snapshot>>;
    };
    const key = `local-main\u0000${root}\u0000read\u0000${initial.directory}\u0000bridge-resources`;
    host.designSnapshotFlights.set(key, Promise.resolve(initial));
    try {
      const created = (await service.handle(
        "design.page.create",
        { ...params, title: "Checkout" },
        options,
      )) as { page: Snapshot["pages"][number]; snapshot: Snapshot };
      expect(created.snapshot.pages).toHaveLength(2);
      expect(
        created.snapshot.pages.find((page) => page.id === created.page.id),
      ).toEqual(created.page);
    } finally {
      host.designSnapshotFlights.delete(key);
    }
  });

  it("keeps the page mutation lane through its confirmed snapshot while select remains immediate", async () => {
    const created = (await service.handle(
      "design.page.create",
      { ...params, title: "Checkout" },
      options,
    )) as { page: Snapshot["pages"][number] };
    const host = service as unknown as {
      readDesignSnapshot: (...args: unknown[]) => Promise<Snapshot>;
    };
    const readSnapshot = host.readDesignSnapshot.bind(service);
    let release!: () => void;
    let entered!: () => void;
    let overlapped!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const overlap = new Promise<string>((resolve) => {
      overlapped = () => resolve("overlap");
    });
    let calls = 0;
    const spy = vi
      .spyOn(host, "readDesignSnapshot")
      .mockImplementation(async (...args) => {
        if (++calls === 1) {
          entered();
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        } else overlapped();
        return readSnapshot(...args);
      });
    const first = service.handle(
      "design.page.rename",
      { ...params, pageId: created.page.id, title: "First" },
      options,
    );
    let second: Promise<unknown> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await ready;
      second = service.handle(
        "design.page.rename",
        { ...params, pageId: created.page.id, title: "Second" },
        options,
      );
      const state = await Promise.race([
        overlap,
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve("serialized"), 500);
        }),
      ]);
      expect(state).toBe("serialized");
      expect(
        await service.handle(
          "design.page.select",
          {
            ...params,
            directoryId: initial.directoryId,
            pageId: created.page.id,
          },
          options,
        ),
      ).toEqual({ ok: true });
      release();
      const replies = (await Promise.all([first, second])) as Array<{
        page: Snapshot["pages"][number];
        snapshot: Snapshot;
      }>;
      expect(replies.map((reply) => reply.page.title)).toEqual([
        "First",
        "Second",
      ]);
      for (const reply of replies)
        expect(
          reply.snapshot.pages.find((page) => page.id === created.page.id),
        ).toEqual(reply.page);
    } finally {
      clearTimeout(timer);
      release?.();
      await Promise.allSettled([first, ...(second ? [second] : [])]);
      spy.mockRestore();
    }
  });

  it("keeps select read-class and resolves it while both the directory lease and mutation lane are held", async () => {
    let release!: () => void;
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const held = withDesignDirectoryNameLease(root, initial.directory, () =>
      withDesignWorkspaceMutation(root, async () => {
        entered();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }),
    );
    await ready;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        service.handle(
          "design.page.select",
          {
            ...params,
            directoryId: initial.directoryId,
            pageId: "not_yet_in_catalog",
          },
          options,
        ),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Page select waited on authoring")),
            1_000,
          );
        }),
      ]);
      expect(result).toEqual({ ok: true });
      expect(service.isWriteOp("design.page.select")).toBe(false);
      expect(getDesignPageHint("local-main", root)).toEqual({
        directoryId: initial.directoryId,
        pageId: "not_yet_in_catalog",
      });
    } finally {
      clearTimeout(timer);
      release();
      await held;
    }
  });

  it("validates hint ownership, isolates checkout owners and never uses the hint for writes", async () => {
    const created = (await service.handle(
      "design.page.create",
      params,
      options,
    )) as { page: Snapshot["pages"][number] };
    await service.handle(
      "design.page.select",
      { ...params, directoryId: initial.directoryId, pageId: created.page.id },
      options,
    );
    expect(getDesignPageHint("local-main", root)).toMatchObject({
      pageId: created.page.id,
    });
    expect(getDesignPageHint("other-workspace", root)).toBeNull();
    expect(getDesignPageHint("local-main", root + "-other")).toBeNull();
    await expect(
      service.handle(
        "design.page.select",
        { ...params, directoryId: "design_wrong", pageId: created.page.id },
        options,
      ),
    ).rejects.toThrow(/directory.*not.*registered|directory.*missing/i);
    await expect(
      service.handle(
        "design.frame.create",
        { ...params, title: "Ambiguous" },
        options,
      ),
    ).rejects.toThrow(/pageId required/i);
    await expect(
      service.handle(
        "design.frame.create",
        { ...params, title: "Invalid", pageId: 123 },
        options,
      ),
    ).rejects.toThrow(/pageId|page.*ID|string/i);
  });

  it.each(["constructor", "__proto__"])(
    "rejects the unregistered hint owner %s",
    async (directoryId) => {
      await expect(
        service.handle(
          "design.page.select",
          { ...params, directoryId, pageId: initial.pages[0]!.id },
          options,
        ),
      ).rejects.toThrow(/directory.*not.*registered/i);
      expect(getDesignPageHint("local-main", root)).toBeNull();
    },
  );

  it("exposes the affected frame for structural undo/redo", async () => {
    const created = (await service.handle(
      "design.page.create",
      params,
      options,
    )) as { page: Snapshot["pages"][number] };
    const frame = (await service.handle(
      "design.frame.create",
      { ...params, title: "Home", pageId: created.page.id },
      options,
    )) as { frame: Snapshot["frames"][number] };
    const undo = (await service.handle(
      "design.history.undo",
      params,
      options,
    )) as { historyFrame?: string; snapshot: Snapshot };
    expect(undo.historyFrame).toBe(frame.frame.file);
    expect(undo.snapshot.frames).toEqual([]);
    const redo = (await service.handle(
      "design.history.redo",
      params,
      options,
    )) as { historyFrame?: string; snapshot: Snapshot };
    expect(redo.historyFrame).toBe(frame.frame.file);
    expect(redo.snapshot.frames[0]).toMatchObject({
      file: frame.frame.file,
      pageId: created.page.id,
    });
  });

  it("reads a frame's document with the variant it shows only when it names one", async () => {
    const frame = (await service.handle("design.frame.create", { ...params, title: "Plain" }, options)) as { frame: Snapshot["frames"][number] };
    const plain = (await service.handle("design.frame", { ...params, frame: frame.frame.file }, options)) as { frame: { sourceVersion: string } };
    // A frame that declares no variant renders its defaults; the generation is its source's either way.
    const shown = (await service.handle("design.frame", { ...params, frame: frame.frame.file, variant: "compact" }, options)) as { frame: { sourceVersion: string } };
    expect(shown.frame.sourceVersion).toBe(plain.frame.sourceVersion);
    for (const variant of ["Compact", "default", "a b", 7])
      await expect(service.handle("design.frame", { ...params, frame: frame.frame.file, variant }, options)).rejects.toThrow("variant");
  });

  it("forwards page targets for text frames, duplicates and detach, including transfer history", async () => {
    const created = (await service.handle(
      "design.page.create",
      { ...params, title: "Checkout" },
      options,
    )) as { page: Snapshot["pages"][number] };
    const text = (await service.handle(
      "design.frame.create",
      {
        ...params,
        title: "Label",
        kind: "text",
        textNodeId: "label",
        text: "Hello",
        textFixedSize: false,
        pageId: created.page.id,
      },
      options,
    )) as { frame: Snapshot["frames"][number] };
    expect(text.frame).toMatchObject({
      file: "checkout/label.html",
      pageId: created.page.id,
    });
    const duplicate = (await service.handle(
      "design.frame.duplicate",
      { ...params, frame: text.frame.file, pageId: initial.pages[0]!.id },
      options,
    )) as { frame: Snapshot["frames"][number] };
    expect(duplicate.frame).toMatchObject({
      file: "page-1/label-copy.html",
      pageId: initial.pages[0]!.id,
    });
    const source = (await service.handle(
      "design.frame.create",
      {
        ...params,
        title: "Source",
        kind: "text",
        textNodeId: "source-label",
        text: "Move me",
        pageId: initial.pages[0]!.id,
      },
      options,
    )) as { frame: Snapshot["frames"][number] };
    const sourceRead = (await service.handle(
      "design.frame",
      { ...params, frame: source.frame.file },
      options,
    )) as { frame: { sourceVersion: string } };
    const transfer = (await service.handle(
      "design.node.transfer",
      {
        ...params,
        frame: source.frame.file,
        sourceVersion: sourceRead.frame.sourceVersion,
        nodeId: "source-label",
        pageId: created.page.id,
        x: 0,
        y: 0,
        w: 390,
        h: 844,
        z: 1,
      },
      options,
    )) as { frame: string; snapshot: Snapshot };
    expect(transfer.frame).toMatch(/^checkout\//);
    expect(
      transfer.snapshot.frames.find((frame) => frame.file === transfer.frame),
    ).toMatchObject({ pageId: created.page.id });
    const undo = (await service.handle(
      "design.history.undo",
      params,
      options,
    )) as { historyFrame: string };
    expect(undo.historyFrame).toBe(source.frame.file);
    const redo = (await service.handle(
      "design.history.redo",
      params,
      options,
    )) as { historyFrame: string };
    expect(redo.historyFrame).toBe(transfer.frame);
  });

  it("restores an empty deleted page before its earlier frame lifecycle entries", async () => {
    const created = (await service.handle(
      "design.page.create",
      params,
      options,
    )) as { page: Snapshot["pages"][number] };
    const frame = (await service.handle(
      "design.frame.create",
      { ...params, title: "Home", pageId: created.page.id },
      options,
    )) as { frame: Snapshot["frames"][number] };
    await service.handle(
      "design.frame.delete",
      { ...params, frame: frame.frame.file },
      options,
    );
    await service.handle(
      "design.page.delete",
      { ...params, pageId: created.page.id, expectedFrameIds: [] },
      options,
    );
    const call = (direction: "undo" | "redo") => service.handle(`design.history.${direction}`, params, options);
    const restoredPage = await call("undo") as { historyPageId?: string; snapshot: Snapshot };
    expect(restoredPage.historyPageId).toBe(created.page.id);
    expect(restoredPage.snapshot.pages).toContainEqual(created.page);
    expect(restoredPage.snapshot.frames).toEqual([]);
    expect(existsSync(path.join(root, initial.directory, created.page.folder))).toBe(true);
    expect(await call("undo")).toMatchObject({ historyFrame: frame.frame.file, snapshot: { frames: [{
      file: frame.frame.file, frameId: frame.frame.frameId, pageId: created.page.id,
    }] } });
    expect(existsSync(path.join(root, initial.directory, frame.frame.file))).toBe(true);
    await call("undo"); // Frame creation.
    expect(await call("undo")).toMatchObject({ result: null, snapshot: { pages: initial.pages, frames: [] } });
    await call("redo"); // Page creation.
    await call("redo"); // Frame creation.
    await call("redo"); // Frame deletion.
    expect(await call("redo")).toMatchObject({ result: null, snapshot: { pages: initial.pages, frames: [] } });
    expect(
      existsSync(path.join(root, initial.directory, created.page.folder)),
    ).toBe(false);
  });

  it("preserves semantic history for a frame removed with its page", async () => {
    const created = (await service.handle(
      "design.page.create",
      params,
      options,
    )) as { page: Snapshot["pages"][number] };
    const frame = (await service.handle(
      "design.frame.create",
      {
        ...params,
        title: "Label",
        kind: "text",
        textNodeId: "label",
        text: "Before",
        pageId: created.page.id,
      },
      options,
    )) as { frame: Snapshot["frames"][number] };
    const read = (await service.handle(
      "design.frame",
      { ...params, frame: frame.frame.file },
      options,
    )) as { frame: { sourceVersion: string } };
    await service.handle(
      "design.node.text",
      {
        ...params,
        frame: frame.frame.file,
        sourceVersion: read.frame.sourceVersion,
        nodeId: "label",
        text: "After",
      },
      options,
    );
    await service.handle(
      "design.page.delete",
      {
        ...params,
        pageId: created.page.id,
        expectedFrameIds: [frame.frame.frameId],
      },
      options,
    );
    const source = path.join(root, initial.directory, frame.frame.file);
    const call = (direction: "undo" | "redo") => service.handle(`design.history.${direction}`, params, options);
    expect(await call("undo")).toMatchObject({ historyPageId: created.page.id });
    expect(readFileSync(source, "utf8")).toContain("After");
    expect(await call("undo")).toMatchObject({ historyFrame: frame.frame.file });
    expect(readFileSync(source, "utf8")).toContain("Before");
    await call("redo");
    expect(readFileSync(source, "utf8")).toContain("After");
    expect(await call("redo")).toMatchObject({ result: null, snapshot: { pages: initial.pages, frames: [] } });
    expect(
      existsSync(path.join(root, initial.directory, created.page.folder)),
    ).toBe(false);
    expect(
      existsSync(path.join(root, initial.directory, frame.frame.file)),
    ).toBe(false);
  });
});
