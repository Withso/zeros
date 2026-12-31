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

/** What still fits on the disk, in bytes, and what the volume says is free. Undefined: as it is. `asking` and `reading`: why the volume, or an upload's note, gives no answer. `fullAt`: the file for which nothing is left. `opened`: the one that can't be opened, since too many are. */
const disk = vi.hoisted(() => ({ room: undefined as number | undefined, free: undefined as number | undefined, asking: undefined as string | undefined, reading: undefined as string | undefined, fullAt: undefined as string | undefined, opened: undefined as string | undefined }));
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
  const refuse = (code: string) => { throw Object.assign(new Error(code), { code }); };
  const readFileSync = ((...args: Parameters<typeof real.readFileSync>) => {
    if (disk.reading && /uploads.*\.json$/.test(String(args[0]))) refuse(disk.reading);
    return real.readFileSync(...args);
  }) as typeof real.readFileSync;
  const statfsSync = (...args: Parameters<typeof real.statfsSync>) => {
    if (disk.asking) refuse(disk.asking);
    const stat = real.statfsSync(...args) as import("node:fs").StatsFs;
    return disk.free === undefined ? stat : { ...stat, bavail: disk.free, bsize: 1 };
  };
  const writeFileSync = ((...args: Parameters<typeof real.writeFileSync>) => {
    if (String(args[0]) === disk.opened) refuse("EMFILE");
    if ((disk.room !== undefined && Buffer.byteLength(args[1] as Buffer) > disk.room) || String(args[0]) === disk.fullAt) {
      // The file is made before its content finds no room.
      real.writeFileSync(args[0], "", args[2]);
      throw full();
    }
    return real.writeFileSync(...args);
  }) as typeof real.writeFileSync;
  const mkdirSync = ((...args: Parameters<typeof real.mkdirSync>) => {
    if (disk.room === 0 && !real.existsSync(args[0])) throw full();
    return real.mkdirSync(...args);
  }) as typeof real.mkdirSync;
  return { ...real, writeSync, statfsSync, readFileSync, writeFileSync, mkdirSync };
});
beforeEach(() => { disk.room = disk.free = disk.asking = disk.reading = disk.fullAt = disk.opened = undefined; });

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
    clock, ignore: join(c.path, ".context", "attachments", ".gitignore"), root: join(c.folder, "host"), attachmentIds: () => db.prepare("SELECT attachment_id FROM host_attachments ORDER BY attachment_id").pluck().all(),
    /** What lies in the host's own folder for files on their way. */
    staged: () => { const folder = join(c.folder, "host", "uploads"); return existsSync(folder) ? readdirSync(folder).sort() : []; },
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

it("keeps nothing of an upload that the disk had no room for, so it stands in no later one's way", async () => {
  const { send, upload, staged, attachmentIds } = await sender();
  // The note fits and the piece doesn't, or not even the note.
  for (const room of [1000, 1000, 1000, 1000, 20, 20]) for (const go of [() => send(randomUUID()), upload]) {
    disk.room = room;
    await expect(go()).rejects.toEqual(full);
    expect([staged(), attachmentIds()]).toEqual([[], []]);
  }
  disk.room = undefined;
  // One that had begun before gives its room back as well, and starts anew once there is some.
  const attachmentId = randomUUID();
  expect(await send(attachmentId, 1000)).toMatchObject({ state: "receiving", received: 1000 });
  disk.room = 500;
  await expect(send(attachmentId)).rejects.toEqual(full);
  expect([staged(), attachmentIds()]).toEqual([[], []]);
  disk.room = undefined;
  expect(await send(attachmentId)).toEqual({ attachmentId, state: "attached" });
  expect(await upload()).toMatchObject({ state: "written" });
});

it("keeps files out of the work also when the disk was full as their folder was made", async () => {
  const { send, ignore } = await sender(), attachmentId = randomUUID();
  disk.fullAt = ignore;
  await expect(send(attachmentId)).rejects.toEqual(full);
  disk.fullAt = undefined;
  expect(await send(attachmentId)).toEqual({ attachmentId, state: "attached" });
  // An empty one would stay for good, and a folder that somebody added has no other rule for these files.
  expect(readFileSync(ignore, "utf8")).toBe("*\n");
  // One that is there stays, also when nobody could look because too many files are open.
  writeFileSync(ignore, "*\n!kept.png\n");
  disk.opened = ignore;
  expect(await send(randomUUID())).toBeNull();
  disk.opened = undefined;
  expect(readFileSync(ignore, "utf8")).toBe("*\n!kept.png\n");
});

it.each(["EACCES", "EROFS", "EMFILE", "EIO"])("isn't full because it can't say how much is free (%s): then the writing decides", async code => {
  const { clock, send, upload, attachmentIds } = await sender(), [idle, next] = [randomUUID(), randomUUID()];
  expect(await send(idle, 1000, randomUUID())).toMatchObject({ state: "receiving" });
  clock.now += 11 * 60_000;
  disk.asking = code;
  expect(await send(next)).toEqual({ attachmentId: next, state: "attached" });
  expect(await upload()).toMatchObject({ state: "written" });
  // Nobody loses a half-sent file for that.
  expect(attachmentIds()).toEqual([idle, next].sort());
  disk.room = 1000;
  await expect(send(randomUUID())).rejects.toEqual(full);
});

it("keeps an upload whose note can't be read just now, and drops one whose note is broken or gone", async () => {
  const c = await sender(), attachmentId = randomUUID(), begin = () => c.send(attachmentId, 1000), receiving = { attachmentId, state: "receiving", received: 1000 };
  expect(await begin()).toEqual(receiving);
  const before = c.staged();
  for (const code of ["EMFILE", "EIO", "EACCES"]) {
    disk.reading = code;
    // Neither another upload's look around nor its own next piece throws it away.
    await c.upload().catch(() => {});
    expect(await c.send(attachmentId, 1000).catch(() => null)).toBeNull();
    disk.reading = undefined;
    expect(c.staged()).toEqual(before);
    expect(await begin()).toEqual(receiving);
  }
  const note = join(c.root, "uploads", `${attachmentId}.json`);
  for (const spoil of [() => writeFileSync(note, "{ half"), () => rmSync(note)]) {
    spoil();
    expect(await c.send(randomUUID())).toMatchObject({ state: "attached" });
    expect(c.staged()).toEqual([]);
    expect(await begin()).toEqual(receiving);
  }
});

it("counts an upload whose note can't be read towards those that fit", async () => {
  const c = await sender();
  for (let i = 0; i < UPLOAD_LIMITS.total; i++) expect(await c.send(randomUUID(), 1000, randomUUID())).toMatchObject({ state: "receiving" });
  disk.reading = "EIO";
  await expect(c.send(randomUUID())).rejects.toMatchObject({ code: "uploads-full" });
  disk.reading = undefined;
  expect(c.staged()).toHaveLength(2 * UPLOAD_LIMITS.total);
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
