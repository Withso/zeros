import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openCopySource, verifyWorkspaceCopy, type CopyEndpoint } from "../copy-verification";

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "verified copy ")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const operationId = randomUUID();
  function endpoint(placement: "local" | "remote"): CopyEndpoint {
    return {
      operationId, placement, accountId: "actor", ownerId: "team", projectId: "project", workspaceId: randomUUID(),
      machineId: randomUUID(), accessRevision: "grant1", workspaceRevision: "initial",
      historyDigest: "a".repeat(64), allowCrossOwner: false, canArchive: true,
      repositories: ["one", "two"].map(id => {
        const root = join(dir, placement, id);
        mkdirSync(root, { recursive: true });
        execFileSync("git", ["init", "-q"], { cwd: root });
        return { root, id, gitHead: null };
      }),
    };
  }
  const source = endpoint("local");
  const target = endpoint("remote");
  const put = (where: CopyEndpoint, index: number, name: string, data: string | Buffer) =>
    writeFileSync(join(where.repositories[index]!.root, name), data);
  for (const where of [source, target]) {
    put(where, 0, "draft.txt", "new");
    put(where, 1, "asset.bin", Buffer.from([255, 0, 33]));
  }
  return { source, target, put, operationId };
}

it("serves only inventoried bytes and verifies independent workspaces across every repository", async () => {
  const { source, target, put } = fixture();
  put(source, 0, ".env", "private");
  const opened = await openCopySource(() => source);
  expect(await opened.read("two", "asset.bin")).toEqual(Buffer.from([255, 0, 33]));
  expect(JSON.stringify(opened.summary)).not.toContain(source.repositories[0]!.root);
  expect(opened.summary.omissions).toBeGreaterThan(0);
  await expect(opened.read("one", ".env")).rejects.toThrow();
  await expect(opened.read("two", "../one/draft.txt")).rejects.toThrow();
  await expect(opened.read("one", "asset.bin")).rejects.toThrow();
  const receipt = await verifyWorkspaceCopy(opened, () => target);
  expect(receipt.archiveAvailable).toBe(false);
  const archive = vi.fn();
  await expect(receipt.confirmArchive(receipt.confirmation, archive)).rejects.toThrow();
  expect(archive).not.toHaveBeenCalled();
  put(source, 0, "draft.txt", "different");
  await expect(opened.read("one", "draft.txt")).rejects.toThrow();
  await expect(verifyWorkspaceCopy(opened, () => target)).rejects.toThrow();
});

it("requires a new identity, complete contents and matching history before offering archive", async () => {
  const { source, target, put } = fixture();
  const opened = await openCopySource(() => source);
  const check = (changes: Partial<CopyEndpoint>) => verifyWorkspaceCopy(opened, () => ({ ...target, ...changes }));
  for (const change of [{ workspaceId: source.workspaceId }, { operationId: randomUUID() }, { accountId: "other" },
    { ownerId: "another-team" }, { repositories: target.repositories.slice(0, 1) }, { historyDigest: null }])
    await expect(check(change)).rejects.toThrow();
  put(target, 1, "asset.bin", Buffer.from([0, 0, 33]));
  await expect(check({})).rejects.toThrow();
});

it.each(["files", "ownership", "permission", "history", "destination"])("withholds Move when %s changes after verification", async what => {
  const { source, target, put } = fixture();
  const opened = await openCopySource(() => source);
  const receipt = await verifyWorkspaceCopy(opened, () => target);
  expect(receipt.archiveAvailable).toBe(true);
  if (what === "files") put(source, 0, "draft.txt", "late change");
  if (what === "ownership") source.ownerId = "other";
  if (what === "permission") source.canArchive = false;
  if (what === "history") source.historyDigest = "b".repeat(64);
  if (what === "destination") put(target, 1, "new.txt", "changed");
  const archive = vi.fn();
  await expect(receipt.confirmArchive(receipt.confirmation, archive)).rejects.toThrow();
  expect(archive).not.toHaveBeenCalled();
});

it("uses one confirmation and never retries an archive whose outcome is unknown", async () => {
  const { source, target, operationId } = fixture();
  const receipt = await verifyWorkspaceCopy(await openCopySource(() => source), () => target);
  const archive = vi.fn(async () => { throw new Error("lost acknowledgement"); });
  await expect(receipt.confirmArchive("other", archive)).rejects.toThrow();
  expect(archive).not.toHaveBeenCalled();
  await expect(receipt.confirmArchive(receipt.confirmation, archive)).rejects.toThrow();
  await expect(receipt.confirmArchive(receipt.confirmation, archive)).rejects.toThrow();
  expect(archive).toHaveBeenCalledTimes(1);
  expect(archive).toHaveBeenCalledWith(expect.objectContaining({ operationId, workspaceId: source.workspaceId,
    expectedWorkspaceRevision: source.workspaceRevision, expectedAccessRevision: source.accessRevision }));
});
