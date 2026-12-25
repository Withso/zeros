import { execFileSync } from "node:child_process";
import { cpSync, renameSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createWorkspace, setStateRootForTesting } from "../git";
import { ZerosEngine } from "../zeros-engine";

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "zeros-design-folder-commit-")));
  vi.stubEnv("ZEROS_DATA_DIR", path.join(root, "private"));
  setStateRootForTesting(path.join(root, "state"));
});
afterEach(async () => {
  setStateRootForTesting(null);
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

async function workspaceWithDesigns() {
  const repo = path.join(root, "repo");
  await mkdir(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.com");
  await writeFile(path.join(repo, "code.txt"), "Code\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "initial");
  const { path: checkout, workspaceId } = await createWorkspace({ repoRoot: repo, repoSlug: "folder-commit" });
  const engine = new ZerosEngine({ root: repo, port: 29921 });
  let requests = 0;
  const call = async (op: string, params: Record<string, unknown>) => {
    const id = `request-${++requests}`;
    const sent: Array<{ requestId?: string; result?: unknown; message?: string }> = [];
    await (engine as unknown as { handleWorkspaceMessage(message: unknown, client: unknown): Promise<void> }).handleWorkspaceMessage(
      { type: "WORKSPACE_REQUEST", source: "browser", id, timestamp: 1, op, params: { workspaceId, ...params } },
      { id: "desktop", kind: "local", send: (message: (typeof sent)[number]) => sent.push(message), close: vi.fn() },
    );
    const answer = sent.find((message) => message.requestId === id);
    expect(answer, `${op}: ${answer?.message}`).toHaveProperty("result");
    return answer!.result;
  };
  const { snapshot } = (await call("design.initialize", {})) as { snapshot: { directory: string } };
  await call("design.frame.create", { title: "Hero" });
  await call("design.directory.change", { change: { kind: "create", directory: "Brand" } });
  git(checkout, "add", "-A");
  git(checkout, "commit", "-qm", "designs");
  return { call, checkout, directory: snapshot.directory };
}

it.each(["renamed", "hidden", "renamed outside Zeros", "deleted outside Zeros", "copied outside Zeros"])(
  "stages, unstages and commits a Design folder that was %s",
  async (how) => {
    const { call, checkout, directory } = await workspaceWithDesigns();
    if (how === "renamed") await call("design.directory.change", { change: { kind: "rename", directory, name: "Renamed" } });
    else if (how === "hidden") await call("design.directory.change", { change: { kind: "hide", directory } });
    else if (how === "deleted outside Zeros") rmSync(path.join(checkout, directory), { recursive: true });
    else if (how === "copied outside Zeros") cpSync(path.join(checkout, directory), path.join(checkout, "Copy"), { recursive: true });
    else renameSync(path.join(checkout, directory), path.join(checkout, "Renamed"));
    const paths = git(checkout, "status", "--porcelain", "-z", "-uall", "--no-renames").split("\0").filter(Boolean).map((line) => line.slice(3));

    await call("git.stage", { paths });
    await call("git.unstage", { paths });
    await call("git.stage", { paths });
    await call("git.commit", { message: "move the folder" });

    expect(git(checkout, "status", "--porcelain")).toBe("");
  },
  60_000,
);

it("keeps Design open when a rename is discarded", async () => {
  const { call, checkout, directory } = await workspaceWithDesigns();
  await call("design.directory.change", { change: { kind: "rename", directory, name: "Renamed" } });
  const paths = git(checkout, "diff", "--name-only", "-z").split("\0").filter(Boolean);

  await call("git.discard", { paths });

  // Git writes the old folder again, beside the new one and with its ID.
  expect(await call("design.listDirectories", {})).toMatchObject({ directories: ["Brand", "Renamed"], hidden: [directory] });
  await call("design.snapshot", { directory: "Renamed" });
}, 60_000);
