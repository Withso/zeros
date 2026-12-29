import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, opendir, realpath, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { checkContent, checkPath, DriveError, Refusal, maxBytes } from "@zeros/protocol/drive/names";

export interface BlobInfo {
  sha256: string;
  bytes: number;
}

const block = 256 * 1024;

export async function digest(data: Uint8Array, scan = false) {
  const hash = createHash("sha256");
  for (let at = 0; at < data.length; at += block) {
    if (at) await setImmediate();
    if (scan) checkContent(data.subarray(at, at + block + 512));
    hash.update(data.subarray(at, at + block));
  }
  return hash.digest("hex");
}

export async function snapshot(data: Uint8Array) {
  const result = Buffer.allocUnsafe(data.length);
  for (let at = 0; at < data.length; at += block) {
    if (at) await setImmediate();
    result.set(data.subarray(at, at + block), at);
  }
  return result;
}

async function directory(path: string, create: boolean) {
  if (create)
    await mkdir(path, { mode: 0o700 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  const stat = await lstat(path);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0) throw new DriveError("Drive storage needs a private folder.");
  return path;
}

function regular(info: Stats) {
  if (!info.isFile() || info.nlink !== 1) throw new Refusal("name", "Choose a regular file without links.");
  if (info.size > maxBytes) throw new Refusal("size", "Drive files can be at most 100 MB.");
}

async function checkedRead(root: string, relative: string, limit = maxBytes) {
  let parent = root;
  if (!(await lstat(root)).isDirectory()) throw new Refusal("name", "Choose a folder without links.");
  const parts = relative.split("/");
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    if (!(await lstat(parent)).isDirectory()) throw new Refusal("name", "Choose a folder without links.");
  }
  const path = join(parent, parts.at(-1)!);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error) => {
    if (error.code === "ELOOP" || error.code === "ENXIO")
      throw new Refusal("name", "Choose a regular file without links.");
    throw error;
  });
  try {
    const info = await file.stat();
    regular(info);
    const current = await lstat(path);
    regular(current);
    if (
      info.dev !== current.dev ||
      info.ino !== current.ino ||
      (await realpath(path)).normalize("NFC") !== join(await realpath(root), relative).normalize("NFC")
    )
      throw new DriveError("The file moved. Try again.");
    const data = Buffer.allocUnsafe(Math.min(info.size, limit));
    for (let at = 0; at < data.length; ) {
      const { bytesRead } = await file.read(data, at, Math.min(block, data.length - at), at);
      if (!bytesRead) throw new DriveError("The file changed. Try again.");
      at += bytesRead;
    }
    const after = await file.stat();
    if (after.ctimeMs !== info.ctimeMs || after.size !== info.size)
      throw new DriveError("The file changed. Try again.");
    return data;
  } finally {
    await file.close();
  }
}

export async function readSource(root: string, path: string) {
  checkPath(path);
  return checkedRead(root, path).catch((error) => {
    if (error instanceof DriveError) throw error;
    throw new DriveError("Could not open that Drive file.");
  });
}

export class DriveBlobs {
  constructor(private readonly dataDir: string) {}
  private async root(create: boolean) {
    const drive = await directory(join(this.dataDir, "drive"), create);
    return directory(join(drive, "blobs"), create);
  }
  async put(data: Uint8Array, knownHash?: string): Promise<BlobInfo> {
    const sha256 = knownHash ?? (await digest(data, true));
    const bucket = await directory(join(await this.root(true), sha256.slice(0, 2)), true);
    const temp = join(bucket, randomUUID() + ".tmp");
    const file = await open(temp, "wx", 0o600);
    try {
      try {
        await file.writeFile(data);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temp, join(bucket, sha256));
      const parent = await open(bucket, "r");
      try {
        await parent.sync();
      } finally {
        await parent.close();
      }
    } finally {
      await unlink(temp).catch(() => {});
    }
    return { sha256, bytes: data.length };
  }
  private async contents(info: BlobInfo, limit?: number) {
    if (!/^[a-f0-9]{64}$/.test(info.sha256)) throw new DriveError("Invalid Drive content identifier.");
    const bucket = await directory(join(await this.root(false), info.sha256.slice(0, 2)), false);
    return checkedRead(bucket, info.sha256, limit);
  }
  // A partial read cannot authenticate the entire blob. Only for the map's heading.
  preview(info: BlobInfo) {
    return info.bytes <= 65536 ? this.read(info) : this.contents(info, 65536);
  }
  // Snippets are advisory. Opening the file still verifies its digest.
  search(info: BlobInfo) {
    return this.contents(info, info.bytes);
  }
  async read(info: BlobInfo) {
    const data = await this.contents(info);
    if (data.length !== info.bytes || (await digest(data)) !== info.sha256)
      throw new DriveError("Drive content failed verification.");
    return data;
  }
  async collect(before: number, used: (hash: string) => boolean, signal?: AbortSignal) {
    const root = await this.root(false).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!root) return;
    for await (const entry of await opendir(root)) {
      if (!entry.isDirectory() || !/^[a-f0-9]{2}$/.test(entry.name)) continue;
      const bucket = await directory(join(root, entry.name), false);
      for await (const file of await opendir(bucket)) {
        if (signal?.aborted) return;
        if (!file.isFile() || !/^(?:[a-f0-9]{64}|[a-f0-9-]{36}\.tmp)$/.test(file.name) || used(file.name)) continue;
        const path = join(bucket, file.name);
        if ((await lstat(path)).mtimeMs < before) await unlink(path);
      }
    }
  }
}
