import { EventEmitter } from "node:events";
import { shell } from "electron";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, expect, it, vi } from "vitest";
import { openInApp } from "../ipc/commands/open-apps";
import { openInTerminal, openItemDefault, resolveOpenItem, revealInFinder, setCloudItemFolderResolver } from "../ipc/commands/shell";

vi.mock("electron", () => ({ shell: { showItemInFolder: vi.fn(), openPath: vi.fn(async () => "") } }));
vi.mock("node:fs/promises", async original => ({
  ...await original<typeof import("node:fs/promises")>(),
  access: async (p: string) => {
    if (p !== "/Applications/Cursor.app") throw Error("missing");
  },
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  execFile: vi.fn((_cmd: string, args: string[], _: unknown, done: (err: Error | null, stdout?: string) => void) => {
    if (args.includes("CFBundleIdentifier")) done(null, "com.todesktop.230313mzl4w4u92");
    else done(Error("unavailable"));
  }),
  spawn: vi.fn(() => {
    const child = Object.assign(new EventEmitter(), { unref() {} });
    queueMicrotask(() => {
      child.emit("spawn");
      child.emit("close", 0);
    });
    return child;
  }),
}));

const file = fileURLToPath(import.meta.url);
const folder = dirname(file);
const localRoot = (folder: string) => ({ kind: "local", folder });
const parent = dirname(folder);
const target = (path: string) => ({ root: localRoot(parent), path: relative(parent, path), item: true });
beforeEach(() => vi.clearAllMocks());

it.each([file, folder])(
  "passes the selected item to the installed editor (%s)",
  async (path) => {
    await openInApp({ appId: "cursor", ...target(path) }, {} as never);
    expect(spawn).toHaveBeenCalledWith(
      "open",
      ["-a", "/Applications/Cursor.app", path],
      expect.anything(),
    );
  },
);

it.each([file, folder])(
  "opens Terminal at the item's directory (%s)",
  async (path) => {
    await openInTerminal(target(path), {} as never);
    expect(spawn).toHaveBeenCalledWith(
      "open",
      ["-a", "Terminal", folder],
      expect.anything(),
    );
  },
);

it("checks the current item and revalidates before launch", async () => {
  const root = mkdtempSync(join(tmpdir(), "open-item-"));
  const path = join(root, "recreated.ts");
  const args = { appId: "cursor", root: localRoot(root), path: "recreated.ts", item: true };
  try {
    expect(await resolveOpenItem(args, {} as never)).toBeNull();
    writeFileSync(path, "");
    expect(await resolveOpenItem(args, {} as never)).toBe(realpathSync(path));
    rmSync(path);
    await expect(openInApp(args, {} as never)).rejects.toThrow();
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(["//net/share", "/Network/share", folder + "/../a"])(
  "refuses unsafe workspace roots for availability and launch (%s)",
  async (folder) => {
    const args = { appId: "cursor", path: "a", root: localRoot(folder), item: true };
    expect(await resolveOpenItem(args, {} as never)).toBeNull();
    await expect(
      openInApp(args, {} as never),
    ).rejects.toThrow();
    expect(spawn).not.toHaveBeenCalled();
  },
);

it("keeps directory semantics for workspace callers", async () => {
  await expect(
    openInApp({ appId: "cursor", path: file }, {} as never),
  ).rejects.toThrow(/not a directory/);
  expect(() => openInTerminal({ path: file }, {} as never)).toThrow(
    /not a directory/,
  );
  expect(spawn).not.toHaveBeenCalled();
});

it("expands a home-relative workspace without normalizing away traversal", async () => {
  const root = mkdtempSync(join(homedir(), ".zeros-open-item-"));
  try {
    const path = relative(homedir(), root);
    expect(await resolveOpenItem({ path, root: localRoot("~") }, {} as never)).toBe(realpathSync(root));
    expect(
      await resolveOpenItem({ path: "file", root: localRoot("~/" + path + "/..") }, {} as never),
    ).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("confines local item availability and launches to the workspace", async () => {
  const fixture = mkdtempSync(join(tmpdir(), "open-item-scope-"));
  const workspace = join(fixture, "workspace");
  const outside = join(fixture, "workspace-other");
  mkdirSync(workspace);
  mkdirSync(outside);
  const outsideFile = join(outside, "outside.ts");
  writeFileSync(outsideFile, "");
  symlinkSync(outsideFile, join(workspace, "file-link"));
  symlinkSync(outside, join(workspace, "dir-link"));
  const workspaceAlias = join(fixture, "workspace-alias");
  symlinkSync(workspace, workspaceAlias);
  const insideFile = join(workspace, "inside.ts");
  writeFileSync(insideFile, "");
  const root = { kind: "local", folder: workspace };
  try {
    for (const path of [outsideFile, "file-link", "dir-link"]) {
      const args = { root, path, item: true, appId: "cursor" };
      expect(await resolveOpenItem(args, {} as never)).toBeNull();
      await expect(openInApp(args, {} as never)).rejects.toThrow();
      await expect(revealInFinder(args, {} as never)).rejects.toThrow();
      expect(() => openInTerminal(args, {} as never)).toThrow();
    }
    expect(spawn).not.toHaveBeenCalled();
    expect(shell.showItemInFolder).not.toHaveBeenCalled();
    expect(await resolveOpenItem({ root: localRoot(workspaceAlias), path: "inside.ts" }, {} as never)).toBe(realpathSync(insideFile));
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

it("resolves the active Cloud replica by workspace id at probe and launch", async () => {
  const fixture = mkdtempSync(join(tmpdir(), "open-item-cloud-"));
  const replica = realpathSync(fixture);
  const subfolder = join(replica, "repo");
  mkdirSync(subfolder);
  writeFileSync(join(replica, "sibling.ts"), "");
  writeFileSync(join(subfolder, "current.ts"), "");
  symlinkSync("current.ts", join(subfolder, "alias.ts"));
  symlinkSync("../sibling.ts", join(subfolder, "sibling.ts"));
  const root = { kind: "cloud", workspaceId: "workspace", relativePath: "repo" };
  const args = { root, path: "alias.ts", item: true };
  let currentFolder: string | undefined = replica;
  const resolve = vi.fn(() => currentFolder);
  setCloudItemFolderResolver(resolve);
  try {
    expect(await resolveOpenItem(args, {} as never)).toBe(join(subfolder, "current.ts"));
    await revealInFinder(args, {} as never);
    expect(shell.showItemInFolder).toHaveBeenCalledWith(join(subfolder, "current.ts"));
    expect(await resolveOpenItem({ root, path: "sibling.ts" }, {} as never)).toBeNull();
    expect(resolve).toHaveBeenCalledWith(root.workspaceId, expect.anything());
    currentFolder = undefined;
    expect(await resolveOpenItem(args, {} as never)).toBeNull();
    await expect(revealInFinder(args, {} as never)).rejects.toThrow(/not synced/);
    expect(shell.showItemInFolder).toHaveBeenCalledTimes(1);
  } finally {
    setCloudItemFolderResolver(undefined);
    rmSync(replica, { recursive: true, force: true });
  }
});

it("opens a workspace document in its default app, never code that can run", async () => {
  const root = mkdtempSync(join(tmpdir(), "open-default-"));
  const open = (path: string) => openItemDefault({ root: localRoot(root), path }, {} as never);
  try {
    writeFileSync(join(root, "build.zip"), "zip");
    await open("build.zip");
    expect(shell.openPath).toHaveBeenCalledWith(realpathSync(join(root, "build.zip")));
    vi.mocked(shell.openPath).mockClear();
    for (const name of ["run.command", "Installer.pkg", "link.webloc", "tool.sh"]) {
      writeFileSync(join(root, name), "");
      await expect(open(name)).rejects.toThrow(/can run code/);
    }
    writeFileSync(join(root, "binary"), "");
    chmodSync(join(root, "binary"), 0o755);
    await expect(open("binary")).rejects.toThrow(/can run code/);
    mkdirSync(join(root, "Thing.app"));
    await expect(open("Thing.app")).rejects.toThrow();
    await expect(open("../outside.zip")).rejects.toThrow();
    expect(shell.openPath).not.toHaveBeenCalled();
    vi.mocked(shell.openPath).mockResolvedValueOnce("No application knows how to open this file.");
    await expect(open("build.zip")).rejects.toThrow(/No application/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("reports missing targets for Finder and Terminal without exposing the path", async () => {
  for (const handler of [revealInFinder, openInTerminal]) {
    for (const args of [{ open: true, path: join(folder, "absent-folder") }, target(join(folder, "absent-file"))]) {
      await expect(Promise.resolve().then(() => handler(args, {} as never))).rejects.toMatchObject({ code: "targetGone" });
    }
  }
});
