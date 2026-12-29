import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DESIGN_PREVIEW_JOB_TIMEOUT_MS, designCaptureRasterSize, type DesignBatchCaptureRequest, type DesignThumbnailsReply } from "@zeros/protocol/design-capture";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DesignEngine } from "../design-server/engine";
import { configureDesignHost } from "../design-server/host-state";
import { DESIGN_TOOL_INPUTS } from "@zeros/design-runtime/agent-tools";
import type { DesignDirectoryChange, DesignDirectoryChangeReply } from "@zeros/design-runtime/directories";
import { designPreparedFrameKey } from "@zeros/design-runtime/frame-confirm";
import type { DesignPictureHost } from "../design-server/pictures";
import { resolveGitdir } from "../design-server/git-dir";
import { opSettingsResolve, opSettingsWrite } from "../design-server/host/settings-ops";
import { configureDesignFonts, resetDesignFontsForTests } from "@zeros/design-engine/style-fonts";

const KEY = "cloud://11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222";
const admission = { connectionId: "connection", authority: "desktop", authorized: () => true };

describe("the desktop Design engine on a VM checkout", () => {
  let root: string;
  let data: string;
  let engine: DesignEngine;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "design-engine-checkout-"));
    data = await mkdtemp(join(tmpdir(), "design-engine-data-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("-c", "user.email=a@example.com", "-c", "user.name=A", "commit", "-q", "--allow-empty", "-m", "init");
    configureDesignHost({ dataDir: data, checkouts: () => [{ id: KEY, path: root, organizationId: "11111111-1111-4111-8111-111111111111",
      repository: "acme/site", branch: "main", baseBranch: "main" }] });
    engine = new DesignEngine();
  });

  afterEach(async () => {
    configureDesignHost(undefined);
    await rm(root, { recursive: true, force: true });
    await rm(data, { recursive: true, force: true });
  });

  it("resolves ordinary and linked checkouts but refuses a linked .git file", async () => {
    expect(await resolveGitdir(root)).toBe(join(root, ".git"));
    const pointer = join(data, ".git");
    await writeFile(pointer, "gitdir: metadata\n");
    expect(await resolveGitdir(data)).toBe(join(data, "metadata"));
    await rm(pointer);
    await symlink(join(root, ".git"), pointer);
    await expect(resolveGitdir(data)).rejects.toMatchObject({ code: "WORKTREE_NOT_FOUND" });
  });

  it("keeps layered Design settings in dictionaries without inherited keys", () => {
    opSettingsWrite("repo-local", { design: { directory: "First" } }, root);
    opSettingsWrite("workspace-local", { design: { directory: "Second" } }, root);
    const { effective, sources } = opSettingsResolve(root);
    expect(effective.design).toEqual({ directory: "Second" });
    expect(sources["design.directory"]).toBe("workspace-local");
    for (const value of [effective, effective.design, sources]) expect(Object.getPrototypeOf(value)).toBeNull();
  });

  it("initializes, edits and reads the document with the desktop's routes, naming the workspace by its key", async () => {
    const initialized = await engine.handle("design.initialize", { workspaceId: KEY }, admission) as { snapshot: { lint: { workspacePath: string }; directoryId?: string; frames: unknown[] } };
    expect(initialized.snapshot.lint.workspacePath).toBe(KEY);
    expect(initialized.snapshot.directoryId).toMatch(/^design_/);

    const created = await engine.handle("design.frame.create", { workspaceId: KEY, title: "Hero", x: 0, y: 0, w: 640, h: 400, z: 1 }, admission) as
      { snapshot: { frames: { file: string }[] } };
    const file = created.snapshot.frames.map(frame => frame.file).find(name => name.endsWith("hero.html"));
    expect(file).toBeTruthy();
    expect(await readFile(join(root, (initialized.snapshot as { directory?: string }).directory ?? "", file!), "utf8")).toContain("<");

    const navigation = await engine.handle("design.navigation.read", { workspaceId: KEY }, admission) as
      { owner: { workspaceId: string; placement: string; organizationId: string }; catalogRevision: string; directoryId: string; frames?: { file: string }[]; snapshot: { frames: { file: string }[]; lint: { workspacePath: string } } };
    expect(navigation.owner).toMatchObject({ workspaceId: KEY, placement: "cloud" });
    // The canvas opens with this answer, and waits without an error while it names the machine's folder.
    expect(navigation.snapshot.lint.workspacePath).toBe(KEY);

    const prepared = await engine.handle("design.frames.prepare", { workspaceId: KEY, directoryId: navigation.directoryId,
      catalogRevision: navigation.catalogRevision, files: [file!] }, admission) as { frames: { file: string }[] };
    expect(prepared.frames.map(frame => frame.file)).toEqual([file]);

    // What the machine prepared, it confirms without preparing it again.
    const ask = (key: string) => engine.handle("design.frames.confirm", { workspaceId: KEY, directoryId: navigation.directoryId,
      catalogRevision: navigation.catalogRevision, frames: [{ file: file!, key }] }, admission);
    const whole = await engine.handle("design.frames.prepare", { workspaceId: KEY, directoryId: navigation.directoryId, catalogRevision: navigation.catalogRevision,
      files: [file!], surfaceCosts: true, componentOptions: true, includeComponentIdentity: true }, admission) as { frames: Parameters<typeof designPreparedFrameKey>[0][] };
    expect(await ask(designPreparedFrameKey(whole.frames[0]!))).toMatchObject({ confirmed: [file] });
    expect(await ask("another")).toMatchObject({ confirmed: [] });

    const status = await engine.handle("design.status", { workspaceId: KEY }, admission);
    expect(status).toBeTruthy();
  });

  it("reports a Google font that arrived after its frame was answered with the fallback", async () => {
    const fontsReady = vi.fn();
    engine = new DesignEngine({ fontsReady });
    let arrive!: () => void;
    const arrived = new Promise<void>(resolve => { arrive = resolve; });
    configureDesignFonts({ fetch: (async (url: URL) => {
      await arrived;
      return new Response(url.hostname === "fonts.googleapis.com"
        ? "@font-face { font-family: 'Inter'; src: url(https://fonts.gstatic.com/s/inter/v1/latin.woff2) format('woff2'); }" : "font");
    }) as typeof fetch });
    try {
      const call = (op: string, params: Record<string, unknown> = {}) => engine.handle(op, { workspaceId: KEY, ...params }, admission);
      const { snapshot } = await call("design.initialize") as { snapshot: { directory: string } };
      const created = await call("design.frame.create", { title: "Hero" }) as { snapshot: { frames: { file: string }[] } };
      const file = created.snapshot.frames[0]!.file;
      const canvas = join(root, snapshot.directory, "meta/canvas.json");
      await writeFile(canvas, JSON.stringify({ ...JSON.parse(await readFile(canvas, "utf8")), fonts: [{ family: "Inter", provider: "google" }] }));
      const document = join(root, snapshot.directory, file);
      await writeFile(document, (await readFile(document, "utf8")).replace("</body>", "<p style=\"font-family: Inter, serif\">Hello</p></body>"));
      const read = async () => {
        const { directoryId, catalogRevision } = await call("design.navigation.read") as { directoryId: string; catalogRevision: string };
        const { frame } = await call("design.frame", { frame: file }) as { frame: { srcDoc: string } };
        const { frames } = await call("design.frames.prepare", { directoryId, catalogRevision, files: [file], surfaceCosts: true,
          componentOptions: true, includeComponentIdentity: true }) as { frames: Parameters<typeof designPreparedFrameKey>[0][] };
        return { font: frame.srcDoc.includes("@font-face"), key: designPreparedFrameKey(frames[0]!) };
      };
      const fallback = await read();
      expect(fallback.font).toBe(false);
      expect(fontsReady).not.toHaveBeenCalled();
      arrive();
      await vi.waitFor(() => expect(fontsReady).toHaveBeenCalledOnce());
      const shown = await read();
      expect(shown.font).toBe(true);
      expect(shown.key).not.toBe(fallback.key);
    } finally { resetDesignFontsForTests(); }
  });

  it("answers a note and its Undo without reading the frames beside it", async () => {
    type Reply = { page: { id: string }; item: { id: string }; snapshot: { frames: unknown[]; mutationCatalog: { frames: unknown[] }; pages: { id: string; items?: unknown[] }[] } };
    const call = (op: string, params: Record<string, unknown> = {}) =>
      engine.handle(op, { workspaceId: KEY, snapshotMode: "scoped", ...params }, admission) as Promise<Reply>;
    await call("design.initialize");
    const { page } = await call("design.page.create", { title: "Notes" });
    await call("design.frame.create", { title: "Hero", pageId: page.id });
    const put = await call("design.canvas.item.put", { pageId: page.id, item: { kind: "note", x: 0, y: 0, width: 200, height: 80, text: "Later" } });
    const undone = await call("design.history.undo");
    const items = (reply: Reply) => reply.snapshot.pages.find(({ id }) => id === page.id)!.items;
    expect(items(put)).toEqual([put.item]);
    expect(items(undone)).toBeUndefined();
    for (const { snapshot } of [put, undone]) {
      expect(snapshot.frames).toEqual([]);
      expect(snapshot.mutationCatalog.frames.length).toBeGreaterThan(0);
    }
  });

  it("styles a copy independently and restores the exact source on undo", async () => {
    type Reply = { snapshot: { directory: string }; frame: { file: string }; summary: { documentId: string; revision: string } };
    const call = (op: string, params: Record<string, unknown> = {}) =>
      engine.handle(op, { workspaceId: KEY, snapshotMode: "scoped", ...params }, admission) as Promise<Reply>;
    const { directory } = (await call("design.initialize")).snapshot;
    const { file: frame } = (await call("design.frame.create", { title: "Example" })).frame;
    const at = join(root, directory, frame);
    const source = '<!doctype html><html><head><style>[data-oid=title], .note {color:teal}</style></head>' +
      '<body><h1 data-oid="title">Hello</h1></body></html>';
    await writeFile(at, source);
    const { summary } = await call("design.foundation.open", { frame });
    await call("design.transaction.apply", { frame, transaction: { schemaVersion: 1, transactionId: "copy",
      documentId: summary.documentId, baseRevision: summary.revision, actor: { kind: "human", id: "person" },
      intent: "Copy and recolor", createdAt: 1, operations: [
        { operationId: "copy", type: "node.duplicate", nodeId: "title", duplicateNodeId: "second" },
        { operationId: "color", type: "node.set-styles", nodeId: "second", styles: { color: "red" } },
      ] } });
    const saved = await readFile(at, "utf8");
    expect(saved).toContain('[data-oid=title], .note {color:teal}');
    expect(saved).toContain('[data-oid="second"] {color:red}');
    expect(saved).toContain('<h1 data-oid="title">Hello</h1>');
    expect(saved).toContain('<h1 data-oid="second">Hello</h1>');
    await call("design.history.undo");
    expect(await readFile(at, "utf8")).toBe(source);
  });

  it("takes back and brings back one change in each of more frames than it holds open", async () => {
    type Reply = { snapshot: { directory: string }; frame: { file: string }; summary: { documentId: string; revision: string } };
    const call = (op: string, params: Record<string, unknown> = {}) =>
      engine.handle(op, { workspaceId: KEY, snapshotMode: "scoped", ...params }, admission) as Promise<Reply>;
    const { directory } = (await call("design.initialize")).snapshot;
    const files: string[] = [];
    for (let index = 0; index < 20; index += 1) {
      const { file } = (await call("design.frame.create", { title: `Screen ${index}` })).frame;
      files.push(file);
      await writeFile(join(root, directory, file), '<!doctype html>\n<html><head></head><body><h1 data-oid="title">Hello</h1></body></html>\n');
    }
    for (const [index, frame] of files.entries()) {
      const { summary } = await call("design.foundation.open", { frame });
      await call("design.transaction.apply", { frame, transaction: { schemaVersion: 1, transactionId: `change-${index}`,
        documentId: summary.documentId, baseRevision: summary.revision, actor: { kind: "human", id: "person" }, intent: "Color", createdAt: 1,
        operations: [{ operationId: `color-${index}`, type: "node.set-styles", nodeId: "title", styles: { color: "red" } }] } });
    }
    const changed = async () => (await Promise.all(files.map(file => readFile(join(root, directory, file), "utf8")))).filter(source => source.includes("red")).length;
    expect(await changed()).toBe(20);
    for (let index = 0; index < 20; index += 1) await call("design.history.undo");
    expect(await changed()).toBe(0);
    for (let index = 0; index < 20; index += 1) await call("design.history.redo");
    expect(await changed()).toBe(20);
  });

  it("says that a step is lost after an agent changed the frame, and keeps the steps after a shared file changed", async () => {
    type Reply = { snapshot: { directory: string }; frame: { file: string }; summary: { documentId: string; revision: string } };
    const call = (op: string, params: Record<string, unknown> = {}) =>
      engine.handle(op, { workspaceId: KEY, snapshotMode: "scoped", ...params }, admission) as Promise<Reply>;
    const { directory } = (await call("design.initialize")).snapshot;
    const { file } = (await call("design.frame.create", { title: "Screen" })).frame;
    const at = join(root, directory, file), source = () => readFile(at, "utf8");
    await writeFile(at, '<!doctype html>\n<html><head></head><body><h1 data-oid="title">Hello</h1></body></html>\n');
    for (const color of ["red", "green"]) {
      const { summary } = await call("design.foundation.open", { frame: file });
      await call("design.transaction.apply", { frame: file, transaction: { schemaVersion: 1, transactionId: color,
        documentId: summary.documentId, baseRevision: summary.revision, actor: { kind: "human", id: "person" }, intent: "Color", createdAt: 1,
        operations: [{ operationId: color, type: "node.set-styles", nodeId: "title", styles: { color } }] } });
    }
    await writeFile(join(root, directory, "tokens.css"), ":root { --accent: green; }\n");
    await call("design.foundation.open", { frame: file });
    await call("design.history.undo");
    expect(await source()).toContain("red");

    await writeFile(at, (await source()).replace("Hello", "Hello by an agent"));
    await expect(call("design.history.undo")).rejects.toMatchObject({ code: "DESIGN_STEP_LOST" });
    expect(await source()).toMatch(/red.*Hello by an agent/);
  });

  it("switches the active Design directory from the directory menu, keeping the pointer out of the checkout", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" }).toString();
    const first = (await engine.handle("design.initialize", { workspaceId: KEY }, admission) as { snapshot: { directory: string } }).snapshot.directory;
    await cp(join(root, first), join(root, "Second"), { recursive: true });
    const manifest = join(root, "Second", "meta", "design.toml");
    await writeFile(manifest, (await readFile(manifest, "utf8")).replace(/^id = "design_[^"]+"/m, 'id = "design_second0000000000000000"'));
    git("add", "-A");
    git("-c", "user.email=a@example.com", "-c", "user.name=A", "commit", "-q", "-m", "designs");
    const status = git("status", "--porcelain");

    await expect(engine.handle("design.directory.activate", { workspaceId: KEY, directory: "Missing" }, admission)).rejects.toThrow(/does not exist/);
    expect(await engine.handle("design.directory.activate", { workspaceId: KEY, directory: "Second" }, admission)).toEqual({ directory: "Second" });
    const active = async () => (await engine.handle("design.snapshot", { workspaceId: KEY }, admission) as { snapshot: { directory: string } }).snapshot.directory;
    expect(await active()).toBe("Second");
    expect(await engine.handle("design.directory.activate", { workspaceId: KEY, directory: first }, admission)).toEqual({ directory: first });
    expect(await active()).toBe(first);
    expect(git("status", "--porcelain")).toBe(status);
  });

  it("creates, renames, hides and brings back Design folders, and undoes an edit made before the rename", async () => {
    let busy = false;
    configureDesignHost({ dataDir: data, agentsAtWork: () => busy, checkouts: () => [{ id: KEY, path: root, organizationId: "11111111-1111-4111-8111-111111111111",
      repository: "acme/site", branch: "main", baseBranch: "main" }] });
    type Snapshot = { snapshot: { directory: string; directoryId: string; frames: { title: string }[] } };
    const call = <T = Snapshot>(op: string, params: Record<string, unknown> = {}) => engine.handle(op, { workspaceId: KEY, ...params }, admission) as Promise<T>;
    const change = (value: DesignDirectoryChange) => call<DesignDirectoryChangeReply>("design.directory.change", { change: value });
    const { directory: first, directoryId } = (await call("design.initialize")).snapshot;
    await call("design.frame.create", { title: "Hero" });

    const renamed = await change({ kind: "rename", directory: first, name: "Renamed" });
    expect(renamed).toMatchObject({ directory: "Renamed", listing: { directories: ["Renamed"], active: "Renamed", directoryIds: { Renamed: directoryId } } });
    expect((await call("design.snapshot")).snapshot).toMatchObject({ directory: "Renamed", directoryId, frames: [{ title: "Hero" }] });
    expect((await call("design.history.undo")).snapshot.frames).toEqual([]);
    expect((await call("design.history.redo")).snapshot.frames).toMatchObject([{ title: "Hero" }]);

    expect(await change({ kind: "hide", directory: "Renamed" })).toMatchObject({ refused: "last" });
    expect(await change({ kind: "create", directory: "Brand" })).toMatchObject({ directory: "Brand", listing: { active: "Brand" } });
    busy = true;
    expect(await change({ kind: "hide", directory: "Brand" })).toMatchObject({ refused: "busy", listing: { active: "Brand", hidden: [] } });
    busy = false;
    expect(await change({ kind: "hide", directory: "Brand" })).toMatchObject({ listing: { directories: ["Renamed"], hidden: ["Brand"], active: "Renamed" } });
    expect((await call("design.snapshot")).snapshot).toMatchObject({ directory: "Renamed", directoryId });
    const restored = await change({ kind: "restore", directory: "Brand" });
    expect(restored).toMatchObject({ listing: { directories: ["Brand", "Renamed"], hidden: [], active: "Renamed" } });
    expect(await call("design.listDirectories")).toEqual(restored.listing);

    execFileSync("cp", ["-R", join(root, "Renamed"), join(root, "A copy")]);
    expect(await call("design.listDirectories")).toMatchObject({ directories: ["Brand", "Renamed"], hidden: ["A copy"], active: "Renamed" });
    expect((await call("design.frame.create", { title: "Later" })).snapshot).toMatchObject({ directory: "Renamed", directoryId });
    await expect(call("design.directory.activate", { directory: "A copy" })).rejects.toThrow(/same ID as "Renamed"/);
    expect((await change({ kind: "restore", directory: "A copy" })).listing).toMatchObject({ directories: ["A copy", "Brand", "Renamed"], hidden: [], active: "Renamed" });
    await call("design.directory.activate", { directory: "A copy" });
    expect((await call("design.snapshot")).snapshot).toMatchObject({ directory: "A copy", frames: [{ title: "Hero" }] });
  });

  describe("pictures of saved frames", () => {
    const picture = (item: DesignBatchCaptureRequest["items"][number]) => {
      const raster = designCaptureRasterSize(item.viewport, item.maxDimension), bytes = Buffer.alloc(33);
      Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(bytes);
      bytes.writeUInt32BE(raster.width, 16);
      bytes.writeUInt32BE(raster.height, 20);
      return { id: item.id, bytes: Buffer.concat([bytes, Buffer.from("0000000049454e44ae426082", "hex")]) };
    };
    const browser = () => ({
      renderer: vi.fn(async () => "cloud/chromium-1"),
      draw: vi.fn<DesignPictureHost["draw"]>(async () => { throw new Error("Not a group."); }),
      drawBatch: vi.fn<DesignPictureHost["drawBatch"]>(async input => ({ renderer: "cloud/chromium-1", items: input.items.map(picture) })),
      measure: vi.fn<DesignPictureHost["measure"]>(async () => { throw new Error("Not measured."); }),
    });
    /** Three frames, and the request the canvas sends for them. */
    const page = async () => {
      const { directoryId } = (await engine.handle("design.initialize", { workspaceId: KEY }, admission) as { snapshot: { directoryId: string } }).snapshot;
      let frames: { file: string; sourceVersion: string }[] = [];
      for (const title of ["One", "Two", "Three"])
        frames = (await engine.handle("design.frame.create", { workspaceId: KEY, title, x: 0, y: 0, w: 640, h: 400, z: 1 }, admission) as { snapshot: { frames: typeof frames } }).snapshot.frames;
      return { workspaceId: KEY, directoryId, theme: null, colorScheme: "light", maxDimension: 128, frames: frames.map(({ file, sourceVersion }) => ({ file, sourceVersion })) };
    };
    const start = async (host: DesignPictureHost, underPressure = () => false) => {
      await engine.stop();
      engine = new DesignEngine({ pictures: host, underPressure });
    };
    afterEach(() => engine.stop());

    it("draws a group with this VM's browser and answers it from the store the next time", async () => {
      const host = browser(), request = await page();
      await start(host);
      const drawn = await engine.handle("design.thumbnails.render", request, admission) as DesignThumbnailsReply;
      expect(drawn.failed).toEqual([]);
      expect(drawn.pictures.map(({ file, width, height }) => ({ file, width, height }))).toEqual(request.frames.map(({ file }) => ({ file, width: 128, height: 80 })));
      expect(drawn.pipeline).toMatch(/cloud\/chromium-1$/);
      expect(host.drawBatch).toHaveBeenCalledTimes(1);
      expect(await engine.handle("design.thumbnails.render", request, admission)).toMatchObject({ pictures: drawn.pictures });
      expect(host.drawBatch).toHaveBeenCalledTimes(1);
      expect(host.renderer).toHaveBeenCalledTimes(1);

      // An updated browser draws them again.
      const updated = { ...browser(), renderer: vi.fn(async () => "cloud/chromium-2"),
        drawBatch: vi.fn<DesignPictureHost["drawBatch"]>(async input => ({ renderer: "cloud/chromium-2", items: input.items.map(picture) })) };
      await start(updated);
      expect((await engine.handle("design.thumbnails.render", request, admission) as DesignThumbnailsReply).pictures).toHaveLength(3);
      expect(updated.drawBatch).toHaveBeenCalledTimes(1);
    });

    it("lets an agent look at each repository's frames with their real sizes, and without a browser still lists them", async () => {
      const host = browser(), request = await page();
      const { directory } = (await engine.handle("design.snapshot", { workspaceId: KEY }, admission) as { snapshot: { directory: string } }).snapshot;
      const file = request.frames[0]!.file, source = join(root, directory, file);
      await writeFile(source, '<!doctype html><html><body><main data-oid="root"><h1 data-oid="title">One</h1></main></body></html>');
      const look = (input: object, folder = root) => engine.agents.look(DESIGN_TOOL_INPUTS.design_look.parse(input), { conversation: "one", workingFolder: folder });
      const target = `${directory}/${file}`;
      expect((await look({ target })).split("\n").at(-1)).toMatch(/^No sizes: /);

      host.measure.mockResolvedValue({ layers: [["root", 0, 0, 640, 400], ["title", 20, 30, 100, 24]] });
      await start(host);
      expect(await look({ target })).toBe([target, " #root main 0,0 640x400 L1", '  #title h1 20,30 100x24 "One" L1'].join("\n"));
      expect(host.measure).toHaveBeenCalledWith(expect.objectContaining({ width: 640, height: 400 }), expect.anything());
      // With several repositories agents start in the folder above them.
      const below = `${basename(root)}/${target}`;
      expect((await look({ target: below }, dirname(root))).split("\n")[0]).toBe(below);
      expect((await look({ depth: 1 }, dirname(root)))).toBe(`${basename(root)}/${directory}/ +4`);
      expect(host.renderer).toHaveBeenCalledTimes(1);
    });

    it("lets an agent picture a layer with this VM's browser, and says when there is none", async () => {
      const host = browser(), request = await page();
      const { directory } = (await engine.handle("design.snapshot", { workspaceId: KEY }, admission) as { snapshot: { directory: string } }).snapshot;
      const file = request.frames[0]!.file;
      await writeFile(join(root, directory, file), '<!doctype html><html><body><h1 data-oid="title">One</h1></body></html>');
      const target = `${directory}/${file}#title`;
      const take = () => engine.agents.picture(DESIGN_TOOL_INPUTS.design_picture.parse({ target }), { conversation: "one", workingFolder: root });
      await expect(take()).rejects.toMatchObject({ code: "unavailable", target });

      const { bytes } = picture({ id: "one", html: "", viewport: { width: 200, height: 48 }, maxDimension: 200 });
      const png = bytes.toString("base64");
      host.measure.mockResolvedValue({ layers: [["title", 20, 30, 100, 24]], picture: { data: png, width: 200, height: 48, scale: 2 } });
      await start(host);
      expect(await take()).toEqual({ answer: { target, theme: null, width: 200, height: 48, scale: 2 }, png });
      expect(host.measure).toHaveBeenCalledWith(expect.objectContaining({ width: 640, height: 400, picture: { layer: "title", maxSize: 1280 } }), expect.anything());
    });

    it("lets an agent check a frame with this VM's browser, and its file alone without one", async () => {
      const host = browser(), request = await page();
      const { directory } = (await engine.handle("design.snapshot", { workspaceId: KEY }, admission) as { snapshot: { directory: string } }).snapshot;
      const target = `${directory}/${request.frames[0]!.file}`;
      await writeFile(join(root, target), '<!doctype html><html><body><h1 data-oid="title" onclick="go()">One</h1></body></html>');
      const check = async () => {
        const { errors, warnings, findings, note } = await engine.agents.check(DESIGN_TOOL_INPUTS.design_check.parse({ target }), { conversation: "one", workingFolder: root });
        return { errors, warnings, rules: findings.map(({ target, rule }) => `${target} ${rule}`), note };
      };
      expect(await check()).toEqual({ errors: 1, warnings: 0, rules: [`${target}#title no-event-handlers`], note: expect.stringContaining("no browser") });

      host.measure.mockResolvedValue({ layers: [], audit: [{ ruleId: "contrast", oid: "title", message: "Too faint.", fix: "Use a darker color." }] });
      await start(host);
      expect(await check()).toEqual({ errors: 1, warnings: 1, rules: [`${target}#title no-event-handlers`, `${target}#title contrast`], note: undefined });
      expect(host.measure).toHaveBeenCalledWith(expect.objectContaining({ width: 640, height: 400, audit: true }), expect.anything());
    });

    it("lets an agent change frames of a repository as one step in the person's Undo, and shows it the result", async () => {
      const host = browser(), request = await page();
      let { directory } = (await engine.handle("design.snapshot", { workspaceId: KEY }, admission) as { snapshot: { directory: string } }).snapshot;
      const [one, two] = request.frames.map(({ file }) => file) as [string, string];
      for (const file of [one, two]) await writeFile(join(root, directory, file), '<!doctype html><html><body><h1 data-oid="title">Old</h1></body></html>');
      const { bytes } = picture({ id: "one", html: "", viewport: { width: 640, height: 400 }, maxDimension: 640 });
      host.measure.mockResolvedValue({ layers: [["title", 20, 30, 100, 24]], audit: [], picture: { data: bytes.toString("base64"), width: 640, height: 400, scale: 1 } });
      await start(host);
      // With several repositories agents start in the folder above them.
      const at = (file: string) => `${basename(root)}/${directory}/${file}`;
      const agent = { conversation: "one", workingFolder: dirname(root), turn: "turn-1", assertCurrent: () => {} };
      const input = DESIGN_TOOL_INPUTS.design_change.parse({ edits: [one, two].map(file => ({ target: `${at(file)}#title`, text: "New" })) });
      const words = async () => (await Promise.all([one, two].map(file => readFile(join(root, directory, file), "utf8")))).map(source => />(Old|New)</.exec(source)?.[1]);

      await expect(engine.agents.change(input, agent)).rejects.toMatchObject({ code: "look_first" });
      const { answer, pngs } = await engine.agents.change(input, agent);
      expect(answer).toMatchObject({ turn: "turn-1", skipped: [], findings: [], pictures: [{ target: at(one), width: 640, height: 400 }, { target: at(two) }] });
      expect(pngs).toEqual([bytes.toString("base64"), bytes.toString("base64")]);
      expect(await words()).toEqual(["New", "New"]);
      expect((await engine.agents.change(input, agent)).answer).toMatchObject({ change: answer.change, repeated: true });

      const person = (op: string) => engine.handle(op, { workspaceId: KEY }, admission);
      await person("design.history.undo");
      expect(await words()).toEqual(["Old", "Old"]);
      await person("design.history.redo");
      expect(await words()).toEqual(["New", "New"]);
      await engine.handle("design.directory.change", { workspaceId: KEY, change: { kind: "rename", directory, name: "Renamed" } }, admission);
      directory = "Renamed";
      await engine.agents.change(DESIGN_TOOL_INPUTS.design_change.parse({ undo: answer.change }), agent);
      expect(await words()).toEqual(["Old", "Old"]);
    });

    it("answers large pictures a few at a time, so an edit's answer never waits long behind them", async () => {
      const host = browser(), request = await page();
      const filler = Buffer.alloc(600_000);
      host.drawBatch.mockImplementation(async input => ({ renderer: "cloud/chromium-1", items: input.items.map(item => {
        const { id, bytes } = picture(item);
        return { id, bytes: Buffer.concat([bytes.subarray(0, 33), filler, bytes.subarray(33)]) };
      }) }));
      await start(host);
      let frames = request.frames;
      for (let left = 3; left > 0; left--) {
        const reply = await engine.handle("design.thumbnails.render", { ...request, frames }, admission) as DesignThumbnailsReply;
        expect(reply.pictures).toHaveLength(1);
        expect(reply.deferred).toHaveLength(left - 1);
        frames = reply.deferred;
      }
      // Pictures left out of a reply are answered from the store.
      expect(host.drawBatch).toHaveBeenCalledTimes(1);
    });

    it("runs and cancels a job of a desktop whose clock is minutes away", async () => {
      const host = browser(), request = await page();
      await start(host);
      for (const [index, minutes] of [-10, 10].entries()) {
        const job = { jobId: `00000000-0000-4000-8000-00000000000${index}`, deadline: Date.now() + minutes * 60_000 + DESIGN_PREVIEW_JOB_TIMEOUT_MS };
        expect((await engine.handle("design.thumbnails.render", { ...request, ...job }, admission) as DesignThumbnailsReply).pictures).toHaveLength(3);
      }
      const job = { jobId: "00000000-0000-4000-8000-000000000009", deadline: Date.now() - 600_000 };
      const aborted = new Promise<void>(resolve => {
        host.drawBatch.mockImplementationOnce((_input, signal) => new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => { resolve(); reject(signal.reason); }, { once: true });
        }));
      });
      const running = engine.handle("design.thumbnails.render", { ...request, colorScheme: "dark", ...job }, admission);
      const failed = expect(running).rejects.toThrow(/cancelled/);
      await vi.waitFor(() => expect(host.drawBatch).toHaveBeenCalledTimes(2));
      expect(await engine.handle("design.preview.cancel", { workspaceId: KEY, directoryId: request.directoryId, ...job }, admission)).toEqual({ settled: true });
      await Promise.all([aborted, failed]);
    });

    it("lets a group wait while the machine is short of memory", async () => {
      const host = browser(), request = await page();
      let short = true;
      const asked = vi.fn(() => short);
      await start(host, asked);
      const running = engine.handle("design.thumbnails.render", request, admission) as Promise<DesignThumbnailsReply>;
      await vi.waitFor(() => expect(asked.mock.calls.length).toBeGreaterThan(1));
      expect(host.drawBatch).not.toHaveBeenCalled();
      short = false;
      expect((await running).pictures).toHaveLength(3);
    });

    it("draws nothing without a browser and tries again after one that did not start", async () => {
      const request = await page();
      await expect(engine.handle("design.thumbnails.render", request, admission)).rejects.toThrow(/No qualified Design capture host/);
      const host = browser();
      host.renderer.mockRejectedValueOnce(new Error("Cloud Computer needs Chromium."));
      await start(host);
      await expect(engine.handle("design.thumbnails.render", request, admission)).rejects.toThrow(/needs Chromium/);
      expect((await engine.handle("design.thumbnails.render", request, admission) as DesignThumbnailsReply).pictures).toHaveLength(3);
    });
  });

  it("refuses a workspace the VM does not serve", async () => {
    await expect(engine.handle("design.snapshot", { workspaceId: "cloud://11111111-1111-4111-8111-111111111111/33333333-3333-4333-8333-333333333333" }, admission))
      .rejects.toThrow();
  });
});
