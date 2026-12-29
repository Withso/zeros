import type { DesignContextReference } from "@zeros/protocol/design-context";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { designCaptureRasterSize } from "@zeros/protocol/design-capture";
import { DesignCaptureAdmission } from "../../design/capture-admission";
import { startDesignCaptureService } from "../../design/capture-service";
import { setDesignCaptureConfig } from "../../design/capture-client";
import { WorkspaceService } from "../service";
import { closeState, createWorkspace, setStateRootForTesting } from "../../git";
import { getWorkspaceById } from "../../git/state";
import { designDirectoryNameFor } from "../../design/directory-registry";
import { resetWorkspaceDesignApisForTests } from "../../design/design-api";

describe("Design in the shared workbench", () => {
  let root: string;
  let service: WorkspaceService;
  let workspace: Awaited<ReturnType<typeof createWorkspace>>;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "zeros-design-workbench-"));
    setStateRootForTesting(path.join(root, "state"));
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.name", "Test");
    git(root, "config", "user.email", "test@example.com");
    await writeFile(path.join(root, "code.txt"), "Code one\n");
    git(root, "add", "code.txt");
    git(root, "commit", "-qm", "Initial");
    workspace = await createWorkspace({
      repoRoot: root,
      repoSlug: "workbench",
      kind: "code",
    });
    service = new WorkspaceService(root);
  });

  afterEach(async () => {
    setDesignCaptureConfig(undefined);
    resetWorkspaceDesignApisForTests();
    closeState();
    await rm(root, { recursive: true, force: true });
  });

  it("remaps styles for a whole frame and keeps the original exact through undo", async () => {
    const call = (op: string, params: object = {}) =>
      service.handle(op, { workspaceId: workspace.workspaceId, ...params }, { hostLocalResources: true }) as
        Promise<{ snapshot: { directory: string }; frame: { file: string } }>;
    const { directory } = (await call("design.initialize")).snapshot;
    const at = (file: string) => path.join(workspace.path, directory, file);
    const { file } = (await call("design.frame.create", { title: "Original" })).frame;
    const source = '<!doctype html><html><head><style>[data-oid=card] b[data-oid=title]{color:teal}</style></head>' +
      '<body><section data-oid="card"><b data-oid="title">One</b></section></body></html>';
    await writeFile(at(file), source);
    const { frame } = await call("design.frame.duplicate", { frame: file });
    const copy = await readFile(at(frame.file), "utf8");
    const ids = [...copy.split("<body>").at(-1)!.matchAll(/data-oid="([^"]+)"/g)].map(match => match[1]);
    const [card, title] = ids.slice(-2);
    expect(card).not.toBe("card");
    expect(title).not.toBe("title");
    expect(copy).toContain(`[data-oid="${card}"] b[data-oid="${title}"]{color:teal}`);
    await call("design.history.undo");
    expect(await readFile(at(file), "utf8")).toBe(source);
  });

  it("renders batch thumbnails of saved frames through the capture host for Local callers only", async () => {
    const params = { workspaceId: workspace.workspaceId };
    expect(service.isWriteOp("design.thumbnails.render")).toBe(false);
    expect(service.isRemoteAllowed("design.thumbnails.render")).toBe(false);
    expect(service.lifecycleMutationWorkspaceId("design.thumbnails.render", params)).toBe(workspace.workspaceId);
    await service.handle("design.initialize", params);
    const created = await service.handle("design.frame.create", { ...params, title: "Thumbnail" }) as { frame: { file: string } };
    const snapshot = await service.handle("design.snapshot", params) as {
      snapshot: { directoryId: string; frames: { file: string; sourceVersion: string }[] };
    };
    const frame = snapshot.snapshot.frames.find((candidate) => candidate.file === created.frame.file)!;
    const renderBatch = vi.fn(async (request: { items: Array<{ id: string; viewport: { width: number; height: number }; maxDimension: number }> }) => ({
      renderer: "batch-fixture",
      items: request.items.map((item) => {
        const raster = designCaptureRasterSize(item.viewport, item.maxDimension);
        const bytes = Buffer.alloc(36);
        Buffer.from("89504e470d0a1a0a", "hex").copy(bytes);
        Buffer.from("0000000049454e44ae426082", "hex").copy(bytes, 24);
        bytes.write("IHDR", 12); bytes.writeUInt32BE(raster.width, 16); bytes.writeUInt32BE(raster.height, 20);
        return { id: item.id, bytes };
      }),
    }));
    const capture = await startDesignCaptureService(vi.fn(), new DesignCaptureAdmission(), renderBatch);
    setDesignCaptureConfig(capture);
    const input = { ...params, directoryId: snapshot.snapshot.directoryId, theme: null, colorScheme: "light", maxDimension: 128,
      frames: [{ file: frame.file, sourceVersion: frame.sourceVersion }] };
    try {
      await expect(service.handle("design.thumbnails.render", input, { remote: true }))
        .rejects.toMatchObject({ code: "REMOTE_RESTRICTED" });
      const reply = await service.handle("design.thumbnails.render", input);
      expect(reply).toMatchObject({ pipeline: "thumbnails-2:batch-fixture", stale: [], failed: [],
        pictures: [{ file: frame.file, sourceVersion: frame.sourceVersion, mimeType: "image/png" }] });
      expect(JSON.stringify(reply)).not.toContain(capture.token);
      expect(JSON.stringify(reply)).not.toContain(root);
      expect(renderBatch).toHaveBeenCalledOnce();
      // The picture is kept: a read at open returns it without drawing.
      const { frames: _frames, ...read } = input;
      expect(service.isWriteOp("design.thumbnails.read")).toBe(false);
      expect(service.isRemoteAllowed("design.thumbnails.read")).toBe(false);
      expect(service.lifecycleMutationWorkspaceId("design.thumbnails.read", params)).toBeNull();
      await expect(service.handle("design.thumbnails.read", { ...read, frames: [{ file: frame.file }] }, { remote: true }))
        .rejects.toMatchObject({ code: "REMOTE_RESTRICTED" });
      await expect(service.handle("design.thumbnails.read", { ...read, frames: [{ file: frame.file }] })).resolves.toMatchObject({
        pipeline: "thumbnails-2:batch-fixture", missing: [], deferred: [],
        pictures: [{ file: frame.file, sourceVersion: frame.sourceVersion, pipeline: "thumbnails-2:batch-fixture" }],
      });
      expect(renderBatch).toHaveBeenCalledOnce();
    } finally {
      await capture.stop();
    }
  });

  it("renders a canvas preview of the saved frame through the capture host, refusing stale versions without one", async () => {
    const params = { workspaceId: workspace.workspaceId };
    await service.handle("design.initialize", params);
    const created = await service.handle("design.frame.create", { ...params, title: "Preview" }) as { frame: { file: string } };
    const snapshot = await service.handle("design.snapshot", params) as {
      snapshot: { frames: { file: string; sourceVersion: string; width: number; height: number }[] };
    };
    const frame = snapshot.snapshot.frames.find((candidate) => candidate.file === created.frame.file)!;
    // Transport fixture: a PNG header of the requested raster size.
    const render = vi.fn(async (input: { width: number; height: number; layoutViewport?: unknown; maxDimension?: number }) => {
      const bytes = Buffer.alloc(24);
      Buffer.from("89504e470d0a1a0a", "hex").copy(bytes);
      bytes.write("IHDR", 12); bytes.writeUInt32BE(input.width, 16); bytes.writeUInt32BE(input.height, 20);
      return { bytes, renderer: "transport-fixture" };
    });
    const capture = await startDesignCaptureService(render);
    setDesignCaptureConfig(capture);
    const input = { ...params, frame: frame.file, sourceVersion: frame.sourceVersion, theme: null, maxDimension: 256 };
    try {
      const result = await service.handle("design.preview", input) as {
        sourceVersion: string; width: number; height: number; data: string;
      };
      const longest = Math.max(frame.width, frame.height);
      expect(result).toMatchObject({ sourceVersion: frame.sourceVersion, theme: null, mimeType: "image/png",
        width: Math.round((frame.width * 256) / longest), height: Math.round((frame.height * 256) / longest) });
      expect(render).toHaveBeenCalledOnce();
      expect(render.mock.calls[0]![0]).toMatchObject({ layoutViewport: { width: frame.width, height: frame.height }, maxDimension: 256 });
      expect(JSON.stringify(result)).not.toContain(capture.token);
      expect(JSON.stringify(result)).not.toContain(root);
      await expect(service.handle("design.preview", { ...input, sourceVersion: "0".repeat(24) }))
        .resolves.toEqual({ stale: true, sourceVersion: frame.sourceVersion });
      await expect(service.handle("design.preview", { ...input, maxDimension: 4096 })).rejects.toThrow();
      await expect(service.handle("design.preview", { ...input, url: "https://example.test" })).rejects.toThrow();
      await expect(service.handle("design.preview", { ...input, workspaceId: "unknown" })).rejects.toThrow();
      expect(render).toHaveBeenCalledOnce();
    } finally { setDesignCaptureConfig(undefined); await capture.stop(); }
  });

  it("moves several canvas frames in one write and one undo step, refusing a stale gesture", async () => {
    const params = { workspaceId: workspace.workspaceId };
    await service.handle("design.initialize", params);
    const files: string[] = [];
    for (const title of ["Alpha", "Beta", "Gamma"])
      files.push(((await service.handle("design.frame.create", { ...params, title })) as { frame: { file: string } }).frame.file);
    type Frames = { snapshot: { frames: { file: string; x: number; y: number; width: number; height: number; z: number }[] } };
    const geometryOf = (snapshot: Frames, file: string) => {
      const frame = snapshot.snapshot.frames.find((candidate) => candidate.file === file)!;
      return { x: frame.x, y: frame.y, w: frame.width, h: frame.height, z: frame.z };
    };
    const before = (await service.handle("design.snapshot", params)) as Frames;
    const moves = files.slice(0, 2).map((file) => {
      const from = geometryOf(before, file);
      return { frame: file, from, to: { ...from, x: from.x + 100, y: from.y + 50 } };
    });
    const moved = (await service.handle("design.frames.move", { ...params, moves })) as Frames;
    for (const move of moves) expect(geometryOf(moved, move.frame)).toEqual(move.to);
    expect(geometryOf(moved, files[2]!)).toEqual(geometryOf(before, files[2]!));
    // One undo step restores every frame of the move; redo replays it.
    const undone = (await service.handle("design.history.undo", params)) as Frames;
    for (const move of moves) expect(geometryOf(undone, move.frame)).toEqual(move.from);
    const redone = (await service.handle("design.history.redo", params)) as Frames;
    for (const move of moves) expect(geometryOf(redone, move.frame)).toEqual(move.to);
    // A gesture measured before that move is stale and moves nothing.
    await expect(service.handle("design.frames.move", { ...params, moves })).rejects.toThrow(/moved or changed/);
    const after = (await service.handle("design.snapshot", params)) as Frames;
    for (const move of moves) expect(geometryOf(after, move.frame)).toEqual(move.to);
    await expect(service.handle("design.frames.move", { ...params, moves: [moves[0], moves[0]] })).rejects.toThrow();
  });

  it("takes back and brings back one change in each of more frames than it holds open", async () => {
    const call = (op: string, params: object = {}) =>
      service.handle(op, { workspaceId: workspace.workspaceId, snapshotMode: "scoped", ...params }, { hostLocalResources: true }) as Promise<any>;
    const { directory } = (await call("design.initialize")).snapshot;
    const files: string[] = [];
    for (let index = 0; index < 20; index += 1) {
      const file: string = (await call("design.frame.create", { title: `Screen ${index}` })).frame.file;
      files.push(file);
      await writeFile(path.join(workspace.path, directory, file), '<!doctype html>\n<html><head></head><body><h1 data-oid="title">Hello</h1></body></html>\n');
    }
    for (const [index, file] of files.entries()) {
      const { summary } = await call("design.foundation.open", { frame: file });
      await call("design.transaction.apply", { frame: file, transaction: { schemaVersion: 1, transactionId: `change-${index}`,
        documentId: summary.documentId, baseRevision: summary.revision, actor: { kind: "human", id: "person" }, intent: "Color", createdAt: 1,
        operations: [{ operationId: `color-${index}`, type: "node.set-styles", nodeId: "title", styles: { color: "red" } }] } });
    }
    const changed = async () => (await Promise.all(files.map((file) => readFile(path.join(workspace.path, directory, file), "utf8")))).filter((source) => source.includes("red")).length;
    expect(await changed()).toBe(20);
    for (let index = 0; index < 20; index += 1) await call("design.history.undo");
    expect(await changed()).toBe(0);
    for (let index = 0; index < 20; index += 1) await call("design.history.redo");
    expect(await changed()).toBe(20);
  });

  describe("undo of a step whose frame changed since", () => {
    const call = (op: string, params: object = {}) =>
      service.handle(op, { workspaceId: workspace.workspaceId, snapshotMode: "scoped", ...params }, { hostLocalResources: true }) as Promise<any>;
    let directory: string;
    let steps: number;
    const source = (file: string) => path.join(workspace.path, directory, file);
    const size = async (file: string) => /font-size: ?(\w+)/.exec(await readFile(source(file), "utf8"))?.[1] ?? null;
    const frame = async (title: string): Promise<string> => {
      const { file } = (await call("design.frame.create", { title })).frame;
      await writeFile(source(file), '<!doctype html>\n<html><head></head><body><h1 data-oid="title">Hello</h1><p data-oid="text">Words</p></body></html>\n');
      return file;
    };
    const resize = async (file: string, value: string) => {
      const { summary } = await call("design.foundation.open", { frame: file });
      steps += 1;
      await call("design.transaction.apply", { frame: file, transaction: { schemaVersion: 1, transactionId: `size-${steps}`,
        documentId: summary.documentId, baseRevision: summary.revision, actor: { kind: "human", id: "person" }, intent: "Size", createdAt: steps * 10_000,
        operations: [{ operationId: `size-${steps}`, type: "node.set-styles", nodeId: "title", styles: { "font-size": value } }] } });
    };

    beforeEach(async () => {
      steps = 0;
      ({ directory } = (await call("design.initialize")).snapshot);
    });

    it("says once that its steps are lost and changes nothing, before it goes on to another frame", async () => {
      const other = await frame("Other"), edited = await frame("Edited");
      await resize(other, "11px");
      await resize(edited, "20px");
      await resize(edited, "24px");
      await writeFile(source(edited), (await readFile(source(edited), "utf8")).replace("Words", "Words by an agent"));

      await expect(call("design.history.undo")).rejects.toMatchObject({ code: "DESIGN_STEP_LOST", message: "This frame was changed outside the canvas since then." });
      expect([await size(other), await size(edited)]).toEqual(["11px", "24px"]);

      expect(await call("design.history.undo")).toMatchObject({ historyFrame: other });
      expect([await size(other), await size(edited)]).toEqual([null, "24px"]);
      expect(await readFile(source(edited), "utf8")).toContain("Words by an agent");

      await writeFile(source(other), (await readFile(source(other), "utf8")).replace("Words", "More by an agent"));
      await expect(call("design.history.redo")).rejects.toMatchObject({ code: "DESIGN_STEP_LOST" });
      expect(await call("design.history.redo")).toMatchObject({ result: null });
      expect(await size(other)).toBeNull();
    });

    it("keeps the steps when only its place or a shared file changed", async () => {
      const file = await frame("Moved");
      await writeFile(source("tokens.css"), ":root { --accent: blue; }\n");
      await resize(file, "20px");
      const { x, y, width: w, height: h, z } = (await call("design.snapshot")).snapshot.frames.find((candidate: { file: string }) => candidate.file === file);
      await call("design.frames.move", { moves: [{ frame: file, from: { x, y, w, h, z }, to: { x: x + 500, y, w, h, z } }] });
      await resize(file, "30px");
      await writeFile(source("tokens.css"), ":root { --accent: green; }\n");
      await call("design.foundation.open", { frame: file });

      const sizes: (string | null)[] = [];
      for (const direction of ["undo", "undo", "undo", "redo", "redo", "redo"]) {
        await call(`design.history.${direction}`);
        sizes.push(await size(file));
      }
      expect(sizes).toEqual(["20px", "20px", null, "20px", "20px", "30px"]);
      expect(await readFile(source("tokens.css"), "utf8")).toContain("green");
    });
  });

  it("stores per-page stacking above the old 256 bound and clamps only past the page cap", async () => {
    const params = { workspaceId: workspace.workspaceId };
    await service.handle("design.initialize", params);
    const { frame } = (await service.handle("design.frame.create", { ...params, title: "Top" })) as { frame: { file: string } };
    type Geometry = { geometry: { z: number }; snapshot: { frames: { file: string; x: number; y: number; width: number; height: number; z: number }[] } };
    const update = (z: number) => service.handle("design.canvas.update", { ...params, frame: frame.file, x: 0, y: 0, w: 400, h: 300, z }) as Promise<Geometry>;
    expect((await update(900)).geometry.z).toBe(900);
    const clamped = await update(5_000);
    expect(clamped.geometry.z).toBe(1_000);
    expect(clamped.snapshot.frames.find((candidate) => candidate.file === frame.file)!.z).toBe(1_000);
    const from = { x: 0, y: 0, w: 400, h: 300, z: 1_000 };
    await service.handle("design.frames.move", { ...params, moves: [{ frame: frame.file, from, to: { ...from, x: 10 } }] });
    await expect(service.handle("design.frames.move", {
      ...params, moves: [{ frame: frame.file, from: { ...from, x: 10 }, to: { ...from, z: 1_001 } }],
    })).rejects.toThrow();
  });

  it("initializes and edits Design without changing presentation, HEAD or the index", async () => {
    const beforeHead = git(workspace.path, "rev-parse", "HEAD");
    const beforeIndex = git(workspace.path, "write-tree");
    const params = { workspaceId: workspace.workspaceId };
    await expect(
      service.handle("design.initialize", params),
    ).resolves.toMatchObject({ snapshot: { frames: [] } });
    expect(getWorkspaceById(workspace.workspaceId)?.kind).toBe("code");
    const created = (await service.handle("design.frame.create", {
      ...params,
      title: "Shared canvas",
    })) as { frame: { file: string } };
    await expect(service.handle("design.save", params)).resolves.toEqual({
      ok: true,
    });
    expect(git(workspace.path, "rev-parse", "HEAD")).toBe(beforeHead);
    expect(git(workspace.path, "write-tree")).toBe(beforeIndex);
    expect(
      await readFile(
        path.join(
          workspace.path,
          designDirectoryNameFor(workspace.path),
          created.frame.file,
        ),
        "utf8",
      ),
    ).toContain("Shared canvas");
    await expect(
      service.handle("file.write", {
        ...params,
        path: `${designDirectoryNameFor(workspace.path)}/${created.frame.file}`,
        content: '<main data-oid="screen">Native edit</main>',
      }),
    ).resolves.toMatchObject({ kind: "success" });
    expect(git(workspace.path, "rev-parse", "HEAD")).toBe(beforeHead);
    expect(git(workspace.path, "write-tree")).toBe(beforeIndex);
  });

  it("preserves the local primary checkout's existing Design restriction", async () => {
    await expect(service.handle("design.initialize", { workspaceId: "local-main" }))
      .rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("commits the staged Code and Design snapshot while retaining later edits", async () => {
    const params = { workspaceId: workspace.workspaceId };
    await service.handle("design.initialize", params);
    const first = (await service.handle("design.frame.create", {
      ...params,
      title: "First",
    })) as { frame: { file: string } };
    const directory = designDirectoryNameFor(workspace.path);
    await writeFile(path.join(workspace.path, "code.txt"), "Code two\n");
    await service.handle("git.stage", {
      ...params,
      paths: [directory, "code.txt"],
    });
    const stagedTree = git(workspace.path, "write-tree");
    const later = (await service.handle("design.frame.create", {
      ...params,
      title: "Later",
    })) as { frame: { file: string } };
    await writeFile(path.join(workspace.path, "code.txt"), "Code three\n");
    await service.handle("design.save", params);
    expect(git(workspace.path, "write-tree")).toBe(stagedTree);
    await service.handle("git.commit", {
      ...params,
      message: "Code and Design",
    });
    expect(git(workspace.path, "rev-parse", "HEAD^{tree}")).toBe(stagedTree);
    expect(git(workspace.path, "show", "HEAD:code.txt")).toBe("Code two");
    expect(
      git(workspace.path, "show", `HEAD:${directory}/${first.frame.file}`),
    ).toContain("First");
    expect(
      await readFile(
        path.join(workspace.path, directory, later.frame.file),
        "utf8",
      ),
    ).toContain("Later");
    expect(git(workspace.path, "diff", "--name-only")).toContain("code.txt");
    expect(git(workspace.path, "diff", "--cached", "--name-only")).toBe("");
    await expect(
      service.handle("git.discard", { ...params, paths: [directory] }),
    ).resolves.toEqual({ ok: true });
    expect(git(workspace.path, "diff", "--name-only")).toBe("code.txt");
    expect(await readFile(path.join(workspace.path, "code.txt"), "utf8")).toBe("Code three\n");
    expect(git(workspace.path, "rev-parse", "HEAD^{tree}")).toBe(stagedTree);
  });

  it("unstages Design without changing authored files or unrelated staged Code", async () => {
    const params = { workspaceId: workspace.workspaceId };
    await service.handle("design.initialize", params);
    const directory = designDirectoryNameFor(workspace.path);
    await writeFile(path.join(workspace.path, "code.txt"), "Staged code\n");
    await service.handle("git.stage", {
      ...params,
      paths: [directory, "code.txt"],
    });
    await service.handle("git.unstage", { ...params, paths: [directory] });
    expect(git(workspace.path, "diff", "--cached", "--name-only")).toBe(
      "code.txt",
    );
    expect(
      await readFile(
        path.join(workspace.path, directory, "meta/design.toml"),
        "utf8",
      ),
    ).toContain('format = "zeros-design"');
  });

  it("keeps initialization local, lifecycle gated, and idempotent", async () => {
    const params = { workspaceId: workspace.workspaceId };
    expect(service.isWriteOp("design.initialize")).toBe(true);
    expect(service.isRemoteAllowed("design.initialize")).toBe(false);
    expect(
      service.lifecycleMutationWorkspaceId("design.initialize", params),
    ).toBe(workspace.workspaceId);
    await expect(
      service.handle("design.initialize", params, { remote: true }),
    ).rejects.toMatchObject({ code: "REMOTE_RESTRICTED" });
    await service.handle("design.initialize", params);
    const frame = (await service.handle("design.frame.create", {
      ...params,
      title: "Keep me",
    })) as { frame: { file: string } };
    await expect(
      service.handle("design.initialize", params),
    ).resolves.toMatchObject({
      snapshot: {
        frames: [expect.objectContaining({ file: frame.frame.file })],
      },
    });
  });

  it("rejects an edit addressed to an old directory identity without changing the document", async () => {
    const params = { workspaceId: workspace.workspaceId };
    const { snapshot } = (await service.handle(
      "design.initialize",
      params,
    )) as { snapshot: { directoryId: string } };
    await expect(
      service.handle("design.frame.create", {
        ...params,
        directoryId: "replaced-directory",
        title: "Wrong target",
      }),
    ).rejects.toThrow("directory changed");
    await expect(
      service.handle("design.snapshot", params),
    ).resolves.toMatchObject({
      snapshot: { directoryId: snapshot.directoryId, frames: [] },
    });
    await expect(
      service.handle("design.frame.create", {
        ...params,
        directoryId: snapshot.directoryId,
        title: "Current target",
      }),
    ).resolves.toMatchObject({ frame: { title: "Current target" } });
  });
  it("keeps context reads observational and reports stale and deleted frames", async () => {
    const params = { workspaceId: workspace.workspaceId };
    await service.handle("design.initialize", params);
    const created = (await service.handle("design.frame.create", {
      ...params,
      title: "Reference",
    })) as { frame: { file: string } };
    const { reference } = (await service.handle("design.context.create", {
      ...params,
      frame: created.frame.file,
    })) as { reference: DesignContextReference };
    const before = git(workspace.path, "status", "--porcelain");
    await expect(
      service.handle("design.context.inspect", { ...params, reference }),
    ).resolves.toMatchObject({
      status: "ready",
      source: expect.stringContaining("Reference"),
    });
    expect(git(workspace.path, "status", "--porcelain")).toBe(before);
    await expect(
      service.handle("design.context.inspect", {
        ...params,
        reference: { ...reference, directoryId: "other" },
      }),
    ).resolves.toMatchObject({ status: "wrong-directory" });
    await expect(
      service.handle("design.context.inspect", {
        ...params,
        reference: { ...reference, workspaceId: "other" },
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await service.handle("design.canvas.update", {
      ...params,
      frame: created.frame.file,
      x: 0,
      y: 0,
      w: 777,
      h: 333,
      z: 0,
    });
    await expect(
      service.handle("design.context.inspect", { ...params, reference }),
    ).resolves.toMatchObject({ status: "stale" });
    await service.handle("design.frame.delete", {
      ...params,
      frame: created.frame.file,
    });
    await expect(
      service.handle("design.context.inspect", { ...params, reference }),
    ).resolves.toMatchObject({ status: "missing" });
  });

  it("pauses before parsing a conflicted manifest and recovers after cancellation", async () => {
    const params = { workspaceId: workspace.workspaceId };
    await service.handle("design.initialize", params);
    const directory = designDirectoryNameFor(workspace.path);
    await service.handle("git.stage", { ...params, paths: [directory] });
    await service.handle("git.commit", { ...params, message: "Design base" });
    const branch = git(workspace.path, "branch", "--show-current");
    const manifestPath = path.join(workspace.path, directory, "meta/design.toml");
    const base = await readFile(manifestPath, "utf8");
    git(workspace.path, "checkout", "-qb", "conflicting-design");
    await writeFile(manifestPath, "# theirs\n" + base);
    git(workspace.path, "add", directory);
    git(workspace.path, "commit", "-qm", "Theirs");
    git(workspace.path, "checkout", "-q", branch);
    await writeFile(manifestPath, "# ours\n" + base);
    git(workspace.path, "add", directory);
    git(workspace.path, "commit", "-qm", "Ours");
    expect(() => git(workspace.path, "merge", "conflicting-design")).toThrow();
    const conflicted = await readFile(manifestPath, "utf8");
    expect(conflicted).toContain("<<<<<<<");
    await expect(
      service.handle("design.status", params),
    ).resolves.toMatchObject({
      operation: "merge",
      conflicts: [`${directory}/meta/design.toml`],
    });
    await expect(service.handle("design.snapshot", params)).rejects.toThrow(
      "Design is paused",
    );
    await expect(
      service.handle("design.frame.create", { ...params, title: "Blocked" }),
    ).rejects.toThrow("Design is paused");
    expect(await readFile(manifestPath, "utf8")).toBe(conflicted);
    await service.handle("git.abort", params);
    await expect(service.handle("design.status", params)).resolves.toEqual({
      operation: null,
      conflicts: [],
    });
    await expect(
      service.handle("design.snapshot", params),
    ).resolves.toMatchObject({ snapshot: { frames: [] } });
  });

  it("refuses a partial first Design commit until its metadata is staged", async () => {
    const params = { workspaceId: workspace.workspaceId };
    await service.handle("design.initialize", params);
    const directory = designDirectoryNameFor(workspace.path);
    await service.handle("git.stage", {
      ...params,
      paths: [`${directory}/tokens.css`],
    });
    const head = git(workspace.path, "rev-parse", "HEAD");
    const index = git(workspace.path, "write-tree");
    await expect(
      service.handle("git.commit", { ...params, message: "Incomplete" }),
    ).rejects.toThrow("meta/design.toml");
    expect(git(workspace.path, "rev-parse", "HEAD")).toBe(head);
    expect(git(workspace.path, "write-tree")).toBe(index);
  });

  it("commits valid staged Design even when a later external draft needs repair", async () => {
    const params = { workspaceId: workspace.workspaceId };
    await service.handle("design.initialize", params);
    const created = (await service.handle("design.frame.create", {
      ...params,
      title: "Valid staged frame",
    })) as { frame: { file: string } };
    await service.handle("design.stage", params);
    const stagedTree = git(workspace.path, "write-tree");
    const file = path.join(
      workspace.path,
      designDirectoryNameFor(workspace.path),
      created.frame.file,
    );
    await writeFile(file, "<html><body><script>bad()</script></body></html>");
    await expect(service.handle("design.save", params)).rejects.toThrow(
      "before saving",
    );
    await service.handle("design.commit", {
      ...params,
      message: "Reviewed version",
    });
    expect(git(workspace.path, "rev-parse", "HEAD^{tree}")).toBe(stagedTree);
    expect(await readFile(file, "utf8")).toContain("bad()");
  });
});
