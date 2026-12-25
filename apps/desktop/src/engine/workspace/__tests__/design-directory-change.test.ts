import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesignDirectoryChange, DesignDirectoryChangeReply, DesignDirectoryListing } from "@zeros/design-runtime/directories";
import { archiveWorkspace, closeState, createWorkspace, setStateRootForTesting } from "../../git";
import { archiveSnapshotRef } from "../../git/turns-git";
import { insertWorkspace } from "../../git/state";
import { forgetDesignDirectoryName } from "../../design/directory-registry";
import { resetWorkspaceDesignApisForTests } from "../../design/design-api";
import { forgetRecognizedDesignDirectory } from "../../design/recognition-store";
import { commitDesignMetadata } from "../../design/metadata";
import * as metadataStorage from "../../design/metadata-storage";
import { getDesignRuntimeAudit, setDesignRuntimeAudit } from "../../design/runtime-audits";
import { getDesignSelection, setDesignSelection } from "../../design/selection";
import { previewCodeAgentTerritory } from "../../agents/gateway";
import { WorkspaceService } from "../service";

type Frame = { file: string; frameId: string; title: string; pageId: string; x: number; y: number; sourceVersion: string };
type Snapshot = { directory: string; directoryId: string; frames: Frame[]; pages: { id: string; title: string; frameFiles: string[]; items?: { id: string }[] }[] };
type Reply = { snapshot: Snapshot; result: unknown; page: { id: string } };

describe("changing a workspace's Design folders", () => {
  let root: string, repo: string, checkout: string, workspaceId: string, first: string;
  let service: WorkspaceService;
  const git = (...args: string[]) => execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();
  const call = <T = Reply>(op: string, params: Record<string, unknown> = {}) =>
    service.handle(op, { workspaceId, ...params }, { hostLocalResources: false }) as Promise<T>;
  const change = (value: DesignDirectoryChange) => call<DesignDirectoryChangeReply>("design.directory.change", { change: value });
  const listing = () => call<DesignDirectoryListing>("design.listDirectories");
  const open = async (directory: string) => service.handle("settings.write", {
    layer: "workspace-local", repoRoot: checkout, confirmDesignDirectoryChange: true,
    patch: { design: { directory_id: (await listing()).directoryIds[directory], directory: null } },
  });
  const snapshot = async () => (await call("design.snapshot")).snapshot;
  const file = (...parts: string[]) => path.join(checkout, ...parts);
  /** These folders got their registration long before any other. */
  const older = (...folders: string[]) => {
    const { designStorageFileChangedAt: changedAt } = metadataStorage;
    vi.spyOn(metadataStorage, "designStorageFileChangedAt").mockImplementation((at, name) =>
      changedAt(at, name) - (folders.some((folder) => name.startsWith(`${folder}/`)) ? 60_000 : 0));
  };
  const commit = () => { git("add", "-A"); git("commit", "-qm", "Designs"); };
  /** What the next start of the engine finds: nothing kept in memory, nothing remembered beside the checkout. */
  const restart = async () => {
    resetWorkspaceDesignApisForTests();
    forgetDesignDirectoryName(checkout);
    for (const folder of [first, "Brand", "Other", "Renamed"]) await forgetRecognizedDesignDirectory(checkout, folder);
    service = new WorkspaceService(repo);
  };

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "zeros-design-folders-"));
    vi.stubEnv("ZEROS_DATA_DIR", path.join(root, "private"));
    setStateRootForTesting(path.join(root, "state"));
    repo = path.join(root, "repo");
    await mkdir(repo);
    checkout = repo;
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    await writeFile(path.join(repo, "code.txt"), "Code\n");
    git("add", "-A");
    git("commit", "-qm", "Fixture");
    const created = await createWorkspace({ repoRoot: repo, repoSlug: "design-folders" });
    ({ path: checkout, workspaceId } = created);
    service = new WorkspaceService(repo);
    first = (await call("design.initialize")).snapshot.directory;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetWorkspaceDesignApisForTests();
    forgetDesignDirectoryName(checkout);
    closeState();
    await rm(root, { recursive: true, force: true });
  });

  it("creates a folder, opens it, and leaves the one before as it was", async () => {
    const before = await snapshot();
    const reply = await change({ kind: "create", directory: "Brand" });
    expect(reply).toMatchObject({ directory: "Brand", listing: { directories: ["Brand", first].sort(), hidden: [], active: "Brand", target: { directory: "Brand", exists: true } } });
    expect(reply.listing).toEqual(await listing());
    const opened = await snapshot();
    expect(opened).toMatchObject({ directory: "Brand", frames: [], pages: [{ frameFiles: [] }] });
    expect(opened.directoryId).not.toBe(before.directoryId);
    await open(first);
    expect(await snapshot()).toEqual(before);
    expect(git("diff", "--cached", "--name-only")).toBe("");
  });

  it("refuses a name no Design folder can have, one that is taken and one Git ignores", async () => {
    await writeFile(file("dist"), "a file\n");
    await symlink(root, file("linked"));
    await writeFile(file(".gitignore"), `${readFileSync(file(".gitignore"), "utf8")}\nbuild/\n/Kept/*.css\n`);
    const status = git("status", "--porcelain");
    for (const directory of ["", "..", "../Out", ".hidden", "node_modules/Brand", `${first}/Inside`, "linked/Brand", "a".repeat(256)])
      expect(await change({ kind: "create", directory }), directory).toMatchObject({ refused: "name" });
    for (const directory of ["dist", first, first.toUpperCase()])
      expect(await change({ kind: "create", directory }), directory).toMatchObject({ refused: "taken" });
    for (const directory of ["Kept", "build/Brand"])
      expect(await change({ kind: "create", directory }), directory).toMatchObject({ refused: "ignored" });
    for (const name of ["", "..", "a/b", ".hidden", "node_modules"])
      expect(await change({ kind: "rename", directory: first, name }), name).toMatchObject({ refused: "name" });
    expect(await change({ kind: "rename", directory: first, name: "DIST" })).toMatchObject({ refused: "taken" });
    expect(await change({ kind: "rename", directory: first, name: "Kept" })).toMatchObject({ refused: "ignored" });
    expect(await change({ kind: "rename", directory: "Missing", name: "Brand" })).toMatchObject({ refused: "gone" });
    expect(await change({ kind: "hide", directory: "Missing" })).toMatchObject({ refused: "gone" });
    expect(await change({ kind: "restore", directory: first })).toMatchObject({ refused: "gone" });
    expect(await change({ kind: "hide", directory: first })).toMatchObject({ refused: "last" });
    expect(git("status", "--porcelain")).toBe(status);
    expect((await listing()).active).toBe(first);
  });

  it("renames the open folder with its ID, frames and every Undo step made before", async () => {
    const page = await call("design.page.create", { title: "Checkout" });
    const { snapshot: made } = await call("design.frame.create", { title: "Pay", pageId: page.page.id });
    const frame = made.frames[0]!;
    await call("design.frame.rename", { frame: frame.file, title: "Payment" });
    await call("design.canvas.item.put", { pageId: page.page.id, item: { kind: "note", x: 0, y: 0, width: 200, height: 80, text: "Later" } });
    await call("design.page.delete", { pageId: page.page.id, expectedFrameIds: [frame.frameId] });
    const before = await snapshot();
    commit();

    const reply = await change({ kind: "rename", directory: first, name: "Renamed" });
    expect(reply).toMatchObject({ directory: "Renamed", listing: { directories: ["Renamed"], active: "Renamed", pointer: "Renamed", directoryIds: { Renamed: before.directoryId } } });
    expect(existsSync(file(first))).toBe(false);
    expect(await snapshot()).toEqual({ ...before, directory: "Renamed", lint: expect.anything() });

    const undo = async () => (await call("design.history.undo")).snapshot;
    const restored = await undo();
    expect(restored.pages.find(({ id }) => id === page.page.id)).toMatchObject({ title: "Checkout", frameFiles: [frame.file], items: [{}] });
    expect(readFileSync(file("Renamed", frame.file), "utf8")).toContain("<");
    expect((await undo()).pages.find(({ id }) => id === page.page.id)!.items).toBeUndefined();
    expect((await undo()).frames.find(({ frameId }) => frameId === frame.frameId)!.title).toBe("Pay");
    expect((await undo()).frames).toEqual([]);
    expect((await undo()).pages.map(({ id }) => id)).not.toContain(page.page.id);
    expect(await call("design.history.undo")).toMatchObject({ result: null });
    for (let step = 0; step < 5; step++) await call("design.history.redo");
    const redone = await snapshot();
    expect({ frames: redone.frames, pages: redone.pages }).toEqual({ frames: before.frames, pages: before.pages });
    expect(existsSync(file(first))).toBe(false);
  });

  it("goes on in a renamed folder when Git brings back the old one, and gives that one an ID of its own", async () => {
    await call("design.frame.create", { title: "Hero" });
    commit();
    const { directoryId } = await snapshot();
    await change({ kind: "rename", directory: first, name: "Renamed" });
    git("checkout", "--", first);
    older("Renamed");
    await restart();
    expect(await listing()).toMatchObject({ directories: ["Renamed"], hidden: [first], directoryIds: { Renamed: directoryId }, active: "Renamed", target: { directory: "Renamed", exists: true } });
    await call("design.frame.create", { title: "Later" });
    await expect(service.handle("settings.write", {
      layer: "workspace-local", repoRoot: checkout, confirmDesignDirectoryChange: true, patch: { design: { directory: first, directory_id: null } },
    })).rejects.toThrow(/same ID as "Renamed"/);

    const { listing: both } = await change({ kind: "restore", directory: first });
    expect(both).toMatchObject({ directories: ["Renamed", first].sort(), hidden: [], directoryIds: { Renamed: directoryId }, active: "Renamed" });
    expect(both.directoryIds[first]).not.toBe(directoryId);
    await open(first);
    expect((await snapshot()).frames.map(({ title }) => title)).toEqual(["Hero"]);
    expect((await call("design.frame.create", { title: "Old" })).snapshot.directory).toBe(first);
    await open("Renamed");
    expect((await snapshot()).frames.map(({ title }) => title).sort()).toEqual(["Hero", "Later"]);
  });

  it("opens the first folder beside a committed copy of it, and lets an agent start beside both", async () => {
    await call("design.frame.create", { title: "Hero" });
    execFileSync("cp", ["-Rp", file(first), file("A copy")]);
    older(first);
    commit();
    await restart();
    expect(await listing()).toMatchObject({ directories: [first], hidden: ["A copy"], active: first });
    expect((await call("design.frame.create", { title: "Later" })).snapshot.directory).toBe(first);
    const territory = await previewCodeAgentTerritory({ cwd: checkout, workspaceRoot: checkout, repoRoot: repo });
    expect(territory).toMatchObject({ designDirectory: file(first) });
    expect(territory!.protectedDesignDirectories).toEqual(expect.arrayContaining([file("A copy"), file(first)]));
    commit();

    await change({ kind: "restore", directory: "A copy" });
    expect(git("diff", "--name-only", "--", "A copy")).toBe('A copy/meta/design.toml');
    expect(await change({ kind: "hide", directory: first })).toMatchObject({ listing: { directories: ["A copy"], hidden: [first], active: "A copy" } });
  });

  it.each(["design.history.undo", "design.history.redo", "design.frame.rename"])("loses no step when %s comes at the same moment as a rename", async (op) => {
    for (const wait of [0, 6, 14]) {
      const directory = (await listing()).active;
      const { frame } = await call<Reply & { frame: Frame }>("design.frame.create", { title: "Steps" });
      const title = async () => (await snapshot()).frames.find(({ file: name }) => name === frame.file)?.title;
      for (const next of ["One", "Two", "Three"]) await call("design.frame.rename", { frame: frame.file, title: next });
      if (op === "design.history.redo") await call("design.history.undo");
      const step = call(op, { frame: frame.file, title: "Four" }).catch(() => {});
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
      await change({ kind: "rename", directory, name: `Moved ${wait}` });
      await step;
      const titles = ["Steps", "One", "Two", "Three", "Four"];
      const last = op === "design.frame.rename" ? 0 : 3;
      for (let at = titles.indexOf((await title())!); at < last; at++) {
        await call("design.history.redo");
        expect(await title()).toBe(titles[at + 1]);
      }
      for (let at = titles.indexOf((await title())!); at > 0; at--) {
        await call("design.history.undo");
        expect(await title()).toBe(titles[at - 1]);
      }
    }
  });

  it("gives a copied frame its Undo step when a rename or a new page comes at the same moment", async () => {
    const { frame } = await call<Reply & { frame: Frame }>("design.frame.create", { title: "Hero" });
    const [page] = (await snapshot()).pages;
    const count = async () => (await snapshot()).frames.length;
    for (const wait of [0, 2, 4, 6, 8]) for (const other of ["rename", "page"]) {
      const directory = (await listing()).active;
      const copy = call("design.frame.duplicate", { frame: frame.file });
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
      if (other === "rename") await change({ kind: "rename", directory, name: `Moved ${wait}` });
      else await call("design.page.rename", { pageId: page!.id, title: `Page ${wait}` });
      // Its answer may be refused, because the folder is gone by then. The copy is there, and so is its step.
      await copy.catch(() => {});
      while (await count() > 1) await call("design.history.undo");
    }
  });

  it("keeps the selected layer and the warnings measured in a frame", async () => {
    const { frames } = (await call("design.frame.create", { title: "Hero" })).snapshot;
    const { file: frame, sourceVersion } = frames[0]!;
    const warnings = [{ ruleId: "contrast" as const, severity: "warning" as const, message: "Hard to read.", file: frame, line: 1, column: 1 }];
    setDesignRuntimeAudit({ workspacePath: checkout, frame, sourceVersion, warnings });
    setDesignSelection(workspaceId, { frame, filePath: `${first}/${frame}`, sourceVersion, nodeIds: ["title"], breadcrumb: [], rects: [], keyComputedStyles: {}, updatedAt: 1 });
    await change({ kind: "rename", directory: first, name: "Renamed" });
    expect(getDesignRuntimeAudit(checkout, frame, sourceVersion)).toEqual(warnings);
    expect(getDesignSelection(workspaceId)).toMatchObject({ frame, filePath: `Renamed/${frame}`, nodeIds: ["title"] });
  });

  it("still opens the renamed folder after a restart, while Git holds the old name", async () => {
    commit();
    const { directoryId } = await snapshot();
    await change({ kind: "rename", directory: first, name: "Renamed" });
    await restart();
    expect(await listing()).toMatchObject({ directories: ["Renamed"], active: "Renamed", target: { directory: "Renamed", exists: true } });
    expect(await snapshot()).toMatchObject({ directory: "Renamed", directoryId });
  });

  it("renames a folder that isn't open without opening it, and changes only letter case", async () => {
    await change({ kind: "create", directory: "Brand" });
    expect(await change({ kind: "rename", directory: first, name: "Other" })).toMatchObject({ directory: "Other", listing: { active: "Brand", directories: ["Brand", "Other"] } });
    commit();
    expect(await change({ kind: "rename", directory: "Brand", name: "brand" })).toMatchObject({ directory: "brand", listing: { active: "brand", directories: ["brand", "Other"] } });
    expect(await change({ kind: "rename", directory: "brand", name: "brand" })).toMatchObject({ directory: "brand" });
    expect((await snapshot()).directory).toBe("brand");
    commit();
    await restart();
    expect((await snapshot()).directory).toBe("brand");
  });

  it("keeps a folder in its place and carries the stylesheets that lie inside it", async () => {
    await change({ kind: "create", directory: "apps/Brand" });
    await writeFile(file("apps/Brand/theme.css"), ":root {}\n");
    await writeFile(file("shared.css"), ":root {}\n");
    const canvas = (folder: string) => file(folder, "meta/canvas.json");
    const styles = (folder: string) => (JSON.parse(readFileSync(canvas(folder), "utf8")) as { styles?: unknown }).styles;
    for (const folder of [first, "apps/Brand"])
      writeFileSync(canvas(folder), JSON.stringify({ ...JSON.parse(readFileSync(canvas(folder), "utf8")), styles: [{ path: "apps/Brand/theme.css" }, { path: "shared.css" }] }, null, 2));
    expect(await change({ kind: "rename", directory: "apps/Brand", name: "Renamed" })).toMatchObject({ directory: "apps/Renamed" });
    for (const folder of [first, "apps/Renamed"])
      expect(styles(folder)).toEqual([{ path: "apps/Renamed/theme.css" }, { path: "shared.css" }]);
  });

  it("hides the open folder with all its files, opens another one, and brings it back with its ID", async () => {
    const { frames } = (await call("design.frame.create", { title: "Hero" })).snapshot;
    const before = await snapshot();
    await change({ kind: "create", directory: "Brand" });
    await open(first);
    commit();
    expect(await change({ kind: "hide", directory: first })).toMatchObject({ directory: first, listing: { directories: ["Brand"], hidden: [first], active: "Brand" } });
    expect(readFileSync(file(first, frames[0]!.file), "utf8")).toContain("<");
    expect((await snapshot()).directory).toBe("Brand");
    expect(await change({ kind: "hide", directory: first })).toMatchObject({ refused: "gone" });
    expect(await change({ kind: "hide", directory: "Brand" })).toMatchObject({ refused: "last" });
    expect(await change({ kind: "create", directory: `${first}/Inside` })).toMatchObject({ refused: "name" });
    expect(await change({ kind: "rename", directory: "Brand", name: first })).toMatchObject({ refused: "taken" });

    await restart();
    expect(await listing()).toMatchObject({ directories: ["Brand"], hidden: [first], active: "Brand" });
    expect((await snapshot()).directory).toBe("Brand");
    commit();
    await restart();
    expect(await listing()).toMatchObject({ directories: ["Brand"], hidden: [first], active: "Brand" });

    expect(await change({ kind: "restore", directory: first })).toMatchObject({ directory: first, listing: { hidden: [], active: "Brand" } });
    await open(first);
    expect(await snapshot()).toMatchObject({ directoryId: before.directoryId, frames: before.frames, pages: before.pages });
  });

  it("brings back a folder with a new ID when a copy of it has the old one", async () => {
    await change({ kind: "create", directory: "Brand" });
    await change({ kind: "hide", directory: first });
    execFileSync("cp", ["-R", file(first), file("Copy")]);
    await rename(file("Copy/meta/design.unregistered.toml"), file("Copy/meta/design.toml"));
    const { directoryIds } = await listing();
    const reply = await change({ kind: "restore", directory: first });
    expect(reply).toMatchObject({ directory: first, listing: { hidden: [], directories: ["Brand", "Copy", first].sort(), directoryIds } });
    expect(new Set(Object.values(reply.listing.directoryIds)).size).toBe(3);
  });

  it("keeps the folder the workspace has open, also when its registration is written again or Git writes both at once", async () => {
    await call("design.frame.create", { title: "Hero" });
    await change({ kind: "rename", directory: first, name: "Shop" });
    const { directoryId } = await snapshot();
    execFileSync("cp", ["-R", file("Shop"), file("A copy")]);
    older("A copy");
    const kept = { directories: ["Shop"], hidden: ["A copy"], directoryIds: { Shop: directoryId }, active: "Shop" };
    expect(await listing()).toMatchObject(kept);
    await call("design.frame.create", { title: "Later" });
    vi.restoreAllMocks();
    commit();
    git("rm", "-rq", "Shop", "A copy");
    git("reset", "-q", "--hard", "HEAD");
    await restart();
    expect(await listing()).toMatchObject(kept);
    expect((await snapshot()).frames.map(({ title }) => title)).toEqual(["Hero", "Later"]);

    older("A copy");
    expect(await change({ kind: "rename", directory: "Shop", name: "Store" })).toMatchObject({ directory: "Store", listing: { directories: ["Store"], directoryIds: { Store: directoryId } } });
    git("checkout", "--", "Shop");
    await restart();
    expect(await listing()).toMatchObject({ directories: ["Store"], hidden: ["A copy", "Shop"], active: "Store" });
  });

  it("takes the first name in a workspace that never had either folder open, but none inside another folder", async () => {
    await change({ kind: "rename", directory: first, name: "Shop" });
    await change({ kind: "create", directory: "Brand" });
    for (const copy of ["Shop copy", "Brand/Inner"]) execFileSync("cp", ["-R", file("Shop"), file(copy)]);
    commit();
    ({ path: checkout, workspaceId } = await createWorkspace({ repoRoot: repo, repoSlug: "design-folders-other", baseBranch: git("branch", "--show-current") }));
    expect(await listing()).toMatchObject({ directories: ["Brand", "Shop"], hidden: ["Brand/Inner", "Shop copy"] });
    await open("Shop");
    expect((await call("design.frame.create", { title: "Later" })).snapshot.directory).toBe("Shop");
    const territory = await previewCodeAgentTerritory({ cwd: checkout, workspaceRoot: checkout, repoRoot: repo });
    expect(territory!.protectedDesignDirectories).toEqual(["Brand", "Brand/Inner", "Shop", "Shop copy"].map((folder) => file(folder)));
  });

  it("archives a workspace with both a folder and an ignored copy of it", async () => {
    await writeFile(file(".gitignore"), `${readFileSync(file(".gitignore"), "utf8")}/Copy/\n`);
    execFileSync("cp", ["-R", file(first), file("Copy")]);
    await archiveWorkspace({ workspaceId, stashUncommitted: true });
    checkout = repo;
    const kept = git("ls-tree", "-r", "--name-only", archiveSnapshotRef(workspaceId)).split("\n");
    expect(kept).toEqual(expect.arrayContaining([`${first}/meta/canvas.json`, "Copy/meta/canvas.json"]));
  });

  it("does not move or hide a folder an agent works beside, and lets it be brought back", async () => {
    await change({ kind: "create", directory: "Brand" });
    await change({ kind: "hide", directory: first });
    const atWork = vi.fn((id: string) => id === workspaceId);
    service.setAgentsAtWork(atWork);
    expect(await change({ kind: "rename", directory: "Brand", name: "Renamed" })).toMatchObject({ refused: "busy" });
    expect(await change({ kind: "restore", directory: first })).toMatchObject({ directory: first });
    expect(await change({ kind: "hide", directory: first })).toMatchObject({ refused: "busy" });
    atWork.mockReturnValue(false);
    expect(await change({ kind: "hide", directory: first })).toMatchObject({ directory: first });
  });

  it("takes a rename back when a write in it fails", async () => {
    await writeFile(file(first, "theme.css"), ":root {}\n");
    const canvas = file(first, "meta/canvas.json");
    writeFileSync(canvas, JSON.stringify({ ...JSON.parse(readFileSync(canvas, "utf8")), styles: [{ path: `${first}/theme.css` }] }, null, 2));
    const before = await snapshot(), status = git("status", "--porcelain"), source = readFileSync(canvas, "utf8");
    const write = metadataStorage.atomicWriteDesignStorageFile;
    vi.spyOn(metadataStorage, "atomicWriteDesignStorageFile").mockImplementation((...args: Parameters<typeof write>) => {
      if (args[1] === "Renamed/meta/canvas.json") throw new Error("The disk is full.");
      return write(...args);
    });
    await expect(change({ kind: "rename", directory: first, name: "Renamed" })).rejects.toThrow();
    vi.restoreAllMocks();
    expect(readFileSync(canvas, "utf8")).toBe(source);
    expect(existsSync(file("Renamed"))).toBe(false);
    expect(git("status", "--porcelain")).toBe(status);
    expect(await snapshot()).toEqual(before);
    expect(await change({ kind: "rename", directory: first, name: "Renamed" })).toMatchObject({ directory: "Renamed" });
  });

  it("brings a folder of the older layout along, with its frames", async () => {
    await mkdir(file("Old"));
    await writeFile(file("Old/home.html"), "<!doctype html><title>Home</title><h1>Hello</h1>");
    commitDesignMetadata(checkout, "Old", JSON.stringify({ version: 3, frames: { "home.html": { x: 8, y: 16, w: 640, h: 400, z: 1 } } }));
    commit();
    expect(await change({ kind: "rename", directory: "Old", name: "Renamed" })).toMatchObject({ directory: "Renamed", listing: { directories: ["Renamed", first], active: first } });
    await open("Renamed");
    const { frames: [frame] } = await snapshot();
    expect(frame).toMatchObject({ title: "Home", x: 8, y: 16 });
    expect(readFileSync(file("Renamed", frame!.file), "utf8")).toContain("<h1");
  });

  it("brings the open folder of the older layout along at its next edit, not a copy of it", async () => {
    await mkdir(file("Old"));
    await writeFile(file("Old/home.html"), "<!doctype html><title>Home</title><h1>Hello</h1>");
    commitDesignMetadata(checkout, "Old", JSON.stringify({ version: 3, frames: { "home.html": { x: 8, y: 16, w: 640, h: 400, z: 1 } } }));
    await open("Old");
    await snapshot();
    execFileSync("cp", ["-R", file("Old"), file("A copy")]);
    older("A copy");
    expect((await call("design.frame.create", { title: "Later" })).snapshot).toMatchObject({ directory: "Old" });
    expect(await listing()).toMatchObject({ hidden: ["A copy"], active: "Old" });
    expect(existsSync(file("Old/meta/design.toml"))).toBe(true);
  });

  it("changes only this workspace, never the repository's own folder, and nothing for a remote client", async () => {
    commit();
    const other = await createWorkspace({ repoRoot: repo, repoSlug: "design-folders-other", baseBranch: git("branch", "--show-current") });
    const others = () => service.handle("design.listDirectories", { workspaceId: other.workspaceId });
    const before = await others();
    await change({ kind: "rename", directory: first, name: "Renamed" });
    await change({ kind: "create", directory: "Brand" });
    expect(before).toMatchObject({ directories: [first], active: first });
    expect(await others()).toEqual(before);

    insertWorkspace(service["localMainEntry"]());
    await expect(service.handle("design.directory.change", { workspaceId: "local-main", change: { kind: "create", directory: "Brand" } }))
      .rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(service.handle("design.directory.change", { workspaceId, change: { kind: "hide", directory: "Brand" } }, { remote: true }))
      .rejects.toMatchObject({ code: "REMOTE_RESTRICTED" });
    await expect(call("design.directory.change", { change: { kind: "remove", directory: "Brand" } })).rejects.toThrow();
    expect(existsSync(path.join(repo, "Brand"))).toBe(false);
    expect((await listing()).directories).toEqual(["Brand", "Renamed"]);
  });
});
