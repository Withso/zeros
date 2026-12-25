import { parseCanvasFixture, useLegacyDesignStorage } from "./storage-fixtures";
import {
  applyDesignTransaction,
  type DesignOperation,
} from "@zeros/design-core";
import {
  createDesignWebDocumentState,
  designWebTransactionAdapter,
} from "@zeros/design-web";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { getWorkspaceDesignApi, resetWorkspaceDesignApisForTests } from "../design-api";
import { withDesignWorkspaceMutation } from "../document-write-lock";
import { designDocumentMetadataPath } from "../metadata";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  commitDesignWebDocumentState,
  createDesignFrame,
  DESIGN_DIRECTORY_NAME,
  DESIGN_TRANSACTION_JOURNAL_FILE,
  designTransactionRecoveryDirectory,
  designWebDocumentId,
  initializeDesignDocument,
  recoverPendingDesignTransaction,
  readDesignFrame,
  readDesignWebDocumentState,
  readDesignWorkspaceSnapshot,
} from "../document";

describe("filesystem Design API repository", () => {
  let root: string;
  let previousDataDir: string | undefined;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "zeros-design-api-repository-"));
    previousDataDir = process.env.ZEROS_DATA_DIR;
    process.env.ZEROS_DATA_DIR = path.join(root, ".engine-data");
    await initializeDesignDocument(root);
  });

  afterEach(async () => {
    resetWorkspaceDesignApisForTests();
    if (previousDataDir === undefined) delete process.env.ZEROS_DATA_DIR;
    else process.env.ZEROS_DATA_DIR = previousDataDir;
    await rm(root, { recursive: true, force: true });
  });

  it("lets a caller that holds the checkout reach a frame someone else is waiting for", async () => {
    const documentId = designWebDocumentId((await createDesignFrame(root, { title: "Order" })).file);
    const api = getWorkspaceDesignApi(root);
    let entered!: () => void;
    const holding = new Promise<void>((resolve) => { entered = resolve; });
    let proceed!: () => void;
    const waiting = new Promise<void>((resolve) => { proceed = resolve; });
    // What deleting a page does: the checkout first, then each frame's history.
    const deleting = withDesignWorkspaceMutation(root, async () => {
      entered();
      await waiting;
      return api.captureLocalHistory(documentId);
    });
    await holding;
    const reading = api.open(documentId);
    await new Promise((resolve) => setImmediate(resolve));
    proceed();
    const [checkpoint, summary] = await Promise.all([deleting, reading]);
    expect(checkpoint.session.state.revision).toBe(summary.revision);
  });

  it("compare-and-swaps the same pure transaction result into authored source", async () => {
    const frame = await createDesignFrame(root, { title: "Repository" });
    const current = await readDesignWebDocumentState(root, frame.file);
    expect(current.documentId).toBe(designWebDocumentId(frame.file));
    expect(current.files).toHaveProperty("tokens.css");
    expect(current.frames[frame.file]).toMatchObject({
      width: 1_440,
      height: 900,
    });
    const nodeId = /<main data-oid="([^"]+)"/.exec(
      current.files[frame.file]!,
    )?.[1];
    expect(nodeId).toBeTruthy();
    const transaction = {
      schemaVersion: 1 as const,
      transactionId: "repository-style",
      documentId: current.documentId,
      baseRevision: current.revision,
      actor: { kind: "human" as const, id: "tester" },
      intent: "Change padding",
      createdAt: 1,
      operations: [
        {
          operationId: "padding",
          type: "node.set-styles" as const,
          nodeId: nodeId!,
          styles: { padding: "48px" },
          scope: "auto" as const,
          responsiveContext: "base",
          stateContext: "default",
        },
      ],
    };
    const outcome = applyDesignTransaction(
      current,
      transaction,
      designWebTransactionAdapter,
    );

    await commitDesignWebDocumentState(
      root,
      frame.file,
      current.revision,
      outcome.state,
    );
    const committed = await readDesignWebDocumentState(root, frame.file);
    expect(committed.revision).toBe(outcome.state.revision);
    expect(committed.files[frame.file]).toContain("padding:48px");
    await expect(
      commitDesignWebDocumentState(
        root,
        frame.file,
        current.revision,
        outcome.state,
      ),
    ).rejects.toThrow("Design document changed");
  });

  it("persists independent document styles and appended layers through the Design repository", async () => {
    const frame = await createDesignFrame(root, { title: "Canvas children" });
    const current = await readDesignWebDocumentState(root, frame.file);
    const authoredRoot = current.files[frame.file]!.match(
      /<main\b[^>]*>[\s\S]*?<\/main>/,
    )![0];
    const outcome = applyDesignTransaction(
      current,
      {
        schemaVersion: 1,
        transactionId: "document-styles-and-children",
        documentId: current.documentId,
        baseRevision: current.revision,
        actor: { kind: "human", id: "tester" },
        intent: "Arrange the canvas and add a child",
        createdAt: 1,
        operations: [
          {
            operationId: "body-layout",
            type: "node.set-styles",
            nodeId: "::zeros-document-body",
            styles: { display: "grid", overflow: "hidden" },
            scope: "auto",
            responsiveContext: "base",
            stateContext: "default",
          },
          {
            operationId: "body-child",
            type: "node.set-html",
            nodeId: "::zeros-document-body",
            mode: "append",
            html: '<div data-oid="canvas-child" style="display:block;width:100px;height:100px"></div>',
          },
        ],
      },
      designWebTransactionAdapter,
    );
    await commitDesignWebDocumentState(
      root,
      frame.file,
      current.revision,
      outcome.state,
    );
    const committed = await readDesignFrame(root, frame.file);
    expect(committed.source).toContain(authoredRoot);
    expect(committed.source).toContain(
      '<body style="display:grid; overflow:hidden;">',
    );
    expect(committed.source).toContain('data-oid="canvas-child"');
    expect(committed.source).not.toContain('data-oid="::zeros-document-body"');
    expect(committed.nodeCount).toBe(2);
  });

  it("finishes a validated write-ahead journal before exposing a document", async () => {
    const frame = await createDesignFrame(root, { title: "Recovery" });
    const current = await readDesignWebDocumentState(root, frame.file);
    const source = current.files[frame.file]!;
    const nextSource = source.replace(
      "</main>",
      '<span data-oid="recovered-transaction">Recovered transaction</span></main>',
    );
    const next = {
      ...current,
      files: { ...current.files, [frame.file]: nextSource },
    };
    const { createDesignWebDocumentState } = await import("@zeros/design-web");
    const normalized = createDesignWebDocumentState(next);
    const geometry = normalized.frames[frame.file]!;
    await writeFile(
      path.join(root, DESIGN_DIRECTORY_NAME, DESIGN_TRANSACTION_JOURNAL_FILE),
      `${JSON.stringify({
        version: 1,
        documentId: normalized.documentId,
        entryFile: frame.file,
        nextRevision: normalized.revision,
        files: [{ file: frame.file, content: nextSource }],
        foundation: normalized.manifest,
        geometry: {
          x: geometry.x,
          y: geometry.y,
          w: geometry.width,
          h: geometry.height,
          z: geometry.z,
        },
      })}\n`,
      "utf8",
    );

    const snapshot = await readDesignWorkspaceSnapshot(root);
    expect(
      (await readDesignFrame(root, snapshot.frames[0]!.file)).source,
    ).toContain("Recovered transaction");
    const recovered = await readDesignWebDocumentState(root, frame.file);
    expect(recovered.revision).toBe(normalized.revision);
    expect(recovered.files[frame.file]).toContain("Recovered transaction");
    await expect(
      readFile(
        path.join(root, DESIGN_DIRECTORY_NAME, DESIGN_TRANSACTION_JOURNAL_FILE),
        "utf8",
      ),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("retains a pending recovery when its source was edited afterwards", async () => {
    const frame = await createDesignFrame(root, {
      title: "Concurrent recovery",
    });
    const current = await readDesignWebDocumentState(root, frame.file);
    const original = current.files[frame.file]!;
    const nextSource = original.replace("</main>", "prepared</main>");
    const { createDesignWebDocumentState } = await import("@zeros/design-web");
    const next = createDesignWebDocumentState({
      ...current,
      files: { ...current.files, [frame.file]: nextSource },
    });
    const geometry = next.frames[frame.file]!;
    const journal = path.join(
      root,
      DESIGN_DIRECTORY_NAME,
      DESIGN_TRANSACTION_JOURNAL_FILE,
    );
    await writeFile(
      journal,
      JSON.stringify({
        version: 1,
        documentId: next.documentId,
        entryFile: frame.file,
        nextRevision: next.revision,
        files: [{ file: frame.file, content: nextSource }],
        foundation: next.manifest,
        geometry: {
          x: geometry.x,
          y: geometry.y,
          w: geometry.width,
          h: geometry.height,
          z: geometry.z,
        },
        before: { [frame.file]: original },
      }),
    );
    const external = original.replace("</main>", "new external edit</main>");
    await writeFile(
      path.join(root, DESIGN_DIRECTORY_NAME, frame.file),
      external,
    );
    await expect(readDesignWebDocumentState(root, frame.file)).rejects.toThrow(
      /Recovery is paused/,
    );
    expect(
      await readFile(
        path.join(root, DESIGN_DIRECTORY_NAME, frame.file),
        "utf8",
      ),
    ).toBe(external);
    expect(await readFile(journal, "utf8")).toContain("prepared");
  });

  it("finishes a legacy source journal before moving its metadata and stripping frame tags", async () => {
    const frame = await createDesignFrame(root, { title: "Legacy recovery" });
    const { metadata, document } = useLegacyDesignStorage(root, DESIGN_DIRECTORY_NAME, ".zeros/design-dir.toml");
    await rm(path.join(root, ".zeros/design-dir.toml"));
    await rm(path.join(root, metadata));
    const pagedFile = frame.file;
    frame.file = path.posix.basename(frame.file);
    const sourcePath = path.join(root, DESIGN_DIRECTORY_NAME, frame.file);
    await writeFile(
      path.join(root, DESIGN_DIRECTORY_NAME, ".zeros-canvas.json"),
      JSON.stringify(document),
    );
    const original = (await readFile(sourcePath, "utf8")).replace(
      "</head>",
      '<meta name="zeros-frame" content="title=Legacy recovery"></head>',
    );
    await writeFile(sourcePath, original);
    const current = await readDesignWebDocumentState(root, frame.file);
    const nextSource = original.replace(
      "</main>",
      "recovered legacy edit</main>",
    );
    const { createDesignWebDocumentState } = await import("@zeros/design-web");
    const next = createDesignWebDocumentState({
      ...current,
      files: { ...current.files, [frame.file]: nextSource },
    });
    const geometry = next.frames[frame.file]!;
    const journal = path.join(
      root,
      DESIGN_DIRECTORY_NAME,
      DESIGN_TRANSACTION_JOURNAL_FILE,
    );
    await writeFile(
      journal,
      JSON.stringify({
        version: 1,
        documentId: next.documentId,
        entryFile: frame.file,
        nextRevision: next.revision,
        files: [{ file: frame.file, content: nextSource }],
        foundation: next.manifest,
        geometry: {
          x: geometry.x,
          y: geometry.y,
          w: geometry.width,
          h: geometry.height,
          z: geometry.z,
        },
      }),
    );
    await initializeDesignDocument(root);
    const migratedPath = path.join(root, DESIGN_DIRECTORY_NAME, pagedFile);
    expect(await readFile(migratedPath, "utf8")).toContain(
      "recovered legacy edit",
    );
    expect(await readFile(migratedPath, "utf8")).not.toContain(
      'name="zeros-frame"',
    );
    await expect(readFile(journal)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      readFile(path.join(root, DESIGN_DIRECTORY_NAME, ".zeros-canvas.json")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(designDocumentMetadataPath(root, DESIGN_DIRECTORY_NAME)).toContain(
      `${path.sep}canvas.json`,
    );
  });

  it("commits a transaction that changes more than 128 bounded source files", async () => {
    const frame = await createDesignFrame(root, { title: "Large journal" });
    const current = await readDesignWebDocumentState(root, frame.file);
    const operations: DesignOperation[] = Array.from(
      { length: 129 },
      (_, index) => ({
        operationId: `create-bulk-${index}`,
        type: "component.create" as const,
        component: {
          id: `bulk-card-${index}`,
          name: `Bulk card ${index}`,
          file: `components/bulk-card-${index}.html`,
          props: [],
          slots: [],
        },
        html: `<!doctype html><html><body><article data-zid="root-${index}">Card</article></body></html>`,
      }),
    );
    const outcome = applyDesignTransaction(
      current,
      {
        schemaVersion: 1,
        transactionId: "create-bounded-component-batch",
        documentId: current.documentId,
        baseRevision: current.revision,
        actor: { kind: "agent", id: "test-agent" },
        intent: "Create a bounded component batch",
        createdAt: 1,
        operations,
      },
      designWebTransactionAdapter,
    );

    await commitDesignWebDocumentState(
      root,
      frame.file,
      current.revision,
      outcome.state,
    );
    const committed = await readDesignWebDocumentState(root, frame.file);
    expect(committed.revision).toBe(outcome.state.revision);
    expect(committed.manifest.components).toHaveLength(129);
  });

  it("recreates a missing components directory for a safe component write", async () => {
    const frame = await createDesignFrame(root, { title: "Fresh component" });
    const componentDirectory = path.join(
      root,
      DESIGN_DIRECTORY_NAME,
      "components",
    );
    await rm(componentDirectory, { recursive: true, force: true });
    const current = await readDesignWebDocumentState(root, frame.file);
    const outcome = applyDesignTransaction(
      current,
      {
        schemaVersion: 1,
        transactionId: "create-after-components-removed",
        documentId: current.documentId,
        baseRevision: current.revision,
        actor: { kind: "agent", id: "test-agent" },
        intent: "Create a component in a recovered directory",
        createdAt: 1,
        operations: [
          {
            operationId: "create-recovered-component",
            type: "component.create",
            component: {
              id: "recovered-card",
              name: "Recovered card",
              file: "components/recovered-card.html",
              props: [],
              slots: [],
            },
            html: '<!doctype html><html><body><article data-zid="root">Recovered</article></body></html>',
          },
        ],
      },
      designWebTransactionAdapter,
    );

    await commitDesignWebDocumentState(
      root,
      frame.file,
      current.revision,
      outcome.state,
    );

    expect(
      await readFile(
        path.join(componentDirectory, "recovered-card.html"),
        "utf8",
      ),
    ).toContain("Recovered");
  });

  it("refuses to write a component through a directory symlink", async () => {
    const frame = await createDesignFrame(root, { title: "Safe component" });
    const componentDirectory = path.join(
      root,
      DESIGN_DIRECTORY_NAME,
      "components",
    );
    const outside = path.join(root, "outside-components");
    await rm(componentDirectory, { recursive: true, force: true });
    await mkdir(outside);
    await symlink(outside, componentDirectory, "dir");
    const current = await readDesignWebDocumentState(root, frame.file);
    const outcome = applyDesignTransaction(
      current,
      {
        schemaVersion: 1,
        transactionId: "unsafe-component-directory",
        documentId: current.documentId,
        baseRevision: current.revision,
        actor: { kind: "agent", id: "test-agent" },
        intent: "Attempt a component write through a symlink",
        createdAt: 1,
        operations: [
          {
            operationId: "create-unsafe-component",
            type: "component.create",
            component: {
              id: "unsafe-card",
              name: "Unsafe card",
              file: "components/unsafe-card.html",
              props: [],
              slots: [],
            },
            html: '<!doctype html><html><body><article data-zid="root">Unsafe</article></body></html>',
          },
        ],
      },
      designWebTransactionAdapter,
    );

    await expect(
      commitDesignWebDocumentState(
        root,
        frame.file,
        current.revision,
        outcome.state,
      ),
    ).rejects.toThrow("unsafe design write directory");
    await expect(
      readFile(path.join(outside, "unsafe-card.html"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reads an unlisted component file without writing it into canvas.json on an unrelated edit", async () => {
    const frame = await createDesignFrame(root, { title: "Legacy component" });
    await writeFile(
      path.join(root, DESIGN_DIRECTORY_NAME, "components", "legacy-card.html"),
      '<!doctype html><html><head></head><body><article data-zid="root">Legacy</article></body></html>',
      "utf8",
    );
    const current = await readDesignWebDocumentState(root, frame.file);
    expect(current.manifest.components).toEqual([
      {
        id: "legacy-card",
        name: "Legacy card",
        file: "components/legacy-card.html",
        props: [],
        slots: [],
      },
    ]);
    const canvasPath = designDocumentMetadataPath(root, DESIGN_DIRECTORY_NAME);
    const canvasBefore = await readFile(canvasPath, "utf8");
    const nodeId = /<main data-oid="([^"]+)"/.exec(
      current.files[frame.file]!,
    )?.[1];
    const outcome = applyDesignTransaction(
      current,
      {
        schemaVersion: 1,
        transactionId: "adopt-legacy-component",
        documentId: current.documentId,
        baseRevision: current.revision,
        actor: { kind: "human", id: "tester" },
        intent: "Persist migrated component metadata",
        createdAt: 1,
        operations: [
          {
            operationId: "set-color",
            type: "node.set-styles",
            nodeId: nodeId!,
            styles: { color: "red" },
            scope: "inline",
            responsiveContext: "base",
            stateContext: "default",
          },
        ],
      },
      designWebTransactionAdapter,
    );
    await commitDesignWebDocumentState(
      root,
      frame.file,
      current.revision,
      outcome.state,
    );
    expect(await readFile(canvasPath, "utf8")).toBe(canvasBefore);
    const committed = await readDesignWebDocumentState(root, frame.file);
    expect(committed.revision).toBe(outcome.state.revision);
    expect(committed.manifest.components.map((component) => component.id)).toEqual(["legacy-card"]);
  });

  it("does not delete a shared component still instantiated by another frame", async () => {
    const first = await createDesignFrame(root, { title: "First" });
    const second = await createDesignFrame(root, { title: "Second" });
    const initial = await readDesignWebDocumentState(root, first.file);
    const created = applyDesignTransaction(
      initial,
      {
        schemaVersion: 1,
        transactionId: "create-shared-component",
        documentId: initial.documentId,
        baseRevision: initial.revision,
        actor: { kind: "human", id: "tester" },
        intent: "Create a shared component",
        createdAt: 1,
        operations: [
          {
            operationId: "create-shared",
            type: "component.create",
            component: {
              id: "shared-card",
              name: "Shared card",
              file: "components/shared-card.html",
              props: [],
              slots: [],
            },
            html: '<!doctype html><html><body><article data-zid="root">Shared</article></body></html>',
          },
        ],
      },
      designWebTransactionAdapter,
    );
    await commitDesignWebDocumentState(
      root,
      first.file,
      initial.revision,
      created.state,
    );
    const secondTarget = path.join(root, DESIGN_DIRECTORY_NAME, second.file);
    await writeFile(
      secondTarget,
      (await readFile(secondTarget, "utf8")).replace(
        "</main>",
        '<zd-shared-card data-oid="shared-instance"></zd-shared-card></main>',
      ),
    );

    const current = await readDesignWebDocumentState(root, first.file);
    const removed = applyDesignTransaction(
      current,
      {
        schemaVersion: 1,
        transactionId: "delete-shared-component",
        documentId: current.documentId,
        baseRevision: current.revision,
        actor: { kind: "human", id: "tester" },
        intent: "Delete a shared component",
        createdAt: 2,
        operations: [
          {
            operationId: "delete-shared",
            type: "component.delete",
            componentId: "shared-card",
          },
        ],
      },
      designWebTransactionAdapter,
    );

    await expect(
      commitDesignWebDocumentState(
        root,
        first.file,
        current.revision,
        removed.state,
      ),
    ).rejects.toThrow(`still has instances in ${second.file}`);
    expect(
      await readFile(
        path.join(
          root,
          DESIGN_DIRECTORY_NAME,
          "components",
          "shared-card.html",
        ),
        "utf8",
      ),
    ).toContain("Shared");
  });

  it("rejects frame geometry storage would normalize before admitting a journal", async () => {
    const frame = await createDesignFrame(root, { title: "Oversized" });
    const current = await readDesignWebDocumentState(root, frame.file);
    const geometry = current.frames[frame.file]!;
    const next = createDesignWebDocumentState({
      documentId: current.documentId,
      entryFile: current.entryFile,
      files: current.files,
      manifest: current.manifest,
      frames: { [frame.file]: { ...geometry, height: 20_000 } },
    });

    await expect(
      commitDesignWebDocumentState(root, frame.file, current.revision, next),
    ).rejects.toThrow("Frame size must be between 1 and 16,384 px.");
    await expect(
      readDesignWebDocumentState(root, frame.file),
    ).resolves.toMatchObject({ revision: current.revision });
    await expect(
      readdir(designTransactionRecoveryDirectory(root)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("quarantines a forged journal without applying it or wedging later reads", async () => {
    const frame = await createDesignFrame(root, { title: "Forged journal" });
    const current = await readDesignWebDocumentState(root, frame.file);
    const forged = current.files[frame.file]!.replace(
      "</main>",
      '<span data-oid="forged-content">This must not be written</span></main>',
    );
    await writeFile(
      path.join(root, DESIGN_DIRECTORY_NAME, DESIGN_TRANSACTION_JOURNAL_FILE),
      `${JSON.stringify({
        version: 1,
        documentId: current.documentId,
        entryFile: frame.file,
        nextRevision: "f".repeat(24),
        files: [{ file: frame.file, content: forged }],
        foundation: current.manifest,
        geometry: {
          x: current.frames[frame.file]!.x,
          y: current.frames[frame.file]!.y,
          w: current.frames[frame.file]!.width,
          h: current.frames[frame.file]!.height,
          z: current.frames[frame.file]!.z,
        },
      })}\n`,
      "utf8",
    );
    const recovered = await readDesignWebDocumentState(root, frame.file);
    expect(recovered.files[frame.file]).not.toContain(
      "This must not be written",
    );
    await expect(
      readFile(
        path.join(root, DESIGN_DIRECTORY_NAME, DESIGN_TRANSACTION_JOURNAL_FILE),
        "utf8",
      ),
    ).rejects.toMatchObject({ code: "ENOENT" });
    const recoveryDirectory = designTransactionRecoveryDirectory(root);
    const quarantined = await readdir(recoveryDirectory);
    expect(quarantined).toHaveLength(1);
    expect(
      await readFile(path.join(recoveryDirectory, quarantined[0]!), "utf8"),
    ).toContain("This must not be written");
    await expect(
      readDesignWebDocumentState(root, frame.file),
    ).resolves.toMatchObject({ revision: recovered.revision });
  });

  it("quarantines orphaned atomic-write files before they can become authored content", async () => {
    const orphan = path.join(
      root,
      DESIGN_DIRECTORY_NAME,
      `tokens.css.123.${"a".repeat(8)}.zeros-tmp`,
    );
    await writeFile(orphan, "orphaned transaction bytes\n", "utf8");

    await expect(recoverPendingDesignTransaction(root)).resolves.toBe(false);
    await expect(readFile(orphan, "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    });
    const quarantined = await readdir(designTransactionRecoveryDirectory(root));
    expect(quarantined).toHaveLength(1);
  });
});
