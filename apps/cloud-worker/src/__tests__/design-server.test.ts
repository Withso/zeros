import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DesignEngine } from "../design-server/engine";
import { configureDesignHost } from "../design-server/host-state";
import { designPreparedFrameKey } from "@zeros/design-runtime/frame-confirm";
import { resolveGitdir } from "../design-server/git-dir";
import { opSettingsResolve, opSettingsWrite } from "../design-server/host/settings-ops";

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
      { owner: { workspaceId: string; placement: string; organizationId: string }; catalogRevision: string; directoryId: string; frames?: { file: string }[]; snapshot: { frames: { file: string }[] } };
    expect(navigation.owner).toMatchObject({ workspaceId: KEY, placement: "cloud" });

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

  it("refuses a workspace the VM does not serve", async () => {
    await expect(engine.handle("design.snapshot", { workspaceId: "cloud://11111111-1111-4111-8111-111111111111/33333333-3333-4333-8333-333333333333" }, admission))
      .rejects.toThrow();
  });
});
