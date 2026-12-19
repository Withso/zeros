import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DesignEngine } from "../design-server/engine";
import { configureDesignHost } from "../design-server/host-state";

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

    const status = await engine.handle("design.status", { workspaceId: KEY }, admission);
    expect(status).toBeTruthy();
  });

  it("refuses a workspace the VM does not serve", async () => {
    await expect(engine.handle("design.snapshot", { workspaceId: "cloud://11111111-1111-4111-8111-111111111111/33333333-3333-4333-8333-333333333333" }, admission))
      .rejects.toThrow();
  });
});
