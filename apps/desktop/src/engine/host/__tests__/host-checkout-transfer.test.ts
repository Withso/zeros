import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { checkoutReads, checkoutWrites, MAX_RESUMABLE_BYTES, MAX_TRANSFER_BYTES } from "../../../../shared/remote-checkout-contract";
import { getWorkspaceById } from "../../git/state";
import { UPLOAD_LIMITS } from "../checkout-uploads";
import { RealHostEnginePort } from "../engine-port";
import { HostRepositories } from "../repositories";
import { openHostProfile } from "../start";
import { profileRoot } from "./profile-fixtures";

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const MiB = 1024 * 1024;

async function checkout() {
  const folder = mkdtempSync(join(realpathSync.native(tmpdir()), "ht-"));
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const root = profileRoot(join(folder, "host"));
  const repo = join(folder, "web");
  mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", ...args], {
    cwd, encoding: "utf8", env: { PATH: process.env.PATH, HOME: folder, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "fixture\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-q", "-m", "fixture");
  const host = openHostProfile({ root });
  onTestFinished(() => host.release());
  const repositories = new HostRepositories(host.hostDb, { profileRoot: root, desktopRoots: host.desktopRoots });
  repositories.approve("web", repo);
  const clock = { now: Date.now() };
  const port = new RealHostEnginePort(repositories, () => {}, () => clock.now);
  const nativeWorkspaceId = port.allocateNativeWorkspaceId("transfer");
  const workspaceId = randomUUID();
  await port.createWorkspace({ operationId: randomUUID(), workspaceId, nativeWorkspaceId, repositoryId: "web" });
  const path = getWorkspaceById(nativeWorkspaceId)!.path;
  const scope = { hostId: randomUUID(), profileId: randomUUID(), controllerId: randomUUID(), grantEpoch: 1, workspaceId, bindingGeneration: 1 };
  const upload = (params: Record<string, unknown>, as = scope) =>
    port.changeCheckout(nativeWorkspaceId, "web", { operation: "checkout.upload", params } as never, () => true, as);
  const read = (params: Record<string, unknown>) =>
    port.readCheckout(nativeWorkspaceId, "web", { operation: "checkout.read", params } as never);
  const staged = () => existsSync(join(root, "uploads")) ? readdirSync(join(root, "uploads")) : [];
  return { root, path, git, clock, port, nativeWorkspaceId, scope, upload, read, staged };
}

function chunks(bytes: Buffer, uploadId = randomUUID(), extra: Record<string, unknown> = {}) {
  const declared = { uploadId, path: "assets/large.bin", size: bytes.length, digest: sha256(bytes), ...extra };
  return (offset: number, length = MAX_TRANSFER_BYTES, data = bytes) =>
    ({ ...declared, offset, encoding: "base64", base64: data.subarray(offset, offset + length).toString("base64") });
}

const patterned = (size: number) => {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + (i >> 13)) & 0xff;
  return bytes;
};

it("stages chunks outside the checkout, accepts repeats, refuses gaps and places the file once every byte matches", async () => {
  const c = await checkout();
  mkdirSync(join(c.path, "assets"));
  const bytes = patterned(5 * MiB + 17);
  const chunk = chunks(bytes);
  const first = chunk(0);
  expect(await c.upload(first)).toEqual({ uploadId: first.uploadId, state: "receiving", received: 2 * MiB });
  expect(existsSync(join(c.path, "assets/large.bin"))).toBe(false);
  expect(c.git(c.path, "status", "--porcelain", "--untracked-files=all")).toBe("");
  expect(c.staged().sort()).toEqual([first.uploadId + ".json", first.uploadId + ".part"]);
  expect(await c.upload(first)).toEqual({ uploadId: first.uploadId, state: "receiving", received: 2 * MiB });
  expect(await c.upload(chunk(4 * MiB))).toBeNull();
  expect(await c.upload({ ...chunk(2 * MiB), size: bytes.length + 1 })).toBeNull();
  expect(await c.upload(chunk(2 * MiB), { ...c.scope, controllerId: randomUUID() })).toBeNull();
  expect(await c.upload(chunk(MiB))).toEqual({ uploadId: first.uploadId, state: "receiving", received: 3 * MiB });
  expect(await c.upload(chunk(3 * MiB))).toEqual({ uploadId: first.uploadId, state: "receiving", received: 5 * MiB });
  expect(await c.upload(chunk(5 * MiB))).toEqual({ uploadId: first.uploadId, state: "written", path: "assets/large.bin", digest: sha256(bytes) });
  expect(readFileSync(join(c.path, "assets/large.bin")).equals(bytes)).toBe(true);
  expect(c.git(c.path, "status", "--porcelain")).toBe(" A assets/large.bin\n");
  expect(c.staged()).toEqual([]);
  // A lost final reply resent: the upload is gone, so the controller checks the file instead of starting over.
  expect(await c.upload(chunk(5 * MiB))).toEqual({ uploadId: first.uploadId, state: "restart" });

  const ranged = await c.read({ path: "assets/large.bin", encoding: "base64", offset: 4 * MiB, maxBytes: MAX_TRANSFER_BYTES });
  expect(ranged).toMatchObject({ path: "assets/large.bin", digest: sha256(bytes), offset: 4 * MiB, size: bytes.length });
  expect(Buffer.from((ranged as { base64: string }).base64, "base64").equals(bytes.subarray(4 * MiB))).toBe(true);
  expect(await c.read({ path: "assets/large.bin", encoding: "base64", offset: bytes.length })).toMatchObject({ base64: "", size: bytes.length });
  await expect(c.read({ path: "assets/large.bin", encoding: "base64", offset: bytes.length + 1 })).rejects.toThrow();
  await expect(c.read({ path: "assets/large.bin", encoding: "base64", maxBytes: MAX_TRANSFER_BYTES })).rejects.toThrow();

  // Rename and delete verify files past the single-request limit too.
  const moved = await c.port.changeCheckout(c.nativeWorkspaceId, "web", {
    operation: "checkout.rename", params: { path: "assets/large.bin", expectedDigest: sha256(bytes), to: "assets/moved.bin" },
  }, () => true);
  expect(moved).toEqual({ path: "assets/moved.bin", digest: sha256(bytes) });
  expect(readFileSync(join(c.path, "assets/moved.bin")).equals(bytes)).toBe(true);
  expect(await c.port.changeCheckout(c.nativeWorkspaceId, "web", {
    operation: "checkout.delete", params: { path: "assets/moved.bin", expectedDigest: sha256(bytes) },
  }, () => true)).toEqual({ path: "assets/moved.bin", digest: sha256(bytes) });
  expect(existsSync(join(c.path, "assets/moved.bin"))).toBe(false);
});

it("replaces a tracked file only with its expected digest, and drops an upload whose bytes do not match", async () => {
  const c = await checkout();
  const bytes = patterned(3 * MiB);
  const prior = sha256(Buffer.from("fixture\n"));
  const replace = chunks(bytes, randomUUID(), { path: "README.md", expectedDigest: prior });
  expect(await c.upload(replace(0))).toMatchObject({ state: "receiving", received: 2 * MiB });
  expect(readFileSync(join(c.path, "README.md"), "utf8")).toBe("fixture\n");
  expect(await c.upload(replace(2 * MiB))).toMatchObject({ state: "written", path: "README.md", digest: sha256(bytes) });
  expect(readFileSync(join(c.path, "README.md")).equals(bytes)).toBe(true);

  const stale = chunks(patterned(MiB), randomUUID(), { path: "README.md", expectedDigest: prior });
  expect(await c.upload(stale(0))).toBeNull();
  expect(readFileSync(join(c.path, "README.md")).equals(bytes)).toBe(true);
  expect(c.staged()).toEqual([]);

  const corrupt = chunks(bytes, randomUUID(), { path: "corrupt.bin" });
  const flipped = Buffer.from(bytes);
  flipped[5] ^= 1;
  expect(await c.upload(corrupt(0, MAX_TRANSFER_BYTES, flipped))).toMatchObject({ state: "receiving" });
  expect(await c.upload(corrupt(2 * MiB))).toMatchObject({ state: "restart" });
  expect(existsSync(join(c.path, "corrupt.bin"))).toBe(false);
  expect(c.staged()).toEqual([]);
});

it("bounds uploads per controller, expires idle ones and refuses files past the resumable limit", async () => {
  const c = await checkout();
  const small = patterned(4 * MiB);
  const pending = Array.from({ length: UPLOAD_LIMITS.perController }, () => chunks(small, randomUUID(), { path: randomUUID() + ".bin" }));
  for (const upload of pending) expect(await c.upload(upload(0))).toMatchObject({ state: "receiving" });
  const extra = chunks(small, randomUUID(), { path: "extra.bin" });
  expect(await c.upload(extra(0))).toBeNull();
  expect(await c.upload(extra(0), { ...c.scope, controllerId: randomUUID() })).toMatchObject({ state: "receiving" });

  c.clock.now += UPLOAD_LIMITS.idleMs + 60_000;
  expect(await c.upload(pending[0]!(2 * MiB))).toMatchObject({ state: "restart" });
  expect(await c.upload(extra(0))).toMatchObject({ state: "receiving" });
  expect(c.staged()).toHaveLength(2);

  const declared = chunks(small)(0);
  const schema = checkoutWrites["checkout.upload"];
  expect(schema.safeParse(declared).success).toBe(true);
  for (const invalid of [{ ...declared, size: MAX_RESUMABLE_BYTES + 1 }, { ...declared, size: MAX_TRANSFER_BYTES - 1 },
    { ...declared, base64: "" }, { ...declared, uploadId: declared.uploadId.toUpperCase() }, { ...declared, offset: -1 }])
    expect(schema.safeParse(invalid).success).toBe(false);
  expect(checkoutReads["checkout.read"].safeParse({ path: "a.bin", offset: 0 }).success).toBe(false);
});
