import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { openCopySource, stageWorkspaceCopy, verifyWorkspaceCopy, type CopyEndpoint } from "../copy-verification";

function fixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "verified copy ")));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const operationId = randomUUID();
  function endpoint(placement: "local" | "remote"): CopyEndpoint {
    return {
      operationId, placement, accountId: "actor", owner: "organization", ownerId: "team", projectId: "project", workspaceId: randomUUID(),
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
  const archive = vi.fn(async () => {});
  const move = { archiveIfCurrent: archive, withExclusiveAccess: async (_id: string, body: () => Promise<void>) => body() };
  return { source, target, put, operationId, archive, move };
}

it("serves only inventoried bytes and verifies independent workspaces across every repository", async () => {
  const { source, target, put, archive, move } = fixture();
  put(source, 0, ".env", "private");
  const opened = await openCopySource(source.machineId, () => source);
  expect(await opened.read("two", "asset.bin")).toEqual(Buffer.from([255, 0, 33]));
  expect(JSON.stringify(opened.summary)).not.toContain(source.repositories[0]!.root);
  expect(opened.summary.omissions).toBeGreaterThan(0);
  await expect(opened.read("one", ".env")).rejects.toThrow();
  await expect(opened.read("two", "../one/draft.txt")).rejects.toThrow();
  await expect(opened.read("one", "asset.bin")).rejects.toThrow();
  const receipt = await verifyWorkspaceCopy(opened, target.machineId, () => target, move);
  expect(receipt.archiveAvailable).toBe(false);
  await expect(receipt.confirmArchive(receipt.confirmation)).rejects.toThrow();
  expect(archive).not.toHaveBeenCalled();
  put(source, 0, "draft.txt", "different");
  await expect(opened.read("one", "draft.txt")).rejects.toThrow();
  await expect(verifyWorkspaceCopy(opened, target.machineId, () => target)).rejects.toThrow();
});

it("requires a new identity, complete contents and matching history before offering archive", async () => {
  const { source, target, put } = fixture();
  const opened = await openCopySource(source.machineId, () => source);
  const check = (changes: Partial<CopyEndpoint>) => verifyWorkspaceCopy(opened, target.machineId, () => ({ ...target, ...changes }));
  for (const change of [{ workspaceId: source.workspaceId }, { operationId: randomUUID() }, { accountId: "other" },
    { ownerId: "another-team" }, { repositories: target.repositories.slice(0, 1) }, { historyDigest: null }])
    await expect(check(change)).rejects.toThrow();
  put(target, 1, "asset.bin", Buffer.from([0, 0, 33]));
  await expect(check({})).rejects.toThrow();
});

it.each(["files", "ownership", "permission", "history", "destination"])("withholds Move when %s changes after verification", async what => {
  const { source, target, put, archive, move } = fixture();
  const opened = await openCopySource(source.machineId, () => source);
  const receipt = await verifyWorkspaceCopy(opened, target.machineId, () => target, move);
  expect(receipt.archiveAvailable).toBe(true);
  if (what === "files") put(source, 0, "draft.txt", "late change");
  if (what === "ownership") source.ownerId = "other";
  if (what === "permission") source.canArchive = false;
  if (what === "history") source.historyDigest = "b".repeat(64);
  if (what === "destination") put(target, 1, "new.txt", "changed");
  await expect(receipt.confirmArchive(receipt.confirmation)).rejects.toThrow();
  expect(archive).not.toHaveBeenCalled();
});

it("uses one confirmation and never retries an archive whose outcome is unknown", async () => {
  const { source, target, operationId, archive, move } = fixture();
  const receipt = await verifyWorkspaceCopy(await openCopySource(source.machineId, () => source), target.machineId, () => target, move);
  archive.mockRejectedValueOnce(new Error("lost acknowledgement"));
  await expect(receipt.confirmArchive("other")).rejects.toThrow();
  expect(archive).not.toHaveBeenCalled();
  await expect(receipt.confirmArchive(receipt.confirmation)).rejects.toThrow();
  await expect(receipt.confirmArchive(receipt.confirmation)).rejects.toThrow();
  expect(archive).toHaveBeenCalledTimes(1);
  expect(archive).toHaveBeenCalledWith(expect.objectContaining({ operationId, workspaceId: source.workspaceId,
    expectedWorkspaceRevision: source.workspaceRevision, expectedAccessRevision: source.accessRevision }));
});

it("requires a machine-local binding and an explicit grant from both owners", async () => {
  const { source, target, move } = fixture();
  await expect(openCopySource(target.machineId, () => source)).rejects.toThrow();
  source.allowCrossOwner = true;
  const opened = await openCopySource(source.machineId, () => source);
  target.owner = "personal";
  await expect(verifyWorkspaceCopy(opened, source.machineId, () => target)).rejects.toThrow();
  await expect(verifyWorkspaceCopy(opened, target.machineId, () => target)).rejects.toThrow();
  target.allowCrossOwner = true;
  expect((await verifyWorkspaceCopy(opened, target.machineId, () => target, move)).archiveAvailable).toBe(true);
});

it("does not revive an export after an observed permission loss or trust an edited summary", async () => {
  const { source } = fixture();
  let allowed = true;
  const opened = await openCopySource(source.machineId, () => allowed ? source : undefined);
  opened.summary.repositories[0]!.files[0]!.path = ".git/config";
  await expect(opened.read("one", ".git/config")).rejects.toThrow();
  allowed = false;
  await expect(opened.read("one", "draft.txt")).rejects.toThrow();
  allowed = true;
  await expect(opened.read("one", "draft.txt")).rejects.toThrow();
});

it("does not mistake matching working bytes for preservation of a staged edit", async () => {
  const { source, target, put, move } = fixture();
  const root = source.repositories[0]!.root;
  put(source, 0, "draft.txt", "staged-only");
  execFileSync("git", ["add", "draft.txt"], { cwd: root });
  put(source, 0, "draft.txt", "new");
  const opened = await openCopySource(source.machineId, () => source);
  const receipt = await verifyWorkspaceCopy(opened, target.machineId, () => target, move);
  expect(receipt.archiveAvailable).toBe(false);
});

it("rejects aliases of a physical repository even under a second device registration", async () => {
  const { source, target } = fixture();
  target.repositories[0]!.root = source.repositories[0]!.root;
  const opened = await openCopySource(source.machineId, () => source);
  await expect(verifyWorkspaceCopy(opened, target.machineId, () => target)).rejects.toThrow();
});

it("only offers Copy when the endpoints cannot lock both workspace revisions", async () => {
  const { source, target } = fixture();
  const opened = await openCopySource(source.machineId, () => source);
  const receipt = await verifyWorkspaceCopy(opened, target.machineId, () => target);
  expect(receipt.archiveAvailable).toBe(false);
  await expect(receipt.confirmArchive(receipt.confirmation)).rejects.toThrow();
});

function stagedFixture() {
  const h = fixture();
  const first = join(h.target.repositories[0]!.root, "draft.txt");
  const second = join(h.target.repositories[1]!.root, "asset.bin");
  unlinkSync(first);
  unlinkSync(second);
  const lease = {
    withExclusiveStaging: async (_operation: string, work: () => Promise<void>) => work(),
    current: () => true,
  };
  return { ...h, first, second, lease };
}

it.skipIf(process.platform === "win32")("stages two repositories, preserves binary and executable content and resumes without rewriting", async () => {
  const { source, target, lease, first, second, put } = stagedFixture();
  put(source, 0, ".env", "private");
  const nested = join(source.repositories[0]!.root, "nested");
  mkdirSync(nested);
  writeFileSync(join(nested, "launch"), "test", { mode: 0o700 });
  const opened = await openCopySource(source.machineId, () => source);
  opened.summary.repositories[0]!.files[0]!.path = "../outside";
  const run = () => stageWorkspaceCopy(opened, target.machineId, () => target, lease);
  expect(await run()).toMatchObject({ written: 3, retained: 0, omissions: 1 });
  expect(readFileSync(first, "utf8")).toBe("new");
  expect(readFileSync(second)).toEqual(Buffer.from([255, 0, 33]));
  expect(existsSync(join(target.repositories[0]!.root, ".env"))).toBe(false);
  expect(await run()).toMatchObject({ written: 0, retained: 3, omissions: 1 });
});

it.skipIf(process.platform === "win32")("stops on lost staging rights, then resumes only complete files", async () => {
  const { source, target, lease, first, second } = stagedFixture();
  const opened = await openCopySource(source.machineId, () => source);
  await expect(stageWorkspaceCopy(opened, target.machineId, () => target, {
    ...lease, current: () => !existsSync(first),
  })).rejects.toThrow();
  expect(readFileSync(first, "utf8")).toBe("new");
  expect(existsSync(second)).toBe(false);
  expect(await stageWorkspaceCopy(opened, target.machineId, () => target, lease)).toMatchObject({ written: 1, retained: 1 });
});

it.each(["noncanonical root", "different file", "revoked", "another account", "swapped source", "no lease", "same checkout"])(
  "stages no file on %s", async scenario => {
    const { source, target, first, lease, put } = stagedFixture();
    const opened = await openCopySource(source.machineId, () => source);
    if (scenario === "noncanonical root") target.repositories[0]!.root += "/";
    if (scenario === "different file") put(target, 1, "asset.bin", "local change");
    if (scenario === "another account") target.accountId = "other";
    if (scenario === "swapped source") put(source, 1, "asset.bin", "changed");
    if (scenario === "revoked") lease.current = () => false;
    if (scenario === "no lease") lease.withExclusiveStaging = async () => {};
    if (scenario === "same checkout") target.repositories[1]!.root = source.repositories[1]!.root;
    await expect(stageWorkspaceCopy(opened, target.machineId, () => target, lease)).rejects.toThrow();
    expect(existsSync(first)).toBe(false);
  });

it.skipIf(process.platform === "win32")("never stages through a symlink into another checkout", async () => {
  const { source, target, first, lease } = stagedFixture();
  const folder = join(source.repositories[0]!.root, "nested");
  mkdirSync(folder);
  writeFileSync(join(folder, "file"), "source");
  symlinkSync(target.repositories[1]!.root, join(target.repositories[0]!.root, "nested"));
  const opened = await openCopySource(source.machineId, () => source);
  await expect(stageWorkspaceCopy(opened, target.machineId, () => target, lease)).rejects.toThrow();
  expect(existsSync(join(target.repositories[1]!.root, "file"))).toBe(false);
  expect(existsSync(first)).toBe(false);
});

it.skipIf(process.platform === "win32")("rejects a remounted destination after reading bytes and before making directories", async () => {
  const { source, target, first, lease } = stagedFixture();
  const opened = await openCopySource(source.machineId, () => source);
  const read = opened.read.bind(opened);
  vi.spyOn(opened, "read").mockImplementationOnce(async (id, path) => {
    const bytes = await read(id, path);
    const root = target.repositories[0]!.root;
    renameSync(root, root + "-detached");
    mkdirSync(root);
    return bytes;
  });
  await expect(stageWorkspaceCopy(opened, target.machineId, () => target, lease)).rejects.toThrow();
  expect(existsSync(first)).toBe(false);
});

it.skipIf(process.platform === "win32")("does not start a delayed callback after the reservation ends", async () => {
  const { source, target, first, lease } = stagedFixture();
  let late!: () => Promise<void>;
  const opened = await openCopySource(source.machineId, () => source);
  await expect(stageWorkspaceCopy(opened, target.machineId, () => target, {
    ...lease, withExclusiveStaging: async (_id, body) => { late = body; },
  })).rejects.toThrow();
  await expect(late()).rejects.toThrow();
  expect(existsSync(first)).toBe(false);
});

it("cannot dispatch an archive callback after leaving exclusive access", async () => {
  const { source, target, archive } = fixture();
  let saved!: () => Promise<void>;
  const opened = await openCopySource(source.machineId, () => source);
  const receipt = await verifyWorkspaceCopy(opened, target.machineId, () => target, {
    archiveIfCurrent: archive, withExclusiveAccess: async (_id, body) => { saved = body; },
  });
  await expect(receipt.confirmArchive(receipt.confirmation)).rejects.toThrow();
  await expect(saved()).rejects.toThrow();
  expect(archive).not.toHaveBeenCalled();
});

it("rejects the same repository names in a different project before offering archive", async () => {
  const { source, target, move } = fixture();
  target.projectId = "another";
  const opened = await openCopySource(source.machineId, () => source);
  await expect(verifyWorkspaceCopy(opened, target.machineId, () => target, move)).rejects.toThrow();
});

it("refuses an apparently independent checkout inside the source's Git directory", async () => {
  const { source, target, move } = fixture();
  const nested = join(source.repositories[0]!.root, ".git", "nested");
  renameSync(target.repositories[0]!.root, nested);
  target.repositories[0]!.root = nested;
  const opened = await openCopySource(source.machineId, () => source);
  await expect(verifyWorkspaceCopy(opened, target.machineId, () => target, move)).rejects.toThrow();
});

it.skipIf(process.platform === "win32")("requires fresh staging for an orphaned private temporary file and never removes it", async () => {
  const { source, target, first, lease } = stagedFixture();
  const path = join(target.repositories[0]!.root, ".zeros-copy-" + randomUUID());
  writeFileSync(path, "owned by someone else");
  const opened = await openCopySource(source.machineId, () => source);
  await expect(stageWorkspaceCopy(opened, target.machineId, () => target, lease)).rejects.toThrow();
  expect(readFileSync(path, "utf8")).toBe("owned by someone else");
  expect(existsSync(first)).toBe(false);
});
