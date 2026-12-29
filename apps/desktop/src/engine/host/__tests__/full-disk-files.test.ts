import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { HostAttachments } from "../attachments";
import { HostWorkspaceBindings } from "../bindings";
import { UPLOAD_LIMITS } from "../checkout-uploads";
import { diskFull, noSpaceLeft } from "../file-problem";
import { ensureHostIdentity } from "../host-db";
import { checkout } from "./host-checkout-fixture";

/** What still fits on the disk, in bytes, and what the volume says is free. Undefined: as it is. */
const disk = vi.hoisted(() => ({ room: undefined as number | undefined, free: undefined as number | undefined }));
vi.mock("node:fs", async original => {
  const real = await original<typeof import("node:fs")>();
  const full = () => Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  const writeSync = (fd: number, bytes: Buffer, offset = 0, length = bytes.length - offset, at: number | null = null) => {
    if (disk.room === undefined) return real.writeSync(fd, bytes, offset, length, at);
    // As a disk does it: as much as fits, then the error. What a file already has takes no new room.
    const has = real.fstatSync(fd).size, end = (at ?? has) + length, more = Math.max(0, end - has);
    if (!more) return real.writeSync(fd, bytes, offset, length, at);
    if (!disk.room) throw full();
    const fits = Math.min(length, length - more + disk.room);
    disk.room -= Math.min(more, disk.room);
    return real.writeSync(fd, bytes, offset, fits, at);
  };
  const statfsSync = (...args: Parameters<typeof real.statfsSync>) => {
    const stat = real.statfsSync(...args) as import("node:fs").StatsFs;
    return disk.free === undefined ? stat : { ...stat, bavail: disk.free, bsize: 1 };
  };
  const writeFileSync = ((...args: Parameters<typeof real.writeFileSync>) => {
    if (disk.room !== undefined && Buffer.byteLength(args[1] as Buffer) > disk.room) throw full();
    return real.writeFileSync(...args);
  }) as typeof real.writeFileSync;
  const mkdirSync = ((...args: Parameters<typeof real.mkdirSync>) => {
    if (disk.room === 0 && !real.existsSync(args[0])) throw full();
    return real.mkdirSync(...args);
  }) as typeof real.mkdirSync;
  return { ...real, writeSync, statfsSync, writeFileSync, mkdirSync };
});
beforeEach(() => { disk.room = disk.free = undefined; });

const sha256 = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const full = expect.toSatisfy(noSpaceLeft);

it("leaves a file as it was when its new text doesn't fit", async () => {
  const c = await checkout(), save = (text: string) => c.change("checkout.write", { path: "shared.txt", text, expectedDigest: sha256("base\n") });
  disk.room = 1000;
  await expect(save("y".repeat(5000))).rejects.toEqual(full);
  expect(readFileSync(join(c.path, "shared.txt"), "utf8")).toBe("base\n");
  // As long as before or shorter needs no room.
  disk.room = 0;
  expect(await save("ba\n")).toMatchObject({ path: "shared.txt", digest: sha256("ba\n") });
  expect(readFileSync(join(c.path, "shared.txt"), "utf8")).toBe("ba\n");
  disk.room = undefined;
  expect(await c.change("checkout.write", { path: "shared.txt", text: "z".repeat(5000), expectedDigest: sha256("ba\n") })).toMatchObject({ digest: sha256("z".repeat(5000)) });
});

it("leaves nothing of a new file that doesn't fit", async () => {
  const c = await checkout(), create = () => c.change("checkout.create", { path: "new.txt", text: "n".repeat(5000) });
  disk.room = 1000;
  await expect(create()).rejects.toEqual(full);
  expect([existsSync(join(c.path, "new.txt")), (await c.status()).files]).toEqual([false, []]);
  disk.room = undefined;
  expect(await create()).toMatchObject({ path: "new.txt" });
});

/** A workspace whose person sends files with messages, by hand and piece by piece, and can also put them among the work. */
async function sender() {
  const c = await checkout(), { hostDb: db } = c.host, clock = { now: Date.now() }, bytes = Buffer.alloc(3000, 7);
  const binding = new HostWorkspaceBindings(db).create({ ...ensureHostIdentity(db), workspaceId: c.workspaceId, repositoryId: "web", nativeWorkspaceId: c.nativeWorkspaceId });
  const at = { workspaceId: c.workspaceId, bindingGeneration: binding.generation, repositoryId: "web", nativeWorkspaceId: c.nativeWorkspaceId };
  const files = new HostAttachments(db, c.port.attachments, new HostWorkspaceBindings(db), () => clock.now);
  const piece = (length = bytes.length) => ({ size: bytes.length, digest: sha256(bytes), offset: 0, encoding: "base64" as const, base64: bytes.subarray(0, length).toString("base64") });
  return {
    clock,
    send: (attachmentId: string, length?: number, controllerId = c.scope.controllerId) => files.attach(at, { accountId: null, controllerId }, { attachmentId, name: "plan.png", mimeType: "image/png", ...piece(length) }, () => true),
    upload: () => c.change("checkout.upload", { uploadId: randomUUID(), path: "up.bin", ...piece() }),
    kept: () => [db.prepare("SELECT attachment_id FROM host_attachments ORDER BY attachment_id").pluck().all(), readdirSync(c.path).sort()],
  };
}

it("takes no file with a message, and none into the workspace, that the disk has no room for", async () => {
  const { send, upload, kept } = await sender(), attachmentId = randomUUID(), before = kept();
  // The volume says so before the first piece, and a disk that fills up meanwhile after it. One without any room takes not even a folder.
  for (const now of [{ room: 0 }, { free: 1000 }, { room: 1000 }]) {
    Object.assign(disk, { room: undefined, free: undefined }, now);
    await expect(send(attachmentId), JSON.stringify(now)).rejects.toEqual(full);
    await expect(upload(), JSON.stringify(now)).rejects.toEqual(full);
    expect(kept()).toEqual(before);
  }
  disk.room = disk.free = undefined;
  expect(await send(attachmentId)).toEqual({ attachmentId, state: "attached" });
});

it("says that the disk is full also where a file would fit alone, but not beside those that are half there", async () => {
  const { clock, send, upload, kept } = await sender(), [first, second] = [randomUUID(), randomUUID()];
  expect(await send(first, 1000, randomUUID())).toEqual({ attachmentId: first, state: "receiving", received: 1000 });
  disk.free = UPLOAD_LIMITS.reserveBytes + 4000;
  const before = kept();
  await expect(send(second)).rejects.toEqual(full);
  await expect(upload()).rejects.toEqual(full);
  expect(kept()).toEqual(before);
  // The device it came from is gone: it gives its room to the next.
  clock.now += 11 * 60_000;
  expect(await send(second)).toEqual({ attachmentId: second, state: "attached" });
  expect(kept()[0]).toEqual([second]);
});

it("knows whether a folder takes anything more, and leaves nothing there", async () => {
  const { folder } = await checkout(), before = readdirSync(folder);
  expect(diskFull(folder)).toBe(false);
  disk.room = 10;
  expect(diskFull(folder)).toBe(true);
  disk.room = undefined;
  // Any other trouble is not a full disk.
  expect([diskFull(join(folder, "not-there")), readdirSync(folder)]).toEqual([false, before]);
});

it("doesn't take a server without room for this computer", async () => {
  const c = await checkout(), folder = mkdtempSync(join(tmpdir(), "full-server-")), server = join(folder, "server.git");
  onTestFinished(() => rmSync(folder, { recursive: true, force: true }));
  const git = (...args: string[]) => spawnSync("git", args, { cwd: c.path, encoding: "utf8" });
  expect(git("init", "-q", "--bare", server).status).toBe(0);
  writeFileSync(join(server, "hooks", "pre-receive"), "#!/bin/sh\necho 'fatal: write error: No space left on device' >&2\nexit 1\n", { mode: 0o755 });
  const { status, stderr } = git("push", server, "HEAD:refs/heads/main"), said = (text: string) => noSpaceLeft({ context: { stderr: text } });
  expect([status, stderr]).toEqual([1, expect.stringContaining("remote: fatal: write error: No space left on device")]);
  expect(said(stderr)).toBe(false);
  // The ways in which Git passes on what a server said.
  for (const line of [
    "remote: Unpacking 10%\rremote: No space left on device", "error: remote unpack failed: error No space left on device",
    "fatal: remote error: Disk quota exceeded", " ! [remote rejected] main -> main (No space left on device)",
  ]) expect(said(`To example\n${line}\nerror: failed to push some refs`), line).toBe(false);
  // This computer's own words beside them count.
  for (const before of [`${stderr}\n`, "remote: Compressing objects: 100%\r"]) expect(said(`${before}error: unable to write file README.md: No space left on device`), before).toBe(true);
});
